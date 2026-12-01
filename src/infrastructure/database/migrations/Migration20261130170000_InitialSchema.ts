import { Migration } from '@mikro-orm/migrations';

export class Migration20261130170000_InitialSchema extends Migration {
    override async up(): Promise<void> {
        this.addSql(`
        CREATE TABLE wallets (
        id UUID PRIMARY KEY,
        player_id UUID NOT NULL,
        currency VARCHAR(3) NOT NULL,
        balance_amount NUMERIC(19, 2) NOT NULL DEFAULT 0.00,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        
        CONSTRAINT uq_wallets_player_currency UNIQUE(player_id, currency),
        CONSTRAINT ck_wallets_balance_non_negative CHECK (balance_amount >= 0),
        CONSTRAINT ck_wallets_version_positive CHECK (version >= 1),
        CONSTRAINT ck_wallets_currency_iso CHECK (currency ~ '^[A-Z]{3}$'));
        `);
        this.addSql(`
        CREATE TABLE wager_transactions (
        id UUID PRIMARY KEY,
        provider_id VARCHAR(64) NOT NULL,
        external_transaction_id VARCHAR(128) NOT NULL,
        idempotency_key VARCHAR(255) NOT NULL,
        payload_hash CHAR(64) NOT NULL,
        wallet_id UUID NOT NULL,
        player_id UUID NOT NULL,
        round_id VARCHAR(128) NOT NULL,
        game_id VARCHAR(128) NOT NULL,
        kind VARCHAR(16) NOT NULL,
        amount NUMERIC(19, 2) NOT NULL,
        currency VARCHAR(3) NOT NULL,
        status VARCHAR(24) NOT NULL,
        reference_external_transaction_id VARCHAR(128) NULL,
        reference_transaction_id UUID NULL,
        failure_code VARCHAR(64) NULL,
        resulting_balance_amount NUMERIC(19, 2) NULL,
        resulting_balance_currency VARCHAR(3) NULL,
        reference_attempts INTEGER NOT NULL DEFAULT 0,
        next_reference_attempt_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ NULL,

        CONSTRAINT uq_wager_tx_provider_idempotency UNIQUE (provider_id, idempotency_key),
        CONSTRAINT uq_wager_tx_provider_external_id UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT fk_wager_tx_wallet FOREIGN KEY (wallet_id) REFERENCES wallets (id),
        CONSTRAINT fk_wager_tx_reference FOREIGN KEY (reference_transaction_id) REFERENCES wager_transactions (id),
        CONSTRAINT ck_wager_tx_kind CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT ck_wager_tx_status CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        CONSTRAINT ck_wager_tx_currency_iso CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_wager_tx_resulting_currency_iso CHECK (resulting_balance_currency IS NULL OR resulting_balance_currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_wager_tx_amount_by_kind CHECK ((kind = 'LOSS' AND amount >= 0) OR (kind <> 'LOSS' AND amount > 0)),
        CONSTRAINT ck_wager_tx_reversal_requires_ref CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_tx_reference_attempts_non_negative CHECK (reference_attempts >= 0)
        );
        `);

        this.addSql(`
        CREATE TABLE wallet_ledger_entries (
        id UUID PRIMARY KEY,
        wallet_id UUID NOT NULL,
        transaction_id UUID NOT NULL,
        direction VARCHAR(10) NOT NULL,
        amount NUMERIC(19, 2) NOT NULL,
        currency VARCHAR(3) NOT NULL,
        balance_before NUMERIC(19, 2) NOT NULL,
        balance_after NUMERIC(19, 2) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        CONSTRAINT uq_ledger_wallet_tx UNIQUE (wallet_id, transaction_id),
        CONSTRAINT fk_ledger_wallet FOREIGN KEY (wallet_id) REFERENCES wallets (id),
        CONSTRAINT fk_ledger_transaction FOREIGN KEY (transaction_id) REFERENCES wager_transactions (id),
        CONSTRAINT ck_ledger_direction CHECK (direction IN ('DEBIT', 'CREDIT')),
        CONSTRAINT ck_ledger_amount_positive CHECK (amount > 0),
        CONSTRAINT ck_ledger_balance_before_non_negative CHECK (balance_before >= 0),
        CONSTRAINT ck_ledger_balance_after_non_negative CHECK (balance_after >= 0),
        CONSTRAINT ck_ledger_currency_iso CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_ledger_balance_math CHECK (
            (direction = 'CREDIT' AND balance_after = balance_before + amount)
            OR
            (direction = 'DEBIT' AND balance_after = balance_before - amount)
        )
        );
        `);
        this.addSql(`
        CREATE OR REPLACE FUNCTION prevent_wallet_ledger_mutation()
        RETURNS TRIGGER AS $$
        BEGIN
            RAISE EXCEPTION 'wallet_ledger_entries is append-only and cannot be modified or deleted'
                USING ERRCODE = 'restrict_violation';
        END;
        $$ LANGUAGE plpgsql;
        `);

        this.addSql(`
        CREATE TRIGGER trg_wallet_ledger_immutable
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW
        EXECUTE FUNCTION prevent_wallet_ledger_mutation();
        `);
        this.addSql(`
            CREATE TABLE inbox_messages (
            consumer_name VARCHAR(100) NOT NULL,
            message_id VARCHAR(128) NOT NULL,
            payload_hash CHAR(64) NOT NULL,
            received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            processed_at TIMESTAMPTZ NULL,

            CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id)
            );
            `)
        this.addSql(`
                    CREATE TABLE outbox_messages (
                    id UUID PRIMARY KEY,
                    aggregate_id UUID NOT NULL,
                    event_type VARCHAR(100) NOT NULL,
                    payload JSONB NOT NULL,
                    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    next_attempt_at	TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    published_at TIMESTAMPTZ NULL,

                    CONSTRAINT ck_outbox_attempts_non_negative CHECK (attempts >= 0)
                    );
                `)
        this.addSql(`
            CREATE UNIQUE INDEX uq_wager_tx_reversal_once ON wager_transactions (reference_transaction_id, kind)
            WHERE status = 'PROCESSED'
                AND kind IN ('REFUND', 'ROLLBACK')
                AND reference_transaction_id IS NOT NULL;
            `)
        this.addSql(`
            CREATE INDEX idx_wager_tx_pending_ref
            ON wager_transactions (next_reference_attempt_at, created_at)
            WHERE status = 'PENDING_REFERENCE';
            `);
        this.addSql(`
            CREATE INDEX idx_ledger_wallet_cursor
            ON wallet_ledger_entries (wallet_id, created_at DESC, id DESC);
            `);
        this.addSql(`
            CREATE INDEX idx_outbox_pending_poll
            ON outbox_messages (next_attempt_at, occurred_at)
            WHERE published_at IS NULL;
            `);
    }
    override async down(): Promise<void> {
        this.addSql(`DROP TRIGGER IF EXISTS trg_wallet_ledger_immutable ON wallet_ledger_entries;`);
        this.addSql(`DROP FUNCTION IF EXISTS prevent_wallet_ledger_mutation();`);
        this.addSql(`DROP TABLE IF EXISTS wallet_ledger_entries;`);
        this.addSql(`DROP TABLE IF EXISTS wager_transactions;`);
        this.addSql(`DROP TABLE IF EXISTS wallets;`);
        this.addSql(`DROP TABLE IF EXISTS inbox_messages;`);
        this.addSql(`DROP TABLE IF EXISTS outbox_messages;`);
    }
}
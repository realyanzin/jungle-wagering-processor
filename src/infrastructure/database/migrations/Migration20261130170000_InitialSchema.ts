import { Migration } from '@mikro-orm/migrations';

export class Migration20261130170000_InitialSchema extends Migration {
    override async up(): Promise<void> {
        this.addSql(`
        CREATE TABLE wallets (
        id UUID PRIMATY KEY,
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

        CREATE TABLE wager_transactions (
        id UUID PRIMATY KEY,
        player_id UUID NOT NULL,
        currency VARCHAR(3) NOT NULL,
        balance_amount NUMERIC(19, 2) NOT NULL DEFAULT 0.00,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        
        CONSTRAINT uq_wallets_player_currency UNIQUE(player_id, currency),
        CONSTRAINT ck_wallets_balance_non_negative CHECK (balance_amount >= 0),
        CONSTRAINT ck_wallets_version_positive CHECK (version >= 1),
        CONSTRAINT ck_wallets_currency_iso CHECK (currency ~ '^[A-Z]{3}$')
        );
        `);
    }
    override async down(): Promise<void> {
        this.addSql(``);
    }
}
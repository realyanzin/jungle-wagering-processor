import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { OutboxMessage } from '../../domain/entities/outbox-message';
import { WagerTransaction } from '../../domain/entities/wager-transaction';
import { Wallet } from '../../domain/entities/wallet';
import {
  LedgerDirection,
  WalletLedgerEntry,
} from '../../domain/entities/wallet-ledger-entry';
import {
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from '../../domain/events/integration-event';
import { computePayloadHash } from '../../domain/services/payload-hash';
import { Money, MoneyProps } from '../../domain/value-objects/money';
import {
  OutboxMessageOrmEntity,
  WagerTransactionOrmEntity,
  WalletLedgerEntryOrmEntity,
  WalletOrmEntity,
} from '../../infrastructure/database/entities';
import {
  InvalidPayloadError,
  WalletAlreadyExistsError,
} from '../errors/application-errors';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: MoneyProps;
  correlationId?: string;
}

export interface CreateWalletResult {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CreateWalletUseCase {
  constructor(private readonly em: EntityManager) {}

  async execute(cmd: CreateWalletCommand): Promise<CreateWalletResult> {
    if (!cmd.playerId || !UUID_REGEX.test(cmd.playerId)) {
      throw new InvalidPayloadError('playerId must be a valid UUID');
    }

    const initialBalance = Money.from(cmd.initialBalance);
    const walletId = Bun.randomUUIDv7();
    const now = new Date();
    const correlationId = cmd.correlationId ?? Bun.randomUUIDv7();

    const wallet = Wallet.open({
      id: walletId,
      playerId: cmd.playerId,
      initialBalance,
      createdAt: now,
    });

    try {
      await this.em.fork().transactional(async (txEm) => {
        const walletRow = txEm.create(WalletOrmEntity, {
          id: wallet.id,
          playerId: wallet.playerId,
          currency: wallet.currency,
          balanceAmount: wallet.balance.toJSON().amount,
          version: wallet.version,
          createdAt: wallet.createdAt,
          updatedAt: wallet.updatedAt,
        });
        txEm.persist(walletRow);
        // Garante ordem de FK dentro da mesma transacao: wallets -> wager_transactions -> wallet_ledger_entries
        await txEm.flush();

        // Secao 9 do SPEC.md: saldo inicial > 0 gera transacao interna OPENING + CREDIT no ledger + eventos na outbox
        if (initialBalance.isPositive()) {
          const openingTxId = Bun.randomUUIDv7();
          const openingHash = computePayloadHash({
            walletId: wallet.id,
            playerId: wallet.playerId,
            kind: 'OPENING',
            money: initialBalance.toJSON(),
          });

          const openingTx = WagerTransaction.createOpening({
            id: openingTxId,
            walletId: wallet.id,
            playerId: wallet.playerId,
            money: initialBalance,
            payloadHash: openingHash,
            at: now,
          });

          const txRow = txEm.create(WagerTransactionOrmEntity, {
            id: openingTx.id,
            providerId: openingTx.providerId,
            externalTransactionId: openingTx.externalTransactionId,
            idempotencyKey: openingTx.idempotencyKey,
            payloadHash: openingTx.payloadHash,
            walletId: openingTx.walletId,
            playerId: openingTx.playerId,
            roundId: openingTx.roundId,
            gameId: openingTx.gameId,
            kind: openingTx.kind,
            amount: openingTx.money.toJSON().amount,
            currency: openingTx.money.currency,
            status: openingTx.status,
            referenceExternalTransactionId: null,
            referenceTransactionId: null,
            failureCode: null,
            resultingBalanceAmount: initialBalance.toJSON().amount,
            resultingBalanceCurrency: initialBalance.currency,
            referenceAttempts: 0,
            nextReferenceAttemptAt: null,
            createdAt: openingTx.createdAt,
            processedAt: openingTx.processedAt ?? now,
          });
          txEm.persist(txRow);
          await txEm.flush();

          const ledgerEntry = WalletLedgerEntry.create({
            id: Bun.randomUUIDv7(),
            walletId: wallet.id,
            transactionId: openingTx.id,
            direction: LedgerDirection.Credit,
            money: initialBalance,
            balanceBefore: Money.zero(initialBalance.currency),
            balanceAfter: initialBalance,
            createdAt: now,
          });

          const ledgerRow = txEm.create(WalletLedgerEntryOrmEntity, {
            id: ledgerEntry.id,
            walletId: ledgerEntry.walletId,
            transactionId: ledgerEntry.transactionId,
            direction: ledgerEntry.direction,
            amount: ledgerEntry.money.toJSON().amount,
            currency: ledgerEntry.money.currency,
            balanceBefore: ledgerEntry.balanceBefore.toJSON().amount,
            balanceAfter: ledgerEntry.balanceAfter.toJSON().amount,
            createdAt: ledgerEntry.createdAt,
          });
          txEm.persist(ledgerRow);

          const processedEvent = WagerTransactionProcessed.from(openingTx, {
            eventId: Bun.randomUUIDv7(),
            correlationId,
            causationId: openingTx.id,
            occurredAt: now,
          });
          const balanceEvent = WalletBalanceChanged.from(wallet, ledgerEntry, {
            eventId: Bun.randomUUIDv7(),
            correlationId,
            causationId: openingTx.id,
            occurredAt: now,
          });

          for (const event of [processedEvent, balanceEvent]) {
            const outbox = OutboxMessage.enqueue(event);
            txEm.persist(
              txEm.create(OutboxMessageOrmEntity, {
                id: outbox.id,
                aggregateId: outbox.aggregateId,
                eventType: outbox.eventType,
                payload: outbox.payload as Record<string, unknown>,
                occurredAt: outbox.occurredAt,
                attempts: outbox.attempts,
                nextAttemptAt: outbox.nextAttemptAt,
                publishedAt: null,
              }),
            );
          }
        }

        await txEm.flush();
      });
    } catch (err: unknown) {
      if (isUniqueConstraintViolation(err, 'uq_wallets_player_currency')) {
        throw new WalletAlreadyExistsError(cmd.playerId, initialBalance.currency);
      }
      throw err;
    }

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}

function isUniqueConstraintViolation(err: unknown, constraintName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  const code = record['code'] ?? (record['cause'] as Record<string, unknown> | undefined)?.['code'];
  const constraint =
    record['constraint'] ??
    (record['cause'] as Record<string, unknown> | undefined)?.['constraint'];
  return code === '23505' && constraint === constraintName;
}

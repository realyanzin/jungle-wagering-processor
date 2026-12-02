import { LockMode } from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { OutboxMessage } from '../../domain/entities/outbox-message';
import {
  InvalidWagerTransactionError,
  WagerTransaction,
} from '../../domain/entities/wager-transaction';
import {
  InsufficientBalanceError,
  Wallet,
} from '../../domain/entities/wallet';
import {
  LedgerDirection,
  WalletLedgerEntry,
} from '../../domain/entities/wallet-ledger-entry';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/enums/wagering-enums';
import {
  IntegrationEvent,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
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
  IdempotencyConflictError,
  InboxPayloadConflictError,
  InvalidPayloadError,
  WalletNotFoundError,
} from '../errors/application-errors';

export interface InboxContext {
  consumerName: string;
  messageId: string;
  payloadHash: string;
}

export interface ProcessWagerTransactionCommand {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  correlationId?: string;
  inbox?: InboxContext;
}

export interface ProcessWagerTransactionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: FailureCode;
  duplicateInboxMessage?: boolean;
}

const VALID_KINDS = new Set<string>(Object.values(WagerTransactionKind));
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ProcessWagerTransactionUseCase {
  constructor(private readonly em: EntityManager) {}

  async execute(
    cmd: ProcessWagerTransactionCommand,
  ): Promise<ProcessWagerTransactionResult> {
    this.validateContract(cmd);

    const money = Money.from(cmd.money);
    const payloadHash = computePayloadHash({
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      playerId: cmd.playerId,
      walletId: cmd.walletId,
      roundId: cmd.roundId,
      gameId: cmd.gameId,
      kind: cmd.kind,
      money: money.toJSON(),
      referenceExternalTransactionId: cmd.referenceExternalTransactionId,
    });

    const correlationId = cmd.correlationId ?? Bun.randomUUIDv7();
    const baseDelayMs = Number(process.env.PENDING_REFERENCE_BASE_DELAY_MS ?? '2000');

    return this.em.fork().transactional(async (txEm) => {
      const now = new Date();

      // 1) Inbox persistente (quando a entrada vier do SQS Consumer)
      if (cmd.inbox) {
        const inserted = await txEm.getConnection().execute<{ message_id: string }[]>(
          `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (consumer_name, message_id) DO NOTHING
           RETURNING message_id`,
          [cmd.inbox.consumerName, cmd.inbox.messageId, cmd.inbox.payloadHash, now],
        );

        if (inserted.length === 0) {
          const existingInbox = await txEm.getConnection().execute<{ payload_hash: string }[]>(
            `SELECT payload_hash FROM inbox_messages WHERE consumer_name = ? AND message_id = ?`,
            [cmd.inbox.consumerName, cmd.inbox.messageId],
          );
          if (existingInbox[0] && existingInbox[0].payload_hash !== cmd.inbox.payloadHash) {
            throw new InboxPayloadConflictError(cmd.inbox.messageId);
          }

          const existingTx = await txEm.findOne(WagerTransactionOrmEntity, {
            providerId: cmd.providerId,
            idempotencyKey: cmd.idempotencyKey,
          });
          const walletSnapshot = await txEm.findOne(WalletOrmEntity, { id: cmd.walletId });
          return {
            transactionId: existingTx?.id ?? cmd.inbox.messageId,
            status: (existingTx?.status as WagerTransactionStatus) ?? WagerTransactionStatus.Processed,
            balance: {
              amount: existingTx?.resultingBalanceAmount ?? walletSnapshot?.balanceAmount ?? '0.00',
              currency: existingTx?.resultingBalanceCurrency ?? walletSnapshot?.currency ?? money.currency,
            },
            idempotentReplay: true,
            duplicateInboxMessage: true,
            ...(existingTx?.failureCode ? { failureCode: existingTx.failureCode as FailureCode } : {}),
          };
        }
      }

      // 2) Pessimistic Lock exclusivo por wallet_id (SELECT ... FOR UPDATE)
      const walletRow = await txEm.findOne(
        WalletOrmEntity,
        { id: cmd.walletId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );

      if (!walletRow) {
        throw new WalletNotFoundError(cmd.walletId);
      }

      // 3) Idempotencia POS-LOCK (evita race condition em 50 requests simultaneos com a mesma chave)
      const existingByKey = await txEm.findOne(WagerTransactionOrmEntity, {
        providerId: cmd.providerId,
        idempotencyKey: cmd.idempotencyKey,
      });

      if (existingByKey) {
        if (existingByKey.payloadHash !== payloadHash) {
          throw new IdempotencyConflictError();
        }
        if (cmd.inbox) {
          await this.markInboxProcessed(txEm, cmd.inbox, now);
        }
        return {
          transactionId: existingByKey.id,
          status: existingByKey.status as WagerTransactionStatus,
          balance: {
            amount: existingByKey.resultingBalanceAmount ?? walletRow.balanceAmount,
            currency: existingByKey.resultingBalanceCurrency ?? walletRow.currency,
          },
          idempotentReplay: true,
          ...(existingByKey.failureCode
            ? { failureCode: existingByKey.failureCode as FailureCode }
            : {}),
        };
      }

      const existingByExternal = await txEm.findOne(WagerTransactionOrmEntity, {
        providerId: cmd.providerId,
        externalTransactionId: cmd.externalTransactionId,
      });
      if (existingByExternal) {
        throw new IdempotencyConflictError(
          `externalTransactionId ${cmd.externalTransactionId} already exists with a different Idempotency-Key`,
        );
      }

      // 4) Reidratar Wallet e criar WagerTransaction no dominio puro
      const wallet = Wallet.rehydrate({
        id: walletRow.id,
        playerId: walletRow.playerId,
        currency: walletRow.currency,
        balance: Money.from({ amount: walletRow.balanceAmount, currency: walletRow.currency }),
        version: walletRow.version,
        createdAt: walletRow.createdAt,
        updatedAt: walletRow.updatedAt,
      });

      let tx: WagerTransaction;
      try {
        tx = WagerTransaction.create({
          id: Bun.randomUUIDv7(),
          providerId: cmd.providerId,
          externalTransactionId: cmd.externalTransactionId,
          idempotencyKey: cmd.idempotencyKey,
          payloadHash,
          walletId: cmd.walletId,
          playerId: cmd.playerId,
          roundId: cmd.roundId,
          gameId: cmd.gameId,
          kind: cmd.kind,
          money,
          referenceExternalTransactionId: cmd.referenceExternalTransactionId,
          createdAt: now,
        });
      } catch (err) {
        if (err instanceof InvalidWagerTransactionError) {
          throw new InvalidPayloadError(err.message);
        }
        throw err;
      }

      // 5) Avaliar regras de negocio e persistir tudo atomicamente
      const outcome = await this.evaluateAndApply(txEm, wallet, walletRow, tx, {
        correlationId,
        now,
        baseDelayMs,
      });

      if (cmd.inbox) {
        await this.markInboxProcessed(txEm, cmd.inbox, now);
      }

      await txEm.flush();
      return outcome;
    });
  }

  /**
   * Reutilizado tambem pelo PendingReferenceWorker (Fase 5) para reprocessar transacoes
   * que chegaram fora de ordem dentro de uma transacao SQL com FOR UPDATE na wallet.
   */
  async evaluateAndApply(
    txEm: EntityManager,
    wallet: Wallet,
    walletRow: WalletOrmEntity,
    tx: WagerTransaction,
    ctx: { correlationId: string; now: Date; baseDelayMs: number; existingRow?: WagerTransactionOrmEntity },
  ): Promise<ProcessWagerTransactionResult> {
    const eventsToEnqueue: IntegrationEvent<unknown>[] = [];

    // 5a) Validacao de player e moeda
    if (tx.playerId !== wallet.playerId) {
      tx.reject(FailureCode.InvalidReference, wallet.balance, ctx.now);
      eventsToEnqueue.push(
        WagerTransactionRejected.from(tx, {
          eventId: Bun.randomUUIDv7(),
          correlationId: ctx.correlationId,
          causationId: tx.id,
          occurredAt: ctx.now,
        }),
      );
      this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
      return this.buildResult(tx, wallet.balance);
    }

    if (tx.money.currency !== wallet.currency) {
      tx.reject(FailureCode.CurrencyMismatch, wallet.balance, ctx.now);
      eventsToEnqueue.push(
        WagerTransactionRejected.from(tx, {
          eventId: Bun.randomUUIDv7(),
          correlationId: ctx.correlationId,
          causationId: tx.id,
          occurredAt: ctx.now,
        }),
      );
      this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
      return this.buildResult(tx, wallet.balance);
    }

    // 5b) Resolucao de referencia (obrigatoria em REFUND/ROLLBACK, opcional em WIN/LOSS)
    let referenceTx: WagerTransaction | undefined;
    if (tx.referenceExternalTransactionId) {
      const refRow = await txEm.findOne(WagerTransactionOrmEntity, {
        providerId: tx.providerId,
        externalTransactionId: tx.referenceExternalTransactionId,
      });

      if (
        !refRow ||
        refRow.status === WagerTransactionStatus.Pending ||
        refRow.status === WagerTransactionStatus.PendingReference
      ) {
        if (!ctx.existingRow) {
          tx.markPendingReference(new Date(ctx.now.getTime() + ctx.baseDelayMs));
          eventsToEnqueue.push(
            WagerTransactionPendingReference.from(tx, {
              eventId: Bun.randomUUIDv7(),
              correlationId: ctx.correlationId,
              causationId: tx.id,
              occurredAt: ctx.now,
            }),
          );
          this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue);
        }
        return {
          transactionId: tx.id,
          status: WagerTransactionStatus.PendingReference,
          balance: wallet.balance.toJSON(),
          idempotentReplay: false,
        };
      }

      referenceTx = this.rehydrateTransaction(refRow);

      // Validar compatibilidade da referencia (Secao 7 do SPEC.md)
      const refFailure = await this.validateReference(txEm, tx, referenceTx);
      if (refFailure) {
        tx.reject(refFailure, wallet.balance, ctx.now);
        eventsToEnqueue.push(
          WagerTransactionRejected.from(tx, {
            eventId: Bun.randomUUIDv7(),
            correlationId: ctx.correlationId,
            causationId: tx.id,
            occurredAt: ctx.now,
          }),
        );
        this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
        return this.buildResult(tx, wallet.balance);
      }
    }

    // 5c) Aplicacao financeira (LOSS nao altera saldo nem gera ledger)
    if (!tx.affectsBalance()) {
      tx.markProcessed(referenceTx?.id, wallet.balance, ctx.now);
      eventsToEnqueue.push(
        WagerTransactionProcessed.from(tx, {
          eventId: Bun.randomUUIDv7(),
          correlationId: ctx.correlationId,
          causationId: tx.id,
          occurredAt: ctx.now,
        }),
      );
      this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
      return this.buildResult(tx, wallet.balance);
    }

    const direction = tx.ledgerDirectionFor(referenceTx);
    let ledgerEntry: WalletLedgerEntry;

    try {
      if (direction === LedgerDirection.Debit) {
        ledgerEntry = wallet.debit(tx.money, {
          entryId: Bun.randomUUIDv7(),
          transactionId: tx.id,
          at: ctx.now,
        });
      } else {
        ledgerEntry = wallet.credit(tx.money, {
          entryId: Bun.randomUUIDv7(),
          transactionId: tx.id,
          at: ctx.now,
        });
      }
    } catch (err) {
      if (err instanceof InsufficientBalanceError) {
        // Regra 7.9 do SPEC.md: reversao que geraria saldo negativo usa codigo DISTINTO do BET
        const code =
          tx.kind === WagerTransactionKind.Rollback
            ? FailureCode.ReversalInsufficientBalance
            : FailureCode.InsufficientBalance;
        tx.reject(code, wallet.balance, ctx.now);
        eventsToEnqueue.push(
          WagerTransactionRejected.from(tx, {
            eventId: Bun.randomUUIDv7(),
            correlationId: ctx.correlationId,
            causationId: tx.id,
            occurredAt: ctx.now,
          }),
        );
        this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
        return this.buildResult(tx, wallet.balance);
      }
      throw err;
    }

    // Atualizar walletRow + inserir ledgerEntry + marcar tx PROCESSED + 2 eventos na outbox
    walletRow.balanceAmount = wallet.balance.toJSON().amount;
    walletRow.version = wallet.version;
    walletRow.updatedAt = wallet.updatedAt;

    tx.markProcessed(referenceTx?.id, wallet.balance, ctx.now);

    eventsToEnqueue.push(
      WagerTransactionProcessed.from(tx, {
        eventId: Bun.randomUUIDv7(),
        correlationId: ctx.correlationId,
        causationId: tx.id,
        occurredAt: ctx.now,
      }),
      WalletBalanceChanged.from(wallet, ledgerEntry, {
        eventId: Bun.randomUUIDv7(),
        correlationId: ctx.correlationId,
        causationId: tx.id,
        occurredAt: ctx.now,
      }),
    );

    this.persistTransactionAndOutbox(txEm, tx, eventsToEnqueue, ctx.existingRow);
    // Garante insercao de wager_transactions antes de wallet_ledger_entries (FK fk_ledger_transaction)
    await txEm.flush();
    txEm.persist(
      txEm.create(WalletLedgerEntryOrmEntity, {
        id: ledgerEntry.id,
        walletId: ledgerEntry.walletId,
        transactionId: ledgerEntry.transactionId,
        direction: ledgerEntry.direction,
        amount: ledgerEntry.money.toJSON().amount,
        currency: ledgerEntry.money.currency,
        balanceBefore: ledgerEntry.balanceBefore.toJSON().amount,
        balanceAfter: ledgerEntry.balanceAfter.toJSON().amount,
        createdAt: ledgerEntry.createdAt,
      }),
    );

    return this.buildResult(tx, wallet.balance);
  }

  private async validateReference(
    txEm: EntityManager,
    tx: WagerTransaction,
    ref: WagerTransaction,
  ): Promise<FailureCode | undefined> {
    if (ref.status !== WagerTransactionStatus.Processed) {
      return FailureCode.InvalidReference;
    }

    const sameContext =
      ref.providerId === tx.providerId &&
      ref.playerId === tx.playerId &&
      ref.walletId === tx.walletId &&
      ref.money.currency === tx.money.currency &&
      ref.roundId === tx.roundId;

    if (!sameContext) {
      return FailureCode.InvalidReference;
    }

    if (tx.kind === WagerTransactionKind.Refund) {
      if (ref.kind !== WagerTransactionKind.Bet) return FailureCode.InvalidReference;
      if (!tx.money.equals(ref.money)) return FailureCode.InvalidReference;
    } else if (tx.kind === WagerTransactionKind.Rollback) {
      const allowed =
        ref.kind === WagerTransactionKind.Bet ||
        ref.kind === WagerTransactionKind.Win ||
        ref.kind === WagerTransactionKind.Refund;
      if (!allowed) return FailureCode.InvalidReference;
      if (!tx.money.equals(ref.money)) return FailureCode.InvalidReference;
    } else if (tx.kind === WagerTransactionKind.Win || tx.kind === WagerTransactionKind.Loss) {
      if (ref.kind !== WagerTransactionKind.Bet) return FailureCode.InvalidReference;
    }

    if (tx.requiresReference()) {
      const existingReversal = await txEm.findOne(WagerTransactionOrmEntity, {
        referenceTransactionId: ref.id,
        kind: tx.kind,
        status: WagerTransactionStatus.Processed,
      });
      if (existingReversal) {
        return FailureCode.ReferenceAlreadyReversed;
      }
    }

    return undefined;
  }

  private persistTransactionAndOutbox(
    txEm: EntityManager,
    tx: WagerTransaction,
    events: IntegrationEvent<unknown>[],
    existingRow?: WagerTransactionOrmEntity,
  ): void {
    if (existingRow) {
      existingRow.status = tx.status;
      existingRow.referenceTransactionId = tx.referenceTransactionId ?? null;
      existingRow.failureCode = tx.failureCode ?? null;
      existingRow.resultingBalanceAmount = tx.resultingBalance?.toJSON().amount ?? null;
      existingRow.resultingBalanceCurrency = tx.resultingBalance?.currency ?? null;
      existingRow.referenceAttempts = tx.referenceAttempts;
      existingRow.nextReferenceAttemptAt = tx.nextReferenceAttemptAt ?? null;
      existingRow.processedAt = tx.processedAt ?? null;
    } else {
      txEm.persist(
        txEm.create(WagerTransactionOrmEntity, {
          id: tx.id,
          providerId: tx.providerId,
          externalTransactionId: tx.externalTransactionId,
          idempotencyKey: tx.idempotencyKey,
          payloadHash: tx.payloadHash,
          walletId: tx.walletId,
          playerId: tx.playerId,
          roundId: tx.roundId,
          gameId: tx.gameId,
          kind: tx.kind,
          amount: tx.money.toJSON().amount,
          currency: tx.money.currency,
          status: tx.status,
          referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
          referenceTransactionId: tx.referenceTransactionId ?? null,
          failureCode: tx.failureCode ?? null,
          resultingBalanceAmount: tx.resultingBalance?.toJSON().amount ?? null,
          resultingBalanceCurrency: tx.resultingBalance?.currency ?? null,
          referenceAttempts: tx.referenceAttempts,
          nextReferenceAttemptAt: tx.nextReferenceAttemptAt ?? null,
          createdAt: tx.createdAt,
          processedAt: tx.processedAt ?? null,
        }),
      );
    }

    for (const event of events) {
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

  private async markInboxProcessed(
    txEm: EntityManager,
    inbox: InboxContext,
    at: Date,
  ): Promise<void> {
    await txEm.getConnection().execute(
      `UPDATE inbox_messages SET processed_at = ? WHERE consumer_name = ? AND message_id = ?`,
      [at, inbox.consumerName, inbox.messageId],
    );
  }

  private rehydrateTransaction(row: WagerTransactionOrmEntity): WagerTransaction {
    return WagerTransaction.rehydrate({
      id: row.id,
      providerId: row.providerId,
      externalTransactionId: row.externalTransactionId,
      idempotencyKey: row.idempotencyKey,
      payloadHash: row.payloadHash,
      walletId: row.walletId,
      playerId: row.playerId,
      roundId: row.roundId,
      gameId: row.gameId,
      kind: row.kind as WagerTransactionKind,
      money: Money.from({ amount: row.amount, currency: row.currency }),
      referenceExternalTransactionId: row.referenceExternalTransactionId ?? undefined,
      createdAt: row.createdAt,
      status: row.status as WagerTransactionStatus,
      referenceTransactionId: row.referenceTransactionId ?? undefined,
      failureCode: (row.failureCode as FailureCode) ?? undefined,
      resultingBalance:
        row.resultingBalanceAmount && row.resultingBalanceCurrency
          ? Money.from({
              amount: row.resultingBalanceAmount,
              currency: row.resultingBalanceCurrency,
            })
          : undefined,
      referenceAttempts: row.referenceAttempts,
      nextReferenceAttemptAt: row.nextReferenceAttemptAt ?? undefined,
      processedAt: row.processedAt ?? undefined,
    });
  }

  private buildResult(
    tx: WagerTransaction,
    fallbackBalance: Money,
  ): ProcessWagerTransactionResult {
    return {
      transactionId: tx.id,
      status: tx.status,
      balance: (tx.resultingBalance ?? fallbackBalance).toJSON(),
      idempotentReplay: false,
      ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    };
  }

  private validateContract(cmd: ProcessWagerTransactionCommand): void {
    if (!cmd.providerId?.trim()) throw new InvalidPayloadError('providerId is required');
    if (!cmd.externalTransactionId?.trim())
      throw new InvalidPayloadError('externalTransactionId is required');
    if (!cmd.idempotencyKey?.trim()) throw new InvalidPayloadError('Idempotency-Key is required');
    if (!cmd.walletId || !UUID_REGEX.test(cmd.walletId))
      throw new InvalidPayloadError('walletId must be a valid UUID');
    if (!cmd.playerId || !UUID_REGEX.test(cmd.playerId))
      throw new InvalidPayloadError('playerId must be a valid UUID');
    if (!cmd.roundId?.trim()) throw new InvalidPayloadError('roundId is required');
    if (!cmd.gameId?.trim()) throw new InvalidPayloadError('gameId is required');
    if (!VALID_KINDS.has(cmd.kind)) throw new InvalidPayloadError(`Invalid kind: ${cmd.kind}`);
    if (!cmd.money || typeof cmd.money !== 'object')
      throw new InvalidPayloadError('money object is required');
  }
}

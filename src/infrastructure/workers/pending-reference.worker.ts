import { LockMode } from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.use-case';
import { OutboxMessage } from '../../domain/entities/outbox-message';
import { WagerTransaction } from '../../domain/entities/wager-transaction';
import { Wallet } from '../../domain/entities/wallet';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/enums/wagering-enums';
import { WagerTransactionRejected } from '../../domain/events/integration-event';
import { Money } from '../../domain/value-objects/money';
import {
  OutboxMessageOrmEntity,
  WagerTransactionOrmEntity,
  WalletOrmEntity,
} from '../database/entities';
import { JsonLogger } from '../observability/json-logger';
import { MetricsService } from '../observability/metrics.service';

/**
 * Worker agendado para reprocessar transacoes PENDING_REFERENCE (referencia fora de ordem).
 * Usa backoff exponencial (padrao 5 tentativas: 2s -> 4s -> 8s -> 16s -> 32s, configuravel via env).
 * Esgotado o limite: transiciona para REJECTED (REFERENCE_NOT_FOUND_EXPIRED) + evento na outbox.
 */
@Injectable()
export class PendingReferenceWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    private readonly em: EntityManager,
    private readonly processUseCase: ProcessWagerTransactionUseCase,
    private readonly logger: JsonLogger,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    if (process.env.WORKERS_ENABLED === 'false') {
      return;
    }
    const intervalMs = Number(process.env.PENDING_REFERENCE_POLL_INTERVAL_MS ?? '1000');
    this.timer = setInterval(() => {
      void this.processDueOnce();
    }, intervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    while (this.running) {
      await Bun.sleep(20);
    }
  }

  async processDueOnce(): Promise<number> {
    this.running = true;
    let handledCount = 0;

    const maxAttempts = Number(process.env.PENDING_REFERENCE_MAX_ATTEMPTS ?? '5');
    const baseDelayMs = Number(process.env.PENDING_REFERENCE_BASE_DELAY_MS ?? '2000');

    try {
      const dueRows = await this.em.fork().getConnection().execute<Array<{ id: string }>>(
        `SELECT id
         FROM wager_transactions
         WHERE status = 'PENDING_REFERENCE'
           AND (next_reference_attempt_at IS NULL OR next_reference_attempt_at <= NOW())
         ORDER BY next_reference_attempt_at ASC NULLS FIRST, created_at ASC
         LIMIT 20`,
      );

      for (const { id } of dueRows) {
        await this.em.fork().transactional(async (txEm) => {
          const txRow = await txEm.findOne(
            WagerTransactionOrmEntity,
            { id },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          );
          if (!txRow || txRow.status !== WagerTransactionStatus.PendingReference) {
            return;
          }

          const walletRow = await txEm.findOne(
            WalletOrmEntity,
            { id: txRow.walletId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          );
          if (!walletRow) {
            return;
          }

          const now = new Date();
          const wallet = Wallet.rehydrate({
            id: walletRow.id,
            playerId: walletRow.playerId,
            currency: walletRow.currency,
            balance: Money.from({ amount: walletRow.balanceAmount, currency: walletRow.currency }),
            version: walletRow.version,
            createdAt: walletRow.createdAt,
            updatedAt: walletRow.updatedAt,
          });

          const tx = WagerTransaction.rehydrate({
            id: txRow.id,
            providerId: txRow.providerId,
            externalTransactionId: txRow.externalTransactionId,
            idempotencyKey: txRow.idempotencyKey,
            payloadHash: txRow.payloadHash,
            walletId: txRow.walletId,
            playerId: txRow.playerId,
            roundId: txRow.roundId,
            gameId: txRow.gameId,
            kind: txRow.kind as WagerTransactionKind,
            money: Money.from({ amount: txRow.amount, currency: txRow.currency }),
            referenceExternalTransactionId: txRow.referenceExternalTransactionId ?? undefined,
            createdAt: txRow.createdAt,
            status: txRow.status as WagerTransactionStatus,
            referenceTransactionId: txRow.referenceTransactionId ?? undefined,
            failureCode: (txRow.failureCode as FailureCode) ?? undefined,
            resultingBalance:
              txRow.resultingBalanceAmount && txRow.resultingBalanceCurrency
                ? Money.from({
                    amount: txRow.resultingBalanceAmount,
                    currency: txRow.resultingBalanceCurrency,
                  })
                : undefined,
            referenceAttempts: txRow.referenceAttempts,
            nextReferenceAttemptAt: txRow.nextReferenceAttemptAt ?? undefined,
            processedAt: txRow.processedAt ?? undefined,
          });

          const correlationId = Bun.randomUUIDv7();
          const result = await this.processUseCase.evaluateAndApply(
            txEm,
            wallet,
            walletRow,
            tx,
            { correlationId, now, baseDelayMs, existingRow: txRow },
          );

          if (result.status === WagerTransactionStatus.PendingReference) {
            // Referencia ainda ausente: checa limite de tentativas
            if (tx.referenceAttempts + 1 >= maxAttempts) {
              tx.reject(FailureCode.ReferenceNotFoundExpired, wallet.balance, now);
              txRow.status = tx.status;
              txRow.failureCode = tx.failureCode ?? null;
              txRow.resultingBalanceAmount = wallet.balance.toJSON().amount;
              txRow.resultingBalanceCurrency = wallet.currency;
              txRow.referenceAttempts = tx.referenceAttempts + 1;
              txRow.nextReferenceAttemptAt = null;
              txRow.processedAt = now;

              const event = WagerTransactionRejected.from(tx, {
                eventId: Bun.randomUUIDv7(),
                correlationId,
                causationId: tx.id,
                occurredAt: now,
              });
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

              this.metrics.incTransactionStatus(WagerTransactionStatus.Rejected);
              this.logger.warn('PENDING_REFERENCE_EXPIRED', {
                transactionId: tx.id,
                walletId: tx.walletId,
                providerId: tx.providerId,
                attempts: txRow.referenceAttempts,
              });
            } else {
              const delayMs = baseDelayMs * Math.pow(2, tx.referenceAttempts);
              const nextAttempt = new Date(now.getTime() + delayMs);
              tx.scheduleNextReferenceAttempt(nextAttempt);
              txRow.referenceAttempts = tx.referenceAttempts;
              txRow.nextReferenceAttemptAt = nextAttempt;
              this.metrics.incRetry();
            }
          } else {
            this.metrics.incTransactionStatus(result.status);
            this.logger.info('PENDING_REFERENCE_RESOLVED', {
              transactionId: tx.id,
              walletId: tx.walletId,
              providerId: tx.providerId,
              status: result.status,
            });
          }

          await txEm.flush();
          handledCount += 1;
        });
      }
    } catch (err) {
      this.logger.error('PENDING_REFERENCE_WORKER_ERROR', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    } finally {
      this.running = false;
    }

    return handledCount;
  }
}

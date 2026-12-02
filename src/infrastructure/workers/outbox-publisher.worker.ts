import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OutboxMessage } from '../../domain/entities/outbox-message';
import { createSqsClient } from '../messaging/sqs-client.factory';
import { JsonLogger } from '../observability/json-logger';
import { MetricsService } from '../observability/metrics.service';

export interface OutboxTransport {
  publish(message: {
    id: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}

/**
 * Worker concorrente da tabela outbox_messages (caixa de saida de eventos).
 * Usa SELECT ... FOR UPDATE SKIP LOCKED para que 3+ instancias publiquem em paralelo
 * sem bloquear umas as outras e sem perder eventos apos crash pos-commit.
 */
@Injectable()
export class OutboxPublisherWorker implements OnModuleInit, OnModuleDestroy {
  private readonly sqs: SQSClient;
  private readonly outboxQueueUrl?: string;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    private readonly em: EntityManager,
    private readonly logger: JsonLogger,
    private readonly metrics: MetricsService,
  ) {
    this.sqs = createSqsClient();
    this.outboxQueueUrl = process.env.SQS_OUTBOX_QUEUE_URL;
  }

  onModuleInit(): void {
    if (process.env.WORKERS_ENABLED === 'false') {
      return;
    }
    const intervalMs = Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? '1000');
    this.timer = setInterval(() => {
      void this.publishBatchOnce();
    }, intervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    // Aguarda ciclo atual encerrar (graceful shutdown)
    while (this.running) {
      await Bun.sleep(20);
    }
  }

  /**
   * Processa um lote pendente da outbox de forma segura sob concorrencia multi-instancia.
   * Aceita transport customizado para testes deterministicos de publicacao/crash.
   */
  async publishBatchOnce(customTransport?: OutboxTransport): Promise<number> {
    if (this.stopped && !customTransport) {
      return 0;
    }

    this.running = true;
    const batchSize = Number(process.env.OUTBOX_BATCH_SIZE ?? '20');
    let publishedCount = 0;

    try {
      await this.em.fork().transactional(async (txEm) => {
        const rows = await txEm.getConnection().execute<
          Array<{
            id: string;
            aggregate_id: string;
            event_type: string;
            payload: Record<string, unknown>;
            occurred_at: Date;
            attempts: number;
            next_attempt_at: Date;
            published_at: Date | null;
          }>
        >(
          `SELECT id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, published_at
           FROM outbox_messages
           WHERE published_at IS NULL AND next_attempt_at <= NOW()
           ORDER BY next_attempt_at ASC, occurred_at ASC
           LIMIT ?
           FOR UPDATE SKIP LOCKED`,
          [batchSize],
        );

        for (const row of rows) {
          const msg = OutboxMessage.rehydrate({
            id: row.id,
            aggregateId: row.aggregate_id,
            eventType: row.event_type,
            payload: row.payload,
            occurredAt: new Date(row.occurred_at),
            attempts: row.attempts,
            nextAttemptAt: new Date(row.next_attempt_at),
            publishedAt: row.published_at ? new Date(row.published_at) : undefined,
          });

          try {
            if (customTransport) {
              await customTransport.publish({
                id: msg.id,
                aggregateId: msg.aggregateId,
                eventType: msg.eventType,
                payload: msg.payload as Record<string, unknown>,
              });
            } else {
              await this.publishDefault(msg);
            }

            const now = new Date();
            msg.markPublished(now);
            await txEm.getConnection().execute(
              `UPDATE outbox_messages SET published_at = ? WHERE id = ?`,
              [now, msg.id],
            );
            publishedCount += 1;
            this.metrics.incOutboxPublished();
            this.logger.info('OUTBOX_EVENT_PUBLISHED', {
              eventId: msg.id,
              eventType: msg.eventType,
              walletId: msg.aggregateId,
            });
          } catch (err) {
            msg.scheduleRetry(new Date());
            await txEm.getConnection().execute(
              `UPDATE outbox_messages SET attempts = ?, next_attempt_at = ? WHERE id = ?`,
              [msg.attempts, msg.nextAttemptAt, msg.id],
            );
            this.metrics.incRetry();
            this.logger.warn('OUTBOX_EVENT_RETRY_SCHEDULED', {
              eventId: msg.id,
              eventType: msg.eventType,
              walletId: msg.aggregateId,
              attempts: msg.attempts,
              error: err instanceof Error ? err.message : 'unknown',
            });
          }
        }
      });

      const lagRows = await this.em
        .fork()
        .getConnection()
        .execute<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM outbox_messages WHERE published_at IS NULL`,
        );
      this.metrics.setOutboxLagPending(Number(lagRows[0]?.count ?? '0'));
    } catch (err) {
      this.logger.error('OUTBOX_POLL_ERROR', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    } finally {
      this.running = false;
    }

    return publishedCount;
  }

  private async publishDefault(msg: OutboxMessage): Promise<void> {
    if (!this.outboxQueueUrl) {
      // Sem fila de eventos externa configurada: confirmacao via log estruturado
      return;
    }

    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.outboxQueueUrl,
        MessageBody: JSON.stringify(msg.payload),
        ...(this.outboxQueueUrl.endsWith('.fifo')
          ? {
              MessageGroupId: msg.aggregateId,
              MessageDeduplicationId: msg.id,
            }
          : {}),
      }),
    );
  }
}

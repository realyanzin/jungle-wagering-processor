import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  IdempotencyConflictError,
  InboxPayloadConflictError,
  InvalidPayloadError,
  WalletNotFoundError,
} from '../../application/errors/application-errors';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.use-case';
import { WagerTransactionKind } from '../../domain/enums/wagering-enums';
import { computePayloadHash } from '../../domain/services/payload-hash';
import { InvalidMoneyError, MoneyProps } from '../../domain/value-objects/money';
import {
  createSqsClient,
  getSqsDlqUrl,
  getSqsQueueUrl,
} from '../messaging/sqs-client.factory';
import { JsonLogger } from '../observability/json-logger';
import { MetricsService } from '../observability/metrics.service';

interface SqsWagerEnvelope {
  messageId: string;
  type: string;
  occurredAt?: string;
  data: {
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
  };
}

export interface ConsumeOptions {
  /** Hook opcional para testes de crash entre COMMIT e ACK (Secao 13, cenario 5). */
  beforeAck?: (messageId: string) => Promise<void> | void;
  waitTimeSeconds?: number;
}

const CONSUMER_NAME = 'wager-transactions-consumer';

/**
 * Consumidor da fila AWS SQS FIFO (wager-transactions.fifo).
 * - Reutiliza o MESMO ProcessWagerTransactionUseCase da API HTTP;
 * - Deduplica via inbox_messages (portaria das mensagens SQS) dentro da mesma transacao;
 * - Faz ACK (DeleteMessage) SOMENTE apos o COMMIT;
 * - Erros permanentes (poison pill) -> DLQ; transitórios -> retry sem ACK;
 * - Em SIGTERM (onModuleDestroy), conclui mensagens em andamento ou devolve visibilidade.
 */
@Injectable()
export class SqsWagerConsumerWorker implements OnModuleInit, OnModuleDestroy {
  private readonly sqs: SQSClient;
  private readonly queueUrl: string;
  private readonly dlqUrl: string;
  private stopped = false;
  private loopPromise?: Promise<void>;
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly processUseCase: ProcessWagerTransactionUseCase,
    private readonly logger: JsonLogger,
    private readonly metrics: MetricsService,
  ) {
    this.sqs = createSqsClient();
    this.queueUrl = getSqsQueueUrl();
    this.dlqUrl = getSqsDlqUrl();
  }

  onModuleInit(): void {
    if (process.env.WORKERS_ENABLED === 'false') {
      return;
    }
    this.loopPromise = this.runLoop();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    const deadline = Date.now() + 5000;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    // Se sobrou alguma mensagem presa apos o grace period, devolve visibilidade imediatamente
    for (const receiptHandle of this.inFlight) {
      try {
        await this.sqs.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.queueUrl,
            ReceiptHandle: receiptHandle,
            VisibilityTimeout: 0,
          }),
        );
      } catch {
        // Ignora erro de rede durante shutdown
      }
    }
    await this.loopPromise?.catch(() => undefined);
  }

  private async runLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.pollOnce({ waitTimeSeconds: 2 });
      } catch (err) {
        this.logger.error('SQS_POLL_ERROR', {
          error: err instanceof Error ? err.message : 'unknown',
        });
        await Bun.sleep(1000);
      }
    }
  }

  async pollOnce(options: ConsumeOptions = {}): Promise<number> {
    const response = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: 5,
        WaitTimeSeconds: options.waitTimeSeconds ?? 0,
      }),
    );

    const messages = response.Messages ?? [];
    for (const msg of messages) {
      await this.handleMessage(msg, options);
    }
    return messages.length;
  }

  async handleMessage(msg: Message, options: ConsumeOptions = {}): Promise<void> {
    const receiptHandle = msg.ReceiptHandle;
    if (!receiptHandle) return;

    this.inFlight.add(receiptHandle);
    const startMs = performance.now();

    try {
      const envelope = this.parseEnvelope(msg.Body);
      const payloadHash = computePayloadHash(envelope.data as unknown as Record<string, unknown>);

      const result = await this.processUseCase.execute({
        providerId: envelope.data.providerId,
        externalTransactionId: envelope.data.externalTransactionId,
        idempotencyKey:
          envelope.data.idempotencyKey ||
          `${envelope.data.providerId}:${envelope.data.externalTransactionId}`,
        playerId: envelope.data.playerId,
        walletId: envelope.data.walletId,
        roundId: envelope.data.roundId,
        gameId: envelope.data.gameId,
        kind: envelope.data.kind,
        money: envelope.data.money,
        referenceExternalTransactionId: envelope.data.referenceExternalTransactionId,
        correlationId: envelope.messageId,
        inbox: {
          consumerName: CONSUMER_NAME,
          messageId: envelope.messageId,
          payloadHash,
        },
      });

      this.metrics.observeProcessingLatency(performance.now() - startMs);
      if (result.duplicateInboxMessage || result.idempotentReplay) {
        this.metrics.incDuplicate();
      } else {
        this.metrics.incTransactionStatus(result.status);
      }

      // Hook opcional para teste de crash POS-COMMIT e PRE-ACK
      if (options.beforeAck) {
        await options.beforeAck(envelope.messageId);
      }

      // ACK somente APOS o COMMIT SQL!
      await this.ack(receiptHandle);

      this.logger.info('SQS_MESSAGE_PROCESSED', {
        messageId: envelope.messageId,
        transactionId: result.transactionId,
        walletId: envelope.data.walletId,
        providerId: envelope.data.providerId,
        status: result.status,
        duplicate: Boolean(result.duplicateInboxMessage || result.idempotentReplay),
      });
    } catch (err) {
      if (this.isPermanentError(err)) {
        await this.sendToDlq(msg, err instanceof Error ? err.message : 'permanent_error');
        await this.ack(receiptHandle);
        this.metrics.incDlq();
        this.logger.warn('SQS_MESSAGE_SENT_TO_DLQ', {
          messageId: msg.MessageId,
          reason: err instanceof Error ? err.message : 'permanent_error',
        });
      } else {
        // Erro transitorio: NAO faz ACK — deixa visibilidade expirar para retry automatico
        this.metrics.incRetry();
        this.logger.warn('SQS_MESSAGE_RETRY_DEFERRED', {
          messageId: msg.MessageId,
          error: err instanceof Error ? err.message : 'transient_error',
        });
      }
    } finally {
      this.inFlight.delete(receiptHandle);
    }
  }

  private parseEnvelope(body?: string): SqsWagerEnvelope {
    if (!body) {
      throw new InvalidPayloadError('Empty SQS message body');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new InvalidPayloadError('Malformed JSON in SQS message');
    }
    const env = parsed as Partial<SqsWagerEnvelope>;
    if (!env.messageId || env.type !== 'WagerTransactionRequested' || !env.data) {
      throw new InvalidPayloadError('Invalid WagerTransactionRequested envelope');
    }
    return env as SqsWagerEnvelope;
  }

  private isPermanentError(err: unknown): boolean {
    return (
      err instanceof InvalidPayloadError ||
      err instanceof InvalidMoneyError ||
      err instanceof WalletNotFoundError ||
      err instanceof IdempotencyConflictError ||
      err instanceof InboxPayloadConflictError
    );
  }

  private async ack(receiptHandle: string): Promise<void> {
    await this.sqs.send(
      new DeleteMessageCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
      }),
    );
  }

  private async sendToDlq(msg: Message, reason: string): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.dlqUrl,
        MessageBody: JSON.stringify({
          originalMessageId: msg.MessageId,
          reason,
          body: msg.Body ?? '',
          deadLetteredAt: new Date().toISOString(),
        }),
        MessageGroupId: 'dlq',
        MessageDeduplicationId: `${msg.MessageId ?? Bun.randomUUIDv7()}-${Date.now()}`,
      }),
    );
  }
}

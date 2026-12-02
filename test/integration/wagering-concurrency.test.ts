import 'reflect-metadata';
import {
  ChangeMessageVisibilityCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/postgresql';
import { Test, TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { AppModule } from '../../src/app.module';
import { IdempotencyConflictError } from '../../src/application/errors/application-errors';
import { CreateWalletUseCase } from '../../src/application/use-cases/create-wallet.use-case';
import { ProcessWagerTransactionUseCase } from '../../src/application/use-cases/process-wager-transaction.use-case';
import { ReconcileWalletUseCase } from '../../src/application/use-cases/reconcile-wallet.use-case';
import { WalletQueriesUseCase } from '../../src/application/use-cases/wallet-queries.use-case';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../src/domain/enums/wagering-enums';
import {
  createSqsClient,
  getSqsDlqUrl,
  getSqsQueueUrl,
} from '../../src/infrastructure/messaging/sqs-client.factory';
import { OutboxPublisherWorker } from '../../src/infrastructure/workers/outbox-publisher.worker';
import { PendingReferenceWorker } from '../../src/infrastructure/workers/pending-reference.worker';
import { SqsWagerConsumerWorker } from '../../src/infrastructure/workers/sqs-wager-consumer.worker';

/**
 * Suite de Integracao e Concorrencia Real contra PostgreSQL (porta 5433) e LocalStack SQS (porta 4566).
 * Cobre todos os 8 cenarios obrigatorios da Secao 13 do SPEC.md.
 */
describe('Integration & Concurrency (PostgreSQL + LocalStack reais)', () => {
  let moduleRef: TestingModule;
  let em: EntityManager;
  let createWallet: CreateWalletUseCase;
  let processTx: ProcessWagerTransactionUseCase;
  let reconcileWallet: ReconcileWalletUseCase;
  let queries: WalletQueriesUseCase;
  let outboxWorker: OutboxPublisherWorker;
  let pendingRefWorker: PendingReferenceWorker;
  let sqsConsumer: SqsWagerConsumerWorker;

  const sqs = createSqsClient();
  const queueUrl = getSqsQueueUrl();
  const dlqUrl = getSqsDlqUrl();

  async function bootApp(): Promise<TestingModule> {
    process.env.WORKERS_ENABLED = 'false';
    process.env.LOG_SILENT = 'true';
    process.env.PENDING_REFERENCE_BASE_DELAY_MS = '50';
    process.env.PENDING_REFERENCE_MAX_ATTEMPTS = '3';

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await mod.init();
    return mod;
  }

  async function resetDatabase(manager: EntityManager): Promise<void> {
    const conn = manager.fork().getConnection();
    // Desabilita temporariamente trigger apenas para limpar tabela de testes (ou usa TRUNCATE que nao dispara BEFORE DELETE)
    await conn.execute(
      `TRUNCATE TABLE outbox_messages, inbox_messages, wallet_ledger_entries, wager_transactions, wallets CASCADE`,
    );
  }

  async function drainQueue(url: string): Promise<void> {
    try {
      await sqs.send(new PurgeQueueCommand({ QueueUrl: url }));
    } catch {
      // PurgeQueue pode ter cooldown de 60s; faz drain manual como fallback
      for (let i = 0; i < 5; i++) {
        const res = await sqs.send(
          new ReceiveMessageCommand({ QueueUrl: url, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 }),
        );
        if (!res.Messages?.length) break;
      }
    }
  }

  beforeAll(async () => {
    moduleRef = await bootApp();
    em = moduleRef.get(EntityManager);
    createWallet = moduleRef.get(CreateWalletUseCase);
    processTx = moduleRef.get(ProcessWagerTransactionUseCase);
    reconcileWallet = moduleRef.get(ReconcileWalletUseCase);
    queries = moduleRef.get(WalletQueriesUseCase);
    outboxWorker = moduleRef.get(OutboxPublisherWorker);
    pendingRefWorker = moduleRef.get(PendingReferenceWorker);
    sqsConsumer = moduleRef.get(SqsWagerConsumerWorker);

    await resetDatabase(em);
    await drainQueue(queueUrl);
    await drainQueue(dlqUrl);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('Cenario 1: mesma aposta enviada 50 vezes em paralelo gera exatamente 1 debito e 49 replays', async () => {
    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '500.00', currency: 'BRL' },
    });

    const cmd = {
      providerId: 'provider-a',
      externalTransactionId: `bet-50x-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-50x-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-50x',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: { amount: '25.00', currency: 'BRL' },
    };

    const results = await Promise.all(
      Array.from({ length: 50 }, () => processTx.execute(cmd)),
    );

    const processedFresh = results.filter((r) => !r.idempotentReplay);
    const replays = results.filter((r) => r.idempotentReplay);

    expect(processedFresh).toHaveLength(1);
    expect(replays).toHaveLength(49);
    for (const r of results) {
      expect(r.status).toBe(WagerTransactionStatus.Processed);
      expect(r.balance).toEqual({ amount: '475.00', currency: 'BRL' });
    }

    const ledger = await queries.getWalletLedger(wallet.id);
    // 1 OPENING + 1 BET = 2 lancamentos no extrato
    expect(ledger.entries).toHaveLength(2);

    const recon = await reconcileWallet.execute(wallet.id);
    expect(recon.consistent).toBe(true);
    expect(recon.storedBalance).toEqual({ amount: '475.00', currency: 'BRL' });
    expect(recon.difference).toEqual({ amount: '0.00', currency: 'BRL' });
  });

  it('Cenario 2 (Secao 8): saldo 100.00 BRL + duas apostas de 80.00 BRL simultaneas -> 1 PROCESSED, 1 REJECTED, saldo 20.00', async () => {
    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '100.00', currency: 'BRL' },
    });

    const bet1 = processTx.execute({
      providerId: 'provider-a',
      externalTransactionId: `race-1-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-race-1-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-race',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: { amount: '80.00', currency: 'BRL' },
    });

    const bet2 = processTx.execute({
      providerId: 'provider-a',
      externalTransactionId: `race-2-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-race-2-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-race',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: { amount: '80.00', currency: 'BRL' },
    });

    const results = await Promise.all([bet1, bet2]);
    const processed = results.filter((r) => r.status === WagerTransactionStatus.Processed);
    const rejected = results.filter((r) => r.status === WagerTransactionStatus.Rejected);

    expect(processed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.failureCode).toBe(FailureCode.InsufficientBalance);

    const finalWallet = await queries.getWallet(wallet.id);
    expect(finalWallet.balance).toEqual({ amount: '20.00', currency: 'BRL' });

    const ledger = await queries.getWalletLedger(wallet.id);
    const debits = ledger.entries.filter((e) => e.direction === 'DEBIT');
    expect(debits).toHaveLength(1);

    const recon = await reconcileWallet.execute(wallet.id);
    expect(recon.consistent).toBe(true);
  });

  it('Cenario 3: wallets distintas processadas em paralelo sem lock global', async () => {
    const wallets = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const playerId = Bun.randomUUIDv7();
        return createWallet.execute({
          playerId,
          initialBalance: { amount: '100.00', currency: 'BRL' },
        });
      }),
    );

    const results = await Promise.all(
      wallets.map((w, idx) =>
        processTx.execute({
          providerId: 'provider-a',
          externalTransactionId: `par-w-${idx}-${Bun.randomUUIDv7()}`,
          idempotencyKey: `key-par-w-${idx}-${Bun.randomUUIDv7()}`,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `round-${idx}`,
          gameId: 'fortune-chimp',
          kind: WagerTransactionKind.Bet,
          money: { amount: '30.00', currency: 'BRL' },
        }),
      ),
    );

    for (const r of results) {
      expect(r.status).toBe(WagerTransactionStatus.Processed);
      expect(r.balance).toEqual({ amount: '70.00', currency: 'BRL' });
    }

    for (const w of wallets) {
      const recon = await reconcileWallet.execute(w.id);
      expect(recon.consistent).toBe(true);
    }
  });

  it('Cenario 4: 3 instancias independentes simultaneas contra a mesma wallet preservam consistencia', async () => {
    const inst1 = await bootApp();
    const inst2 = await bootApp();
    const inst3 = await bootApp();

    try {
      const playerId = Bun.randomUUIDv7();
      const wallet = await inst1.get(CreateWalletUseCase).execute({
        playerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      });

      const instances = [inst1, inst2, inst3];
      // 9 apostas de 20.00 distribuidas entre 3 instancias (so 5 podem passar: 5 * 20 = 100!)
      const calls = Array.from({ length: 9 }, (_, i) => {
        const uc = instances[i % 3]!.get(ProcessWagerTransactionUseCase);
        return uc.execute({
          providerId: 'provider-multi',
          externalTransactionId: `m3-${i}-${Bun.randomUUIDv7()}`,
          idempotencyKey: `key-m3-${i}-${Bun.randomUUIDv7()}`,
          playerId,
          walletId: wallet.id,
          roundId: `round-m3-${i}`,
          gameId: 'fortune-chimp',
          kind: WagerTransactionKind.Bet,
          money: { amount: '20.00', currency: 'BRL' },
        });
      });

      const results = await Promise.all(calls);
      const ok = results.filter((r) => r.status === WagerTransactionStatus.Processed);
      const rej = results.filter((r) => r.status === WagerTransactionStatus.Rejected);

      expect(ok).toHaveLength(5);
      expect(rej).toHaveLength(4);

      const recon = await inst2.get(ReconcileWalletUseCase).execute(wallet.id);
      expect(recon.consistent).toBe(true);
      expect(recon.storedBalance).toEqual({ amount: '0.00', currency: 'BRL' });
    } finally {
      await Promise.all([inst1.close(), inst2.close(), inst3.close()]);
    }
  });

  it('Cenario 5: worker SQS morto DEPOIS do commit e ANTES do ack -> redelivery nao duplica debito', async () => {
    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '100.00', currency: 'BRL' },
    });

    const messageId = `msg-crash-${Bun.randomUUIDv7()}`;
    const extId = `sqs-bet-${Bun.randomUUIDv7()}`;

    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageGroupId: wallet.id,
        MessageDeduplicationId: messageId,
        MessageBody: JSON.stringify({
          messageId,
          type: 'WagerTransactionRequested',
          occurredAt: new Date().toISOString(),
          data: {
            providerId: 'provider-sqs',
            externalTransactionId: extId,
            idempotencyKey: `provider-sqs:${extId}`,
            playerId,
            walletId: wallet.id,
            roundId: 'round-sqs',
            gameId: 'fortune-chimp',
            kind: 'BET',
            money: { amount: '35.00', currency: 'BRL' },
          },
        }),
      }),
    );

    // 1a entrega: COMMIT ocorre no Postgres, mas simulamos crash ANTES do ACK!
    const received1 = await sqs.send(
      new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 2 }),
    );
    expect(received1.Messages?.length).toBe(1);
    const sqsMsg = received1.Messages![0]!;

    await sqsConsumer.handleMessage(sqsMsg, {
      beforeAck: () => {
        throw new Error('SIMULATED_CRASH_BEFORE_ACK');
      },
    });

    // Devolve visibilidade imediatamente para simular redelivery pelo SQS apos timeout
    await sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: sqsMsg.ReceiptHandle!,
        VisibilityTimeout: 0,
      }),
    );

    // 2a entrega (redelivery): Inbox detecta duplicata e faz ACK sem debitar de novo!
    const processedCount = await sqsConsumer.pollOnce({ waitTimeSeconds: 2 });
    expect(processedCount).toBe(1);

    const w = await queries.getWallet(wallet.id);
    expect(w.balance).toEqual({ amount: '65.00', currency: 'BRL' });

    const recon = await reconcileWallet.execute(wallet.id);
    expect(recon.consistent).toBe(true);
    expect(recon.checkedEntries).toBe(2); // OPENING + 1 unico BET
  });

  it('Cenario 6: dois publishers concorrentes sobre a mesma outbox publicam cada evento exatamente 1 vez', async () => {
    // Marca eventos de cenarios anteriores como publicados para isolar exatamente os 10 novos
    await em
      .fork()
      .getConnection()
      .execute(`UPDATE outbox_messages SET published_at = NOW() WHERE published_at IS NULL`);

    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '200.00', currency: 'BRL' },
    });

    for (let i = 0; i < 4; i++) {
      await processTx.execute({
        providerId: 'provider-outbox',
        externalTransactionId: `out-${i}-${Bun.randomUUIDv7()}`,
        idempotencyKey: `key-out-${i}-${Bun.randomUUIDv7()}`,
        playerId,
        walletId: wallet.id,
        roundId: `r-out-${i}`,
        gameId: 'fortune-chimp',
        kind: WagerTransactionKind.Bet,
        money: { amount: '10.00', currency: 'BRL' },
      });
    }

    const publishedIds: string[] = [];
    const transport = {
      async publish(msg: { id: string }) {
        await Bun.sleep(10);
        publishedIds.push(msg.id);
      },
    };

    // Dois publishers concorrentes rodando simultaneamente (FOR UPDATE SKIP LOCKED)
    await Promise.all([
      outboxWorker.publishBatchOnce(transport),
      outboxWorker.publishBatchOnce(transport),
    ]);

    // 2 eventos do OPENING + 4 * 2 eventos dos 4 BETs = 10 eventos, ZERO duplicatas!
    expect(publishedIds).toHaveLength(10);
    expect(new Set(publishedIds).size).toBe(10);
  });

  it('Cenario 7: REFUND entregue ANTES da BET nasce PENDING_REFERENCE e e resolvido pelo worker apos a BET chegar', async () => {
    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '100.00', currency: 'BRL' },
    });

    const betExtId = `bet-ooo-${Bun.randomUUIDv7()}`;

    // 1) REFUND chega ANTES da BET!
    const refundRes = await processTx.execute({
      providerId: 'provider-ooo',
      externalTransactionId: `ref-ooo-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-ref-ooo-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-ooo',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Refund,
      money: { amount: '40.00', currency: 'BRL' },
      referenceExternalTransactionId: betExtId,
    });

    expect(refundRes.status).toBe(WagerTransactionStatus.PendingReference);

    // 2) Agora a BET chega!
    const betRes = await processTx.execute({
      providerId: 'provider-ooo',
      externalTransactionId: betExtId,
      idempotencyKey: `key-bet-ooo-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-ooo',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: { amount: '40.00', currency: 'BRL' },
    });
    expect(betRes.status).toBe(WagerTransactionStatus.Processed);
    expect(betRes.balance).toEqual({ amount: '60.00', currency: 'BRL' });

    // 3) Aguarda baseDelayMs (50ms) e roda o PendingReferenceWorker
    await Bun.sleep(80);
    const handled = await pendingRefWorker.processDueOnce();
    expect(handled).toBeGreaterThanOrEqual(1);

    // 4) O REFUND agora esta PROCESSED e o saldo voltou para 100.00!
    const txView = await queries.getTransactionById(refundRes.transactionId);
    expect(txView.status).toBe(WagerTransactionStatus.Processed);
    expect(txView.referenceTransactionId).toBe(betRes.transactionId);

    const recon = await reconcileWallet.execute(wallet.id);
    expect(recon.consistent).toBe(true);
    expect(recon.storedBalance).toEqual({ amount: '100.00', currency: 'BRL' });
  });

  it('Cenario 8 + Regras Extras: reinicio do servico, conflito de idempotencia (409), ROLLBACK com saldo insuficiente e reconciliacao final', async () => {
    const playerId = Bun.randomUUIDv7();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '50.00', currency: 'BRL' },
    });

    const winExtId = `win-rb-${Bun.randomUUIDv7()}`;
    const winKey = `key-win-${Bun.randomUUIDv7()}`;

    await processTx.execute({
      providerId: 'provider-extra',
      externalTransactionId: winExtId,
      idempotencyKey: winKey,
      playerId,
      walletId: wallet.id,
      roundId: 'round-rb',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Win,
      money: { amount: '50.00', currency: 'BRL' },
    });

    // Conflito de idempotencia: mesma chave com valor diferente -> IdempotencyConflictError (409)
    await expect(
      processTx.execute({
        providerId: 'provider-extra',
        externalTransactionId: winExtId,
        idempotencyKey: winKey,
        playerId,
        walletId: wallet.id,
        roundId: 'round-rb',
        gameId: 'fortune-chimp',
        kind: WagerTransactionKind.Win,
        money: { amount: '99.00', currency: 'BRL' },
      }),
    ).rejects.toThrow(IdempotencyConflictError);

    // Gasta 80.00 (fica 20.00) e tenta ROLLBACK do WIN de 50.00 -> REVERSAL_INSUFFICIENT_BALANCE!
    await processTx.execute({
      providerId: 'provider-extra',
      externalTransactionId: `bet-drain-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-drain-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-rb',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: { amount: '80.00', currency: 'BRL' },
    });

    const rbResult = await processTx.execute({
      providerId: 'provider-extra',
      externalTransactionId: `rb-win-${Bun.randomUUIDv7()}`,
      idempotencyKey: `key-rb-win-${Bun.randomUUIDv7()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'round-rb',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Rollback,
      money: { amount: '50.00', currency: 'BRL' },
      referenceExternalTransactionId: winExtId,
    });
    expect(rbResult.status).toBe(WagerTransactionStatus.Rejected);
    expect(rbResult.failureCode).toBe(FailureCode.ReversalInsufficientBalance);

    // Simula reinicio completo do servico (nova instancia NestJS/MikroORM do zero)
    const restarted = await bootApp();
    try {
      const recon = await restarted.get(ReconcileWalletUseCase).execute(wallet.id);
      expect(recon.consistent).toBe(true);
      expect(recon.storedBalance).toEqual({ amount: '20.00', currency: 'BRL' });
      expect(recon.calculatedBalance).toEqual({ amount: '20.00', currency: 'BRL' });
      expect(recon.difference).toEqual({ amount: '0.00', currency: 'BRL' });
    } finally {
      await restarted.close();
    }
  });
});

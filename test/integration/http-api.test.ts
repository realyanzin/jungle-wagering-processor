import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { AppModule } from '../../src/app.module';
import { DomainHttpExceptionFilter } from '../../src/interface/http/domain-exception.filter';

describe('HTTP API End-to-End (NestJS + PostgreSQL + LocalStack reais)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.WORKERS_ENABLED = 'false';
    process.env.LOG_SILENT = 'true';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new DomainHttpExceptionFilter());
    await app.listen(0);

    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : 3099;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('GET /health/live, /health/ready e /metrics respondem 200 sem autenticacao', async () => {
    const live = await fetch(`${baseUrl}/health/live`);
    expect(live.status).toBe(200);
    const liveJson = (await live.json()) as { status: string };
    expect(liveJson.status).toBe('ok');

    const ready = await fetch(`${baseUrl}/health/ready`);
    expect(ready.status).toBe(200);
    const readyJson = (await ready.json()) as {
      status: string;
      dependencies: { postgres: string; sqs: string };
    };
    expect(readyJson.status).toBe('ready');
    expect(readyJson.dependencies).toEqual({ postgres: 'ok', sqs: 'ok' });

    const metrics = await fetch(`${baseUrl}/metrics`);
    expect(metrics.status).toBe(200);
    const metricsJson = (await metrics.json()) as { outboxLagPending: number };
    expect(typeof metricsJson.outboxLagPending).toBe('number');
  });

  it('fluxo HTTP completo: criar wallet (201), duplicata (409), BET (200), replay (200), conflito (409), 422, 202, cursor ledger e reconciliacao', async () => {
    const playerId = Bun.randomUUIDv7();

    // 1) POST /wallets -> 201
    const createRes = await fetch(`${baseUrl}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    expect(createRes.status).toBe(201);
    const wallet = (await createRes.json()) as {
      id: string;
      balance: { amount: string; currency: string };
      version: number;
    };
    expect(wallet.balance).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);

    // 2) Wallet duplicada -> 409
    const dupRes = await fetch(`${baseUrl}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: '10.00', currency: 'BRL' },
      }),
    });
    expect(dupRes.status).toBe(409);

    // 3) POST /wagering/transactions sem Idempotency-Key -> 400
    const noKeyRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noKeyRes.status).toBe(400);

    // 4) BET valida -> 200
    const extId = `http-bet-${Bun.randomUUIDv7()}`;
    const idemKey = `provider-http:${extId}`;
    const betPayload = {
      providerId: 'provider-http',
      externalTransactionId: extId,
      playerId,
      walletId: wallet.id,
      roundId: 'round-http-1',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '30.00', currency: 'BRL' },
    };

    const betRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemKey },
      body: JSON.stringify(betPayload),
    });
    expect(betRes.status).toBe(200);
    const betBody = (await betRes.json()) as {
      transactionId: string;
      status: string;
      balance: { amount: string; currency: string };
      idempotentReplay: boolean;
    };
    expect(betBody.status).toBe('PROCESSED');
    expect(betBody.balance).toEqual({ amount: '70.00', currency: 'BRL' });
    expect(betBody.idempotentReplay).toBe(false);

    // 5) Replay identico -> 200 com idempotentReplay: true
    const replayRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemKey },
      body: JSON.stringify(betPayload),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { idempotentReplay: boolean };
    expect(replayBody.idempotentReplay).toBe(true);

    // 6) Mesma key com payload diferente -> 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemKey },
      body: JSON.stringify({ ...betPayload, money: { amount: '50.00', currency: 'BRL' } }),
    });
    expect(conflictRes.status).toBe(409);

    // 7) Saldo insuficiente -> 422 Unprocessable Entity
    const rejRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `provider-http:over-${Bun.randomUUIDv7()}`,
      },
      body: JSON.stringify({
        ...betPayload,
        externalTransactionId: `over-${Bun.randomUUIDv7()}`,
        money: { amount: '90.00', currency: 'BRL' },
      }),
    });
    expect(rejRes.status).toBe(422);

    // 8) REFUND com referencia ausente -> 202 Accepted (PENDING_REFERENCE)
    const pendRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `provider-http:pend-${Bun.randomUUIDv7()}`,
      },
      body: JSON.stringify({
        ...betPayload,
        externalTransactionId: `pend-${Bun.randomUUIDv7()}`,
        kind: 'REFUND',
        referenceExternalTransactionId: 'bet-nao-chegou-ainda',
      }),
    });
    expect(pendRes.status).toBe(202);

    // 9) Paginacao por cursor no extrato (limit=1 -> 2 paginas)
    const page1Res = await fetch(`${baseUrl}/wallets/${wallet.id}/ledger?limit=1`);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { entries: unknown[]; nextCursor: string | null };
    expect(page1.entries).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await fetch(
      `${baseUrl}/wallets/${wallet.id}/ledger?limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { entries: unknown[]; nextCursor: string | null };
    expect(page2.entries).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();

    // 10) Reconciliacao HTTP -> 200 e consistent: true
    const reconRes = await fetch(`${baseUrl}/wallets/${wallet.id}/reconciliation`, {
      method: 'POST',
    });
    expect(reconRes.status).toBe(200);
    const recon = (await reconRes.json()) as {
      consistent: boolean;
      storedBalance: { amount: string; currency: string };
      difference: { amount: string; currency: string };
    };
    expect(recon.consistent).toBe(true);
    expect(recon.storedBalance).toEqual({ amount: '70.00', currency: 'BRL' });
    expect(recon.difference).toEqual({ amount: '0.00', currency: 'BRL' });
  });
});

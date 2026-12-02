import { describe, expect, it } from 'bun:test';
import { InboxMessage } from '../../src/domain/entities/inbox-message';
import { OutboxMessage } from '../../src/domain/entities/outbox-message';
import { WagerTransaction } from '../../src/domain/entities/wager-transaction';
import { Wallet } from '../../src/domain/entities/wallet';
import {
  FailureCode,
  WagerTransactionKind,
} from '../../src/domain/enums/wagering-enums';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../src/domain/events/integration-event';
import { canonicalJson, computePayloadHash } from '../../src/domain/services/payload-hash';
import { Money } from '../../src/domain/value-objects/money';

describe('InboxMessage, OutboxMessage, IntegrationEvent & PayloadHash', () => {
  it('InboxMessage nasce nao processada e marca processedAt', () => {
    const inbox = InboxMessage.receive({
      messageId: 'msg-123',
      consumerName: 'wager-consumer',
      payloadHash: 'a'.repeat(64),
    });

    expect(inbox.isProcessed()).toBe(false);
    const doneAt = new Date('2026-12-02T10:00:00.000Z');
    inbox.markProcessed(doneAt);

    expect(inbox.isProcessed()).toBe(true);
    expect(inbox.processedAt).toEqual(doneAt);
  });

  it('IntegrationEvent subclasses geram envelope JSON estavel com MoneyProps e OutboxMessage aplica backoff exponencial', () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
      createdAt: now,
    });
    const entry = wallet.debit(Money.from({ amount: '25.00', currency: 'BRL' }), {
      entryId: 'entry-1',
      transactionId: 'tx-1',
      at: now,
    });

    const balanceEvent = WalletBalanceChanged.from(wallet, entry, {
      eventId: 'evt-1',
      correlationId: 'corr-1',
      occurredAt: now,
    });

    const json = balanceEvent.toJSON();
    expect(json.eventType).toBe('WalletBalanceChanged');
    expect(json.version).toBe(1);
    expect(json.data.balanceBefore).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(json.data.balanceAfter).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(json.data.walletVersion).toBe(2);

    const outbox = OutboxMessage.enqueue(balanceEvent);
    expect(outbox.isPending()).toBe(true);
    expect(outbox.isDue(now)).toBe(true);

    // 1a falha -> backoff 1s
    outbox.scheduleRetry(now, 1000);
    expect(outbox.attempts).toBe(1);
    expect(outbox.nextAttemptAt).toEqual(new Date('2026-12-02T10:00:01.000Z'));
    expect(outbox.isDue(now)).toBe(false);

    // 2a falha -> backoff 2s
    outbox.scheduleRetry(now, 1000);
    expect(outbox.attempts).toBe(2);
    expect(outbox.nextAttemptAt).toEqual(new Date('2026-12-02T10:00:02.000Z'));

    outbox.markPublished(now);
    expect(outbox.isPending()).toBe(false);
  });

  it('gera eventos WagerTransactionProcessed, Rejected e PendingReference corretamente', () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const base = {
      id: 'tx-1',
      providerId: 'provider-a',
      externalTransactionId: 'ext-1',
      idempotencyKey: 'provider-a:ext-1',
      payloadHash: 'a'.repeat(64),
      walletId: 'wallet-1',
      playerId: 'player-1',
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      money: Money.from({ amount: '25.00', currency: 'BRL' }),
      createdAt: now,
    };

    const txProcessed = WagerTransaction.create({ ...base, kind: WagerTransactionKind.Loss, money: Money.zero('BRL') });
    txProcessed.markProcessed(undefined, Money.from({ amount: '100.00', currency: 'BRL' }), now);
    const e1 = WagerTransactionProcessed.from(txProcessed, { eventId: 'e1', correlationId: 'c1', occurredAt: now });
    expect(e1.eventType).toBe('WagerTransactionProcessed');
    expect(e1.toJSON().data.kind).toBe(WagerTransactionKind.Loss);

    const txRejected = WagerTransaction.create({ ...base, kind: WagerTransactionKind.Bet });
    txRejected.reject(FailureCode.InsufficientBalance, Money.from({ amount: '10.00', currency: 'BRL' }), now);
    const e2 = WagerTransactionRejected.from(txRejected, { eventId: 'e2', correlationId: 'c1', occurredAt: now });
    expect(e2.eventType).toBe('WagerTransactionRejected');
    expect(e2.toJSON().data.failureCode).toBe(FailureCode.InsufficientBalance);

    const txPending = WagerTransaction.create({
      ...base,
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: 'bet-0',
    });
    txPending.markPendingReference(new Date('2026-12-02T10:00:02.000Z'));
    const e3 = WagerTransactionPendingReference.from(txPending, { eventId: 'e3', correlationId: 'c1', occurredAt: now });
    expect(e3.eventType).toBe('WagerTransactionPendingReference');
    expect(e3.toJSON().data.referenceExternalTransactionId).toBe('bet-0');
  });

  it('canonicalJson e computePayloadHash sao independentes da ordem das chaves e detectam divergencia', () => {
    const payloadA = {
      walletId: 'w-1',
      money: { currency: 'BRL', amount: '25.00' },
      kind: 'BET',
      optionalField: undefined,
    };
    const payloadB = {
      kind: 'BET',
      walletId: 'w-1',
      money: { amount: '25.00', currency: 'BRL' },
    };
    const payloadDifferent = {
      kind: 'BET',
      walletId: 'w-1',
      money: { amount: '50.00', currency: 'BRL' },
    };

    expect(canonicalJson(payloadA)).toBe(canonicalJson(payloadB));
    const hashA = computePayloadHash(payloadA);
    const hashB = computePayloadHash(payloadB);
    const hashDiff = computePayloadHash(payloadDifferent);

    expect(hashA).toHaveLength(64);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashDiff);
  });
});

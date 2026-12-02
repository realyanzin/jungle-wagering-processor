import { describe, expect, it } from 'bun:test';
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  WagerTransaction,
} from '../../src/domain/entities/wager-transaction';
import { LedgerDirection } from '../../src/domain/entities/wallet-ledger-entry';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../src/domain/enums/wagering-enums';
import { InvalidMoneyError, Money } from '../../src/domain/value-objects/money';

describe('WagerTransaction', () => {
  const baseProps = {
    id: '0192f298-345e-7e38-af88-e43f851a819d',
    providerId: 'provider-a',
    externalTransactionId: 'tx-ext-1',
    idempotencyKey: 'provider-a:tx-ext-1',
    payloadHash: 'a'.repeat(64),
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
  };

  it('nasce em PENDING e proibe OPENING externo', () => {
    const bet = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Bet,
    });

    expect(bet.status).toBe(WagerTransactionStatus.Pending);
    expect(bet.isTerminal()).toBe(false);
    expect(bet.affectsBalance()).toBe(true);
    expect(bet.requiresReference()).toBe(false);
    expect(bet.matchesPayload('a'.repeat(64))).toBe(true);
    expect(bet.matchesPayload('b'.repeat(64))).toBe(false);

    expect(() =>
      WagerTransaction.create({
        ...baseProps,
        kind: WagerTransactionKind.Opening,
      }),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('exige referencia em REFUND e ROLLBACK e aceita 0.00 apenas em LOSS', () => {
    expect(() =>
      WagerTransaction.create({
        ...baseProps,
        kind: WagerTransactionKind.Refund,
      }),
    ).toThrow(InvalidWagerTransactionError);

    expect(() =>
      WagerTransaction.create({
        ...baseProps,
        kind: WagerTransactionKind.Rollback,
      }),
    ).toThrow(InvalidWagerTransactionError);

    const lossZero = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Loss,
      money: Money.zero('BRL'),
    });
    expect(lossZero.affectsBalance()).toBe(false);

    expect(() =>
      WagerTransaction.create({
        ...baseProps,
        kind: WagerTransactionKind.Bet,
        money: Money.zero('BRL'),
      }),
    ).toThrow(InvalidMoneyError);
  });

  it('bloqueia qualquer transicao apos atingir estado terminal (PROCESSED, REJECTED, FAILED)', () => {
    const tx = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Bet,
    });

    tx.markProcessed(undefined, Money.from({ amount: '75.00', currency: 'BRL' }));
    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.isTerminal()).toBe(true);
    expect(tx.resultingBalance?.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });

    expect(() =>
      tx.reject(FailureCode.InsufficientBalance, Money.from({ amount: '75.00', currency: 'BRL' })),
    ).toThrow(InvalidTransactionStateError);

    expect(() => tx.fail(FailureCode.InvalidReference)).toThrow(InvalidTransactionStateError);
  });

  it('permite PENDING -> PENDING_REFERENCE -> retry -> PROCESSED', () => {
    const refund = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: 'bet-ext-1',
    });

    const t1 = new Date('2026-12-01T10:00:02.000Z');
    const t2 = new Date('2026-12-01T10:00:06.000Z');

    refund.markPendingReference(t1);
    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);

    refund.scheduleNextReferenceAttempt(t2);
    expect(refund.referenceAttempts).toBe(1);
    expect(refund.nextReferenceAttemptAt).toEqual(t2);

    refund.markProcessed('bet-internal-id', Money.from({ amount: '100.00', currency: 'BRL' }));
    expect(refund.status).toBe(WagerTransactionStatus.Processed);
    expect(refund.referenceTransactionId).toBe('bet-internal-id');
  });

  it('calcula ledgerDirectionFor corretamente (inclusive ROLLBACK invertendo BET, WIN e REFUND)', () => {
    const bet = WagerTransaction.create({ ...baseProps, kind: WagerTransactionKind.Bet });
    const win = WagerTransaction.create({ ...baseProps, kind: WagerTransactionKind.Win });
    const refund = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: 'tx-ext-1',
    });
    const rollback = WagerTransaction.create({
      ...baseProps,
      kind: WagerTransactionKind.Rollback,
      referenceExternalTransactionId: 'tx-ext-1',
    });

    expect(bet.ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(win.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.Credit);

    // ROLLBACK inverte a operacao referenciada:
    expect(rollback.ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
    expect(rollback.ledgerDirectionFor(refund)).toBe(LedgerDirection.Debit);
  });
});

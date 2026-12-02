import { describe, expect, it } from 'bun:test';
import { InsufficientBalanceError, Wallet } from '../../src/domain/entities/wallet';
import {
  InvalidLedgerEntryError,
  LedgerDirection,
  WalletLedgerEntry,
} from '../../src/domain/entities/wallet-ledger-entry';
import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
} from '../../src/domain/value-objects/money';

describe('Wallet & WalletLedgerEntry', () => {
  const walletId = '0192f291-27dd-7d3f-8071-5f8685deef37';
  const playerId = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';

  it('abre carteira com version = 1 e saldo inicial valido', () => {
    const wallet = Wallet.open({
      id: walletId,
      playerId,
      initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
    });

    expect(wallet.version).toBe(1);
    expect(wallet.balance.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
  });

  it('debita e credita atualizando saldo, incrementando version e devolvendo WalletLedgerEntry balanceada', () => {
    const wallet = Wallet.open({
      id: walletId,
      playerId,
      initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
    });

    const debitEntry = wallet.debit(Money.from({ amount: '25.00', currency: 'BRL' }), {
      entryId: 'entry-1',
      transactionId: 'tx-1',
    });

    expect(wallet.balance.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(wallet.version).toBe(2);
    expect(debitEntry.direction).toBe(LedgerDirection.Debit);
    expect(debitEntry.balanceBefore.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(debitEntry.balanceAfter.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(debitEntry.isBalanced()).toBe(true);

    const creditEntry = wallet.credit(Money.from({ amount: '50.00', currency: 'BRL' }), {
      entryId: 'entry-2',
      transactionId: 'tx-2',
    });

    expect(wallet.balance.toJSON()).toEqual({ amount: '125.00', currency: 'BRL' });
    expect(wallet.version).toBe(3);
    expect(creditEntry.direction).toBe(LedgerDirection.Credit);
    expect(creditEntry.balanceBefore.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(creditEntry.balanceAfter.toJSON()).toEqual({ amount: '125.00', currency: 'BRL' });
  });

  it('rejeita debito com saldo insuficiente sem alterar saldo nem version', () => {
    const wallet = Wallet.open({
      id: walletId,
      playerId,
      initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
    });

    wallet.debit(Money.from({ amount: '80.00', currency: 'BRL' }), {
      entryId: 'entry-1',
      transactionId: 'tx-1',
    });

    expect(() =>
      wallet.debit(Money.from({ amount: '80.00', currency: 'BRL' }), {
        entryId: 'entry-2',
        transactionId: 'tx-2',
      }),
    ).toThrow(InsufficientBalanceError);

    expect(wallet.balance.toJSON()).toEqual({ amount: '20.00', currency: 'BRL' });
    expect(wallet.version).toBe(2);
  });

  it('rejeita moeda divergente e valores zerados em debit/credit', () => {
    const wallet = Wallet.open({
      id: walletId,
      playerId,
      initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
    });

    expect(() =>
      wallet.debit(Money.from({ amount: '10.00', currency: 'USD' }), {
        entryId: 'entry-1',
        transactionId: 'tx-1',
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      wallet.credit(Money.zero('BRL'), {
        entryId: 'entry-2',
        transactionId: 'tx-2',
      }),
    ).toThrow(InvalidMoneyError);
  });

  it('WalletLedgerEntry rejeita lancamento com aritmetica quebrada', () => {
    expect(() =>
      WalletLedgerEntry.create({
        id: 'entry-bad',
        walletId,
        transactionId: 'tx-bad',
        direction: LedgerDirection.Debit,
        money: Money.from({ amount: '25.00', currency: 'BRL' }),
        balanceBefore: Money.from({ amount: '100.00', currency: 'BRL' }),
        balanceAfter: Money.from({ amount: '80.00', currency: 'BRL' }), // errado!
      }),
    ).toThrow(InvalidLedgerEntryError);
  });
});

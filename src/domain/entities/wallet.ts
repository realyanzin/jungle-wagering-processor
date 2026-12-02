import { CurrencyMismatchError, InvalidMoneyError, Money } from '../value-objects/money';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export class InsufficientBalanceError extends Error {}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  createdAt?: Date;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WalletMovementContext {
  entryId: string;
  transactionId: string;
  at?: Date;
}

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): Wallet {
    if (props.initialBalance.isNegative()) {
      throw new InvalidMoneyError('Initial wallet balance cannot be negative');
    }

    const now = props.createdAt ?? new Date();
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      now,
      now,
    );
  }

  /** Reconstrucao a partir da persistencia — nao revalida transicoes. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  debit(money: Money, ctx: WalletMovementContext): WalletLedgerEntry {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidMoneyError('Debit amount must be strictly positive');
    }
    if (this._balance.isLessThan(money)) {
      throw new InsufficientBalanceError(
        `Insufficient balance: available ${this._balance.toString()}, requested ${money.toString()}`,
      );
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.subtract(money);
    const at = ctx.at ?? new Date();

    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = at;

    return WalletLedgerEntry.create({
      id: ctx.entryId,
      walletId: this.id,
      transactionId: ctx.transactionId,
      direction: LedgerDirection.Debit,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: at,
    });
  }

  credit(money: Money, ctx: WalletMovementContext): WalletLedgerEntry {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidMoneyError('Credit amount must be strictly positive');
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.add(money);
    const at = ctx.at ?? new Date();

    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = at;

    return WalletLedgerEntry.create({
      id: ctx.entryId,
      walletId: this.id,
      transactionId: ctx.transactionId,
      direction: LedgerDirection.Credit,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: at,
    });
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(
        `Wallet currency is ${this.currency}, but received ${money.currency}`,
      );
    }
  }
}

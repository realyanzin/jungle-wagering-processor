import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../enums/wagering-enums';
import { InvalidMoneyError, Money } from '../value-objects/money';
import { LedgerDirection } from './wallet-ledger-entry';

export class InvalidTransactionStateError extends Error {}
export class InvalidWagerTransactionError extends Error {}

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt?: Date;
}

export interface CreateOpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  payloadHash: string;
  at?: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  resultingBalance?: Money;
  referenceAttempts: number;
  nextReferenceAttemptAt?: Date;
  processedAt?: Date;
}

const TERMINAL_STATUSES = new Set<WagerTransactionStatus>([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _resultingBalance?: Money,
    private _referenceAttempts = 0,
    private _nextReferenceAttemptAt?: Date,
    private _processedAt?: Date,
  ) {}

  /** Nasce em PENDING. Proibe OPENING externo, exige referencia em REFUND/ROLLBACK e valida valor. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError(
        'OPENING transaction is internal and cannot be submitted externally',
      );
    }

    const requiresRef =
      props.kind === WagerTransactionKind.Refund ||
      props.kind === WagerTransactionKind.Rollback;

    if (requiresRef && !props.referenceExternalTransactionId) {
      throw new InvalidWagerTransactionError(
        `${props.kind} requires referenceExternalTransactionId`,
      );
    }

    if (props.kind === WagerTransactionKind.Loss) {
      if (props.money.isNegative()) {
        throw new InvalidMoneyError('LOSS amount cannot be negative');
      }
    } else if (!props.money.isPositive()) {
      throw new InvalidMoneyError(`${props.kind} amount must be strictly positive`);
    }

    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt ?? new Date(),
      WagerTransactionStatus.Pending,
    );
  }

  /** Porta interna exclusiva para credito de abertura de carteira (ja nasce PROCESSED). */
  static createOpening(props: CreateOpeningTransactionProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvalidMoneyError('OPENING transaction requires strictly positive amount');
    }

    const now = props.at ?? new Date();
    const externalId = `opening:${props.walletId}`;

    return new WagerTransaction(
      props.id,
      'SYSTEM',
      externalId,
      `SYSTEM:${externalId}`,
      props.payloadHash,
      props.walletId,
      props.playerId,
      externalId,
      'SYSTEM',
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      now,
      WagerTransactionStatus.Processed,
      undefined,
      undefined,
      props.money,
      0,
      undefined,
      now,
    );
  }

  /** Reconstrucao vinda do PostgreSQL — nao revalida transicoes. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.resultingBalance,
      state.referenceAttempts,
      state.nextReferenceAttemptAt,
      state.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get resultingBalance(): Money | undefined {
    return this._resultingBalance;
  }

  get referenceAttempts(): number {
    return this._referenceAttempts;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  // ---- transicoes de estado (proibidas se o estado atual for terminal) ----

  markProcessed(
    referenceTransactionId: string | undefined,
    resultingBalance: Money,
    at: Date = new Date(),
  ): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._resultingBalance = resultingBalance;
    this._nextReferenceAttemptAt = undefined;
    this._processedAt = at;
  }

  markPendingReference(nextAttemptAt: Date): void {
    this.assertNotTerminal();
    if (!this.referenceExternalTransactionId) {
      throw new InvalidWagerTransactionError(
        'Cannot mark PENDING_REFERENCE without referenceExternalTransactionId',
      );
    }
    this._status = WagerTransactionStatus.PendingReference;
    this._nextReferenceAttemptAt = nextAttemptAt;
  }

  scheduleNextReferenceAttempt(nextAttemptAt: Date): void {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(
        `Cannot schedule reference retry from status ${this._status}`,
      );
    }
    this._referenceAttempts += 1;
    this._nextReferenceAttemptAt = nextAttemptAt;
  }

  reject(code: FailureCode, resultingBalance: Money, at: Date = new Date()): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._resultingBalance = resultingBalance;
    this._nextReferenceAttemptAt = undefined;
    this._processedAt = at;
  }

  fail(code: FailureCode, at: Date = new Date()): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._nextReferenceAttemptAt = undefined;
    this._processedAt = at;
  }

  // ---- consultas de dominio ----

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return (
      this.kind === WagerTransactionKind.Refund ||
      this.kind === WagerTransactionKind.Rollback
    );
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /** Define se esta operacao gera DEBIT ou CREDIT no extrato (ROLLBACK inverte a referencia). */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback: {
        if (!reference) {
          throw new InvalidWagerTransactionError(
            'ROLLBACK requires the referenced transaction to determine ledger direction',
          );
        }
        if (reference.kind === WagerTransactionKind.Bet) {
          return LedgerDirection.Credit;
        }
        if (
          reference.kind === WagerTransactionKind.Win ||
          reference.kind === WagerTransactionKind.Refund
        ) {
          return LedgerDirection.Debit;
        }
        throw new InvalidWagerTransactionError(
          `ROLLBACK cannot reference transaction of kind ${reference.kind}`,
        );
      }
      case WagerTransactionKind.Loss:
        throw new InvalidWagerTransactionError('LOSS does not produce a ledger entry');
    }
  }

  private assertNotTerminal(): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(
        `Transaction ${this.id} is already in terminal status ${this._status}`,
      );
    }
  }
}

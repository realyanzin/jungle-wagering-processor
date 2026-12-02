import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { Money, MoneyProps } from '../../domain/value-objects/money';
import {
  WagerTransactionOrmEntity,
  WalletLedgerEntryOrmEntity,
  WalletOrmEntity,
} from '../../infrastructure/database/entities';
import {
  InvalidPayloadError,
  TransactionNotFoundError,
  WalletNotFoundError,
} from '../errors/application-errors';

interface LedgerCursorPayload {
  createdAt: string;
  id: string;
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerPageView {
  walletId: string;
  entries: Array<{
    id: string;
    transactionId: string;
    direction: string;
    money: MoneyProps;
    balanceBefore: MoneyProps;
    balanceAfter: MoneyProps;
    createdAt: string;
  }>;
  nextCursor: string | null;
}

export interface WagerTransactionView {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  status: string;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  failureCode: string | null;
  resultingBalance: MoneyProps | null;
  createdAt: string;
  processedAt: string | null;
}

@Injectable()
export class WalletQueriesUseCase {
  constructor(private readonly em: EntityManager) {}

  async getWallet(walletId: string): Promise<WalletView> {
    const row = await this.em.fork().findOne(WalletOrmEntity, { id: walletId });
    if (!row) throw new WalletNotFoundError(walletId);

    return {
      id: row.id,
      playerId: row.playerId,
      balance: Money.from({ amount: row.balanceAmount, currency: row.currency }).toJSON(),
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getWalletLedger(
    walletId: string,
    cursor?: string,
    limit = 50,
  ): Promise<LedgerPageView> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new InvalidPayloadError('limit must be an integer between 1 and 200');
    }

    const fork = this.em.fork();
    const wallet = await fork.findOne(WalletOrmEntity, { id: walletId });
    if (!wallet) throw new WalletNotFoundError(walletId);

    const decoded = cursor ? this.decodeCursor(cursor) : undefined;

    const params: unknown[] = [walletId];
    let cursorClause = '';
    if (decoded) {
      cursorClause = 'AND (created_at, id) < (?, ?)';
      params.push(new Date(decoded.createdAt), decoded.id);
    }
    params.push(limit + 1);

    const rows = await fork.getConnection().execute<
      Array<{
        id: string;
        transaction_id: string;
        direction: string;
        amount: string;
        currency: string;
        balance_before: string;
        balance_after: string;
        created_at: Date;
      }>
    >(
      `SELECT id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at
       FROM wallet_ledger_entries
       WHERE wallet_id = ?
       ${cursorClause}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      params,
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];

    return {
      walletId,
      entries: pageRows.map((row) => ({
        id: row.id,
        transactionId: row.transaction_id,
        direction: row.direction,
        money: Money.from({ amount: row.amount, currency: row.currency }).toJSON(),
        balanceBefore: Money.from({ amount: row.balance_before, currency: row.currency }).toJSON(),
        balanceAfter: Money.from({ amount: row.balance_after, currency: row.currency }).toJSON(),
        createdAt: new Date(row.created_at).toISOString(),
      })),
      nextCursor:
        hasMore && lastRow
          ? this.encodeCursor({
              createdAt: new Date(lastRow.created_at).toISOString(),
              id: lastRow.id,
            })
          : null,
    };
  }

  async getTransactionById(transactionId: string): Promise<WagerTransactionView> {
    const row = await this.em.fork().findOne(WagerTransactionOrmEntity, { id: transactionId });
    if (!row) throw new TransactionNotFoundError(transactionId);
    return this.mapTransaction(row);
  }

  async getTransactionByProviderExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransactionView> {
    const row = await this.em.fork().findOne(WagerTransactionOrmEntity, {
      providerId,
      externalTransactionId,
    });
    if (!row) {
      throw new TransactionNotFoundError(`${providerId}:${externalTransactionId}`);
    }
    return this.mapTransaction(row);
  }

  private mapTransaction(row: WagerTransactionOrmEntity): WagerTransactionView {
    return {
      id: row.id,
      providerId: row.providerId,
      externalTransactionId: row.externalTransactionId,
      idempotencyKey: row.idempotencyKey,
      walletId: row.walletId,
      playerId: row.playerId,
      roundId: row.roundId,
      gameId: row.gameId,
      kind: row.kind,
      money: Money.from({ amount: row.amount, currency: row.currency }).toJSON(),
      status: row.status,
      referenceExternalTransactionId: row.referenceExternalTransactionId ?? null,
      referenceTransactionId: row.referenceTransactionId ?? null,
      failureCode: row.failureCode ?? null,
      resultingBalance:
        row.resultingBalanceAmount && row.resultingBalanceCurrency
          ? Money.from({
              amount: row.resultingBalanceAmount,
              currency: row.resultingBalanceCurrency,
            }).toJSON()
          : null,
      createdAt: row.createdAt.toISOString(),
      processedAt: row.processedAt ? row.processedAt.toISOString() : null,
    };
  }

  private encodeCursor(payload: LedgerCursorPayload): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }

  private decodeCursor(cursor: string): LedgerCursorPayload {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<LedgerCursorPayload>;
      if (!parsed.createdAt || !parsed.id) {
        throw new Error('missing fields');
      }
      return { createdAt: parsed.createdAt, id: parsed.id };
    } catch {
      throw new InvalidPayloadError('Invalid ledger cursor');
    }
  }
}

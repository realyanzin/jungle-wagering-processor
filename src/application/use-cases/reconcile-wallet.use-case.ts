import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { LedgerDirection } from '../../domain/entities/wallet-ledger-entry';
import { Money, MoneyProps } from '../../domain/value-objects/money';
import {
  WalletLedgerEntryOrmEntity,
  WalletOrmEntity,
} from '../../infrastructure/database/entities';
import { WalletNotFoundError } from '../errors/application-errors';

export interface ReconcileWalletResult {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

/**
 * TAREFA GUIADA DO DESENVOLVEDOR (Fase 4):
 * Implemente o metodo execute(walletId) verificando a Invariante Global:
 *   wallet.balance == saldo reconstruido pelo ledger (wallet_ledger_entries)
 *
 * Regras (Secao 9 do SPEC.md):
 * - NUNCA corrija divergencias silenciosamente! Apenas reporte consistent: false + difference.
 * - Use Money (Decimal) — NUNCA number!
 */
@Injectable()
export class ReconcileWalletUseCase {
  constructor(private readonly em: EntityManager) { }

  async execute(walletId: string): Promise<ReconcileWalletResult> {
    const fork = this.em.fork();

    // PASSO 1: Buscar a carteira em wallets (carteira do jogador).
    // Se nao existir, dispare: throw new WalletNotFoundError(walletId);
    const walletRow = await fork.findOne(WalletOrmEntity, { id: walletId });
    if (!walletRow) {
      throw new WalletNotFoundError(walletId);
    }

    // PASSO 2: Buscar todas as linhas do extrato em wallet_ledger_entries (extrato bancario imutavel)
    // desta walletId (ja deixei a query pronta para voce focar na logica financeira!):
    const entries = await fork.find(WalletLedgerEntryOrmEntity, { walletId });

    const storedBalance = Money.from({
      amount: walletRow.balanceAmount,
      currency: walletRow.currency
    });

    let calculatedBalance = Money.zero(walletRow.currency);

    for (const entry of entries) {
      const entryMoney = Money.from({ amount: entry.amount, currency: entry.currency });

      if (entry.direction === LedgerDirection.Credit) {
        calculatedBalance = calculatedBalance.add(entryMoney);
      } else {
        calculatedBalance = calculatedBalance.subtract(entryMoney);
      }
    }

    const difference = storedBalance.subtract(calculatedBalance);
    const consistent = difference.isZero();

    if (!consistent) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'WALLET_RECONCILIATION_DIVERGENCE',
          walletId,
          difference: difference.toJSON(),
          timestamp: new Date().toISOString(),
        }),
      );
    }

    return {
      walletId: walletRow.id,
      storedBalance: storedBalance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: entries.length,
    };
  }
}

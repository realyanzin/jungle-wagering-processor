import { Injectable } from '@nestjs/common';

export interface MetricsSnapshot {
  transactionsByStatus: Record<string, number>;
  duplicatesDetected: number;
  retries: number;
  dlqMessages: number;
  lockConflicts: number;
  reconciliationDivergences: number;
  outboxPublished: number;
  outboxLagPending: number;
  processingLatencyMs: {
    count: number;
    avg: number;
    max: number;
  };
}

/**
 * Coletor de metricas obrigatorias da Secao 12 do SPEC.md.
 * Exposto em GET /metrics (JSON estruturado).
 */
@Injectable()
export class MetricsService {
  private readonly txByStatus = new Map<string, number>();
  private duplicates = 0;
  private retries = 0;
  private dlq = 0;
  private lockConflicts = 0;
  private reconciliationDivergences = 0;
  private outboxPublished = 0;
  private outboxLagPending = 0;
  private latencyCount = 0;
  private latencySumMs = 0;
  private latencyMaxMs = 0;

  incTransactionStatus(status: string): void {
    this.txByStatus.set(status, (this.txByStatus.get(status) ?? 0) + 1);
  }

  incDuplicate(): void {
    this.duplicates += 1;
  }

  incRetry(): void {
    this.retries += 1;
  }

  incDlq(): void {
    this.dlq += 1;
  }

  incLockConflict(): void {
    this.lockConflicts += 1;
  }

  incReconciliationDivergence(): void {
    this.reconciliationDivergences += 1;
  }

  incOutboxPublished(count = 1): void {
    this.outboxPublished += count;
  }

  setOutboxLagPending(pending: number): void {
    this.outboxLagPending = pending;
  }

  observeProcessingLatency(durationMs: number): void {
    this.latencyCount += 1;
    this.latencySumMs += durationMs;
    if (durationMs > this.latencyMaxMs) {
      this.latencyMaxMs = durationMs;
    }
  }

  snapshot(): MetricsSnapshot {
    return {
      transactionsByStatus: Object.fromEntries(this.txByStatus.entries()),
      duplicatesDetected: this.duplicates,
      retries: this.retries,
      dlqMessages: this.dlq,
      lockConflicts: this.lockConflicts,
      reconciliationDivergences: this.reconciliationDivergences,
      outboxPublished: this.outboxPublished,
      outboxLagPending: this.outboxLagPending,
      processingLatencyMs: {
        count: this.latencyCount,
        avg: this.latencyCount > 0 ? Number((this.latencySumMs / this.latencyCount).toFixed(2)) : 0,
        max: Number(this.latencyMaxMs.toFixed(2)),
      },
    };
  }
}

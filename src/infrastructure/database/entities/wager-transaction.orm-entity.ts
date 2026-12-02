import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

@Entity({ tableName: 'wager_transactions' })
export class WagerTransactionOrmEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ fieldName: 'provider_id', type: 'varchar', length: 64 })
  providerId!: string;

  @Property({ fieldName: 'external_transaction_id', type: 'varchar', length: 128 })
  externalTransactionId!: string;

  @Property({ fieldName: 'idempotency_key', type: 'varchar', length: 255 })
  idempotencyKey!: string;

  @Property({ fieldName: 'payload_hash', type: 'char', length: 64 })
  payloadHash!: string;

  @Property({ fieldName: 'wallet_id', type: 'uuid' })
  walletId!: string;

  @Property({ fieldName: 'player_id', type: 'uuid' })
  playerId!: string;

  @Property({ fieldName: 'round_id', type: 'varchar', length: 128 })
  roundId!: string;

  @Property({ fieldName: 'game_id', type: 'varchar', length: 128 })
  gameId!: string;

  @Property({ type: 'varchar', length: 16 })
  kind!: string;

  @Property({ type: 'numeric', precision: 19, scale: 2 })
  amount!: string;

  @Property({ type: 'varchar', length: 3 })
  currency!: string;

  @Property({ type: 'varchar', length: 24 })
  status!: string;

  @Property({
    fieldName: 'reference_external_transaction_id',
    type: 'varchar',
    length: 128,
    nullable: true,
  })
  referenceExternalTransactionId?: string | null;

  @Property({ fieldName: 'reference_transaction_id', type: 'uuid', nullable: true })
  referenceTransactionId?: string | null;

  @Property({ fieldName: 'failure_code', type: 'varchar', length: 64, nullable: true })
  failureCode?: string | null;

  @Property({
    fieldName: 'resulting_balance_amount',
    type: 'numeric',
    precision: 19,
    scale: 2,
    nullable: true,
  })
  resultingBalanceAmount?: string | null;

  @Property({
    fieldName: 'resulting_balance_currency',
    type: 'varchar',
    length: 3,
    nullable: true,
  })
  resultingBalanceCurrency?: string | null;

  @Property({ fieldName: 'reference_attempts', type: 'integer', default: 0 })
  referenceAttempts = 0;

  @Property({ fieldName: 'next_reference_attempt_at', type: 'timestamptz', nullable: true })
  nextReferenceAttemptAt?: Date | null;

  @Property({ fieldName: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Property({ fieldName: 'processed_at', type: 'timestamptz', nullable: true })
  processedAt?: Date | null;
}

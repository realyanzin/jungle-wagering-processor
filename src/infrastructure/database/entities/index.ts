import { WalletOrmEntity } from './wallet.orm-entity';
import { WagerTransactionOrmEntity } from './wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from './wallet-ledger-entry.orm-entity';
import { InboxMessageOrmEntity } from './inbox-message.orm-entity';
import { OutboxMessageOrmEntity } from './outbox-message.orm-entity';

export {
  WalletOrmEntity,
  WagerTransactionOrmEntity,
  WalletLedgerEntryOrmEntity,
  InboxMessageOrmEntity,
  OutboxMessageOrmEntity,
};

export const ORM_ENTITIES = [
  WalletOrmEntity,
  WagerTransactionOrmEntity,
  WalletLedgerEntryOrmEntity,
  InboxMessageOrmEntity,
  OutboxMessageOrmEntity,
];

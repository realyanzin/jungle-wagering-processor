import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Module } from '@nestjs/common';
import mikroOrmConfig from '../mikro-orm.config';
import { CreateWalletUseCase } from './application/use-cases/create-wallet.use-case';
import { ProcessWagerTransactionUseCase } from './application/use-cases/process-wager-transaction.use-case';
import { ReconcileWalletUseCase } from './application/use-cases/reconcile-wallet.use-case';
import { WalletQueriesUseCase } from './application/use-cases/wallet-queries.use-case';
import {
  NoopProviderIdentityAdapter,
  PROVIDER_IDENTITY_PORT,
  ProviderAuthGuard,
} from './infrastructure/auth/provider-auth.guard';
import { JsonLogger } from './infrastructure/observability/json-logger';
import { MetricsService } from './infrastructure/observability/metrics.service';
import { OutboxPublisherWorker } from './infrastructure/workers/outbox-publisher.worker';
import { PendingReferenceWorker } from './infrastructure/workers/pending-reference.worker';
import { SqsWagerConsumerWorker } from './infrastructure/workers/sqs-wager-consumer.worker';
import { HealthController } from './interface/http/health.controller';
import { WageringController } from './interface/http/wagering.controller';
import { WalletsController } from './interface/http/wallets.controller';

@Module({
  imports: [MikroOrmModule.forRoot(mikroOrmConfig)],
  controllers: [WalletsController, WageringController, HealthController],
  providers: [
    JsonLogger,
    MetricsService,
    CreateWalletUseCase,
    ProcessWagerTransactionUseCase,
    ReconcileWalletUseCase,
    WalletQueriesUseCase,
    OutboxPublisherWorker,
    PendingReferenceWorker,
    SqsWagerConsumerWorker,
    ProviderAuthGuard,
    {
      provide: PROVIDER_IDENTITY_PORT,
      useClass: NoopProviderIdentityAdapter,
    },
  ],
  exports: [
    JsonLogger,
    MetricsService,
    CreateWalletUseCase,
    ProcessWagerTransactionUseCase,
    ReconcileWalletUseCase,
    WalletQueriesUseCase,
    OutboxPublisherWorker,
    PendingReferenceWorker,
    SqsWagerConsumerWorker,
  ],
})
export class AppModule {}

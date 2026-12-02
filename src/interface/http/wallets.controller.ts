import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CreateWalletUseCase } from '../../application/use-cases/create-wallet.use-case';
import { ReconcileWalletUseCase } from '../../application/use-cases/reconcile-wallet.use-case';
import { WalletQueriesUseCase } from '../../application/use-cases/wallet-queries.use-case';
import { MoneyProps } from '../../domain/value-objects/money';
import { ProviderAuthGuard } from '../../infrastructure/auth/provider-auth.guard';

interface CreateWalletBody {
  playerId: string;
  initialBalance: MoneyProps;
}

@Controller('wallets')
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(
    private readonly createWalletUseCase: CreateWalletUseCase,
    private readonly queries: WalletQueriesUseCase,
    private readonly reconcileWalletUseCase: ReconcileWalletUseCase,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createWallet(
    @Body() body: CreateWalletBody,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.createWalletUseCase.execute({
      playerId: body?.playerId,
      initialBalance: body?.initialBalance,
      correlationId,
    });
  }

  @Get(':walletId')
  async getWallet(@Param('walletId') walletId: string) {
    return this.queries.getWallet(walletId);
  }

  @Get(':walletId/ledger')
  async getWalletLedger(
    @Param('walletId') walletId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw !== undefined ? Number(limitRaw) : 50;
    return this.queries.getWalletLedger(walletId, cursor, limit);
  }

  @Post(':walletId/reconciliation')
  @HttpCode(HttpStatus.OK)
  async reconcileWallet(@Param('walletId') walletId: string) {
    return this.reconcileWalletUseCase.execute(walletId);
  }
}

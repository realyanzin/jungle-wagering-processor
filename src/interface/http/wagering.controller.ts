import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { InvalidPayloadError } from '../../application/errors/application-errors';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.use-case';
import { WalletQueriesUseCase } from '../../application/use-cases/wallet-queries.use-case';
import {
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/enums/wagering-enums';
import { MoneyProps } from '../../domain/value-objects/money';
import { ProviderAuthGuard } from '../../infrastructure/auth/provider-auth.guard';

interface SubmitWagerBody {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(
    private readonly processUseCase: ProcessWagerTransactionUseCase,
    private readonly queries: WalletQueriesUseCase,
  ) {}

  @Post('wagering/transactions')
  async submitTransaction(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() body: SubmitWagerBody,
    @Res() res: Response,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new InvalidPayloadError('Header Idempotency-Key is required');
    }

    const result = await this.processUseCase.execute({
      providerId: body?.providerId,
      externalTransactionId: body?.externalTransactionId,
      idempotencyKey: idempotencyKey.trim(),
      playerId: body?.playerId,
      walletId: body?.walletId,
      roundId: body?.roundId,
      gameId: body?.gameId,
      kind: body?.kind,
      money: body?.money,
      referenceExternalTransactionId: body?.referenceExternalTransactionId,
      correlationId,
    });

    const statusCode =
      result.status === WagerTransactionStatus.PendingReference
        ? HttpStatus.ACCEPTED
        : result.status === WagerTransactionStatus.Rejected
          ? HttpStatus.UNPROCESSABLE_ENTITY
          : HttpStatus.OK;

    return res.status(statusCode).json(result);
  }

  @Get('wagering/transactions/:transactionId')
  async getTransaction(@Param('transactionId') transactionId: string) {
    return this.queries.getTransactionById(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async getByProviderExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ) {
    return this.queries.getTransactionByProviderExternalId(
      providerId,
      externalTransactionId,
    );
  }
}

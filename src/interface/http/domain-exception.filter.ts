import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApplicationError } from '../../application/errors/application-errors';
import {
  CurrencyMismatchError,
  InvalidMoneyError,
} from '../../domain/value-objects/money';

@Catch()
export class DomainHttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();

    if (exception instanceof ApplicationError) {
      response.status(exception.httpStatus).json({
        error: exception.code,
        message: exception.message,
      });
      return;
    }

    if (exception instanceof InvalidMoneyError) {
      response.status(HttpStatus.BAD_REQUEST).json({
        error: 'INVALID_PAYLOAD',
        message: exception.message,
      });
      return;
    }

    if (exception instanceof CurrencyMismatchError) {
      response.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        error: 'CURRENCY_MISMATCH',
        message: exception.message,
      });
      return;
    }

    if (exception instanceof HttpException) {
      response.status(exception.getStatus()).json(exception.getResponse());
      return;
    }

    if (isTransientDbError(exception)) {
      response.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        error: 'TRANSIENT_INFRA_ERROR',
        message: 'Temporary database unavailability, please retry',
      });
      return;
    }

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Unexpected internal error',
    });
  }
}

function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String(
    (err as Record<string, unknown>)['code'] ??
      ((err as Record<string, unknown>)['cause'] as Record<string, unknown> | undefined)?.['code'] ??
      '',
  );
  return ['ECONNREFUSED', 'ETIMEDOUT', '57P01', '53300', '40001', '40P01'].includes(code);
}

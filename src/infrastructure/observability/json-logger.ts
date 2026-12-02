import { Injectable } from '@nestjs/common';

export interface StructuredLogContext {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  [key: string]: unknown;
}

/**
 * Logger JSON estruturado (Secao 12 do SPEC.md).
 * NUNCA loga dados sensiveis ou payloads financeiros completos.
 */
@Injectable()
export class JsonLogger {
  info(event: string, context: StructuredLogContext = {}): void {
    this.emit('info', event, context);
  }

  warn(event: string, context: StructuredLogContext = {}): void {
    this.emit('warn', event, context);
  }

  error(event: string, context: StructuredLogContext = {}): void {
    this.emit('error', event, context);
  }

  private emit(
    level: 'info' | 'warn' | 'error',
    event: string,
    context: StructuredLogContext,
  ): void {
    if (process.env.LOG_SILENT === 'true') {
      return;
    }
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      ...context,
    });
    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}

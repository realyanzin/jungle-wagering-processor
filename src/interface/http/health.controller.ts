import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/postgresql';
import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  createSqsClient,
  getSqsQueueUrl,
} from '../../infrastructure/messaging/sqs-client.factory';
import { MetricsService } from '../../infrastructure/observability/metrics.service';

/**
 * Health checks e metricas sem autenticacao (Secao 2, 9 e 12 do SPEC.md).
 */
@Controller()
export class HealthController {
  private readonly sqsClient: SQSClient;
  private readonly queueUrl: string;

  constructor(
    private readonly em: EntityManager,
    private readonly metrics: MetricsService,
  ) {
    this.sqsClient = createSqsClient();
    this.queueUrl = getSqsQueueUrl();
  }

  @Get('health/live')
  live() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  @Get('health/ready')
  async ready(@Res() res: Response) {
    let postgres = 'ok';
    let sqs = 'ok';

    try {
      await this.em.getConnection().execute('SELECT 1');
    } catch {
      postgres = 'error';
    }

    try {
      await this.sqsClient.send(
        new GetQueueAttributesCommand({
          QueueUrl: this.queueUrl,
          AttributeNames: ['QueueArn'],
        }),
      );
    } catch {
      sqs = 'error';
    }

    const healthy = postgres === 'ok' && sqs === 'ok';
    return res
      .status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({
        status: healthy ? 'ready' : 'unavailable',
        dependencies: { postgres, sqs },
        timestamp: new Date().toISOString(),
      });
  }

  @Get('metrics')
  async getMetrics() {
    try {
      const lagRows = await this.em
        .fork()
        .getConnection()
        .execute<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM outbox_messages WHERE published_at IS NULL`,
        );
      this.metrics.setOutboxLagPending(Number(lagRows[0]?.count ?? '0'));
    } catch {
      // Mantem ultimo valor conhecido em caso de indisponibilidade pontual
    }
    return this.metrics.snapshot();
  }
}

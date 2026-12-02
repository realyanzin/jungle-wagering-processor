import { SQSClient } from '@aws-sdk/client-sqs';

export function createSqsClient(): SQSClient {
  return new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });
}

export function getSqsQueueUrl(): string {
  return (
    process.env.SQS_QUEUE_URL ??
    'http://localhost:4566/000000000000/wager-transactions.fifo'
  );
}

export function getSqsDlqUrl(): string {
  return (
    process.env.SQS_DLQ_URL ??
    'http://localhost:4566/000000000000/wager-transactions-dlq.fifo'
  );
}

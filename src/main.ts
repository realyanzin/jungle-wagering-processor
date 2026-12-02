import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DomainHttpExceptionFilter } from './interface/http/domain-exception.filter';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.useGlobalFilters(new DomainHttpExceptionFilter());
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? '3000');
  await app.listen(port);
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'SERVER_STARTED',
      port,
      timestamp: new Date().toISOString(),
    }),
  );
}

bootstrap();

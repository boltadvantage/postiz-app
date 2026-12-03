import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('orchestrator', true);
import 'source-map-support/register';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);

import { NestFactory } from '@nestjs/core';
import { AppModule } from '@gitroom/orchestrator/app.module';
import * as dns from 'node:dns';
import { Connection } from '@temporalio/client';
dns.setDefaultResultOrder('ipv4first');

// Bolt Advantage: after a power-off the NAS starts every container at once and
// Temporal takes minutes to come up. Starting the worker before it is ready
// crashes it until pm2 gives up, and then nothing publishes. Wait for it here.
async function waitForTemporal() {
  const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
  for (let attempt = 1; ; attempt++) {
    let connection: Connection | undefined;
    try {
      connection = await Connection.connect({
        address,
        connectTimeout: 10_000,
        ...(process.env.TEMPORAL_TLS === 'true' ? { tls: true } : {}),
        ...(process.env.TEMPORAL_API_KEY ? { apiKey: process.env.TEMPORAL_API_KEY } : {}),
      });
      await Promise.race([
        connection.workflowService.describeNamespace({ namespace }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10_000)),
      ]);
      if (attempt > 1) console.log(`Temporal is ready after ${attempt} tries`);
      return;
    } catch (err: any) {
      if (attempt === 1 || attempt % 6 === 0) {
        console.log(`Waiting for Temporal at ${address} (${err?.message || err})`);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    } finally {
      await connection?.close().catch(() => undefined);
    }
  }
}

async function bootstrap() {
  await waitForTemporal();
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const port = process.env.ORCHESTRATOR_PORT || 3002;
  await app.listen(port);
  console.log(`Orchestrator health check listening on port ${port}`);
}


bootstrap();

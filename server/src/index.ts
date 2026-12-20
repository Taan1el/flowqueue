import { createApp } from './app.js';
import { loadConfig } from './lib/config.js';
import { createLogger } from './lib/logger.js';
import { createShutdownHandler } from './lib/shutdown.js';

// Settings are read and checked once. A bad value stops the start with a plain message.
let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: (err as Error).message })}\n`);
  process.exit(1);
}

const logger = createLogger({ level: config.logLevel });

const { app, db, workerService, webhookService, lifecycle } = createApp(config.dbPath, true, {
  leaseSeconds: config.leaseSeconds,
  worker: { batchSize: config.batchSize },
  logger,
  trustProxy: config.trustProxy,
  corsOrigins: config.corsOrigins,
  rateLimits: config.rateLimits,
  webhookAllowedHosts: config.webhookAllowedHosts,
});

workerService.start(config.pollIntervalMs);
logger.info({ workerId: workerService.workerId }, 'worker started');

const server = app.listen(config.port, () => {
  logger.info(
    {
      port: config.port,
      dbPath: config.dbPath,
      trustProxy: config.trustProxy,
      corsOrigins: config.corsOrigins.length,
      webhookAllowRules: config.webhookAllowedHosts.length,
    },
    'server listening'
  );
});

const shutdown = createShutdownHandler({
  server,
  lifecycle,
  worker: workerService,
  webhooks: webhookService,
  db,
  logger,
  exit: (code) => process.exit(code),
  timeoutMs: config.shutdownTimeoutMs,
});

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

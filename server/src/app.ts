import express, { Express } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDatabase } from './db/database.js';
import { initializeSchema } from './db/schema.js';
import { seedDatabase } from './db/seed.js';

import { QueueRepository } from './repositories/queue.repository.js';
import { JobRepository } from './repositories/job.repository.js';
import { WebhookRepository } from './repositories/webhook.repository.js';

import { QueueService } from './services/queue.service.js';
import { WebhookService } from './services/webhook.service.js';
import { WorkerService } from './services/worker.service.js';
import { MetricsService } from './services/metrics.service.js';

import { QueueController } from './controllers/queue.controller.js';
import { JobController } from './controllers/job.controller.js';
import { WebhookController } from './controllers/webhook.controller.js';
import { MetricsController } from './controllers/metrics.controller.js';

import { createHealthRoutes } from './routes/health.routes.js';
import { createQueueRoutes } from './routes/queue.routes.js';
import { createJobRoutes } from './routes/job.routes.js';
import { createWebhookRoutes } from './routes/webhook.routes.js';
import { createMetricsRoutes } from './routes/metrics.routes.js';
import { errorHandler } from './middleware/error.middleware.js';
import { createRequestLogger } from './middleware/requestLogger.js';
import { noStore, securityHeaders } from './middleware/security.js';
import { parseJson, requireJsonBody } from './middleware/body.js';
import { createRouteLimiters } from './middleware/rateLimit.js';
import { createProbeRoutes } from './routes/health.routes.js';
import { findPackageDir } from './lib/repoPaths.js';
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from './lib/config.js';
import { HttpError } from './lib/errors.js';
import { Lifecycle } from './lib/lifecycle.js';
import { rootLogger, type Logger } from './lib/logger.js';
import type { HostRule } from './lib/ssrf.js';
import type { WorkerOptions } from './services/worker.service.js';
import type { WebhookServiceOptions } from './services/webhook.service.js';

export interface AppOptions {
  /** Seconds a worker may hold a job before another worker can recover it. */
  leaseSeconds?: number;
  worker?: WorkerOptions;
  webhooks?: WebhookServiceOptions;
  /** Folder with the built client. Defaults to client/dist when it exists. */
  clientDistDir?: string | null;
  logger?: Logger;
  /** Reverse proxies in front of the server. Unset means the server is reached directly. */
  trustProxy?: number | null;
  /** Browser origins allowed to call the API from another site. Empty (the default) turns CORS off. */
  corsOrigins?: string[];
  rateLimits?: Partial<RateLimitConfig>;
  /** Private webhook targets the operator allows on purpose. */
  webhookAllowedHosts?: HostRule[];
}

export interface AppContext {
  app: Express;
  db: DatabaseSync;
  queueRepo: QueueRepository;
  jobRepo: JobRepository;
  webhookRepo: WebhookRepository;
  queueService: QueueService;
  webhookService: WebhookService;
  workerService: WorkerService;
  metricsService: MetricsService;
  lifecycle: Lifecycle;
  logger: Logger;
}

// The repo root is found by package name rather than a fixed number of ".."
// segments, because the compiled server lives one level deeper
// (server/dist/server/src) than the TypeScript source (server/src).
const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp(dbPath?: string, shouldSeed = true, options: AppOptions = {}): AppContext {
  const app = express();
  const logger = options.logger ?? rootLogger;
  const lifecycle = new Lifecycle();

  app.disable('x-powered-by');
  // A hop count, never "true": trusting every X-Forwarded-For entry would let a client pick its own address.
  if (options.trustProxy) app.set('trust proxy', options.trustProxy);

  app.use(createRequestLogger(logger));
  app.use(securityHeaders);
  app.use((_req, res, next) => {
    // While shutting down, finished requests close their connection instead of keeping it alive.
    if (lifecycle.isShuttingDown) res.setHeader('Connection', 'close');
    next();
  });

  // Database initialization
  const db = createDatabase(dbPath);
  initializeSchema(db);
  if (shouldSeed) {
    seedDatabase(db);
  }

  // Repositories
  const queueRepo = new QueueRepository(db);
  const jobRepo = new JobRepository(db, { leaseMs: options.leaseSeconds ? options.leaseSeconds * 1000 : undefined });
  const webhookRepo = new WebhookRepository(db);

  // Services
  const webhookService = new WebhookService(webhookRepo, { logger, allowedHosts: options.webhookAllowedHosts, ...options.webhooks });
  const queueService = new QueueService(queueRepo, jobRepo);
  const workerService = new WorkerService(jobRepo, queueRepo, webhookService, { logger, ...options.worker });
  const metricsService = new MetricsService(db);

  // Controllers
  const queueController = new QueueController(queueService);
  const jobController = new JobController(queueService);
  const webhookController = new WebhookController(webhookRepo, webhookService);
  const metricsController = new MetricsController(metricsService);

  const limits = createRouteLimiters({ ...DEFAULT_RATE_LIMITS, ...options.rateLimits });

  // Probes sit outside the API: no CORS, no body parsing, no rate limit.
  app.use(createProbeRoutes(db, lifecycle));

  // CORS is off unless origins are listed. Only an exact match is answered, never a reflected or null origin.
  const corsOrigins = options.corsOrigins ?? [];
  if (corsOrigins.length > 0) {
    app.use(
      '/api',
      cors({
        origin: (origin, callback) => callback(null, origin !== undefined && corsOrigins.includes(origin)),
        methods: ['GET', 'POST', 'PATCH'],
        allowedHeaders: ['Content-Type', 'Idempotency-Key', 'If-Match', 'X-Request-Id'],
        exposedHeaders: ['ETag', 'Retry-After', 'X-Request-Id'],
        maxAge: 600,
      })
    );
  }

  app.use('/api', noStore);
  app.use('/api', requireJsonBody, parseJson);

  // Mount API routes
  app.use('/api', createHealthRoutes());
  app.use('/api', createQueueRoutes(queueController, limits));
  app.use('/api', createJobRoutes(jobController, limits));
  app.use('/api', createWebhookRoutes(webhookController, limits));
  app.use('/api', createMetricsRoutes(metricsController));

  app.use('/api', (_req, _res, next) => {
    next(new HttpError(404, 'Not found'));
  });

  // Serve the built dashboard when it is present (production image, `npm start`).
  const clientDist =
    options.clientDistDir === undefined
      ? path.join(findPackageDir(here, 'flowqueue'), 'client', 'dist')
      : options.clientDistDir;
  if (clientDist && fs.existsSync(path.join(clientDist, 'index.html'))) {
    app.use(express.static(clientDist));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((_req, _res, next) => {
    next(new HttpError(404, 'Not found'));
  });

  // Error handling middleware
  app.use(errorHandler);

  return {
    app,
    db,
    queueRepo,
    jobRepo,
    webhookRepo,
    queueService,
    webhookService,
    workerService,
    metricsService,
    lifecycle,
    logger,
  };
}

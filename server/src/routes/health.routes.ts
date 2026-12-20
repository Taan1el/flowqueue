import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from '../lib/errors.js';
import type { Lifecycle } from '../lib/lifecycle.js';

/** The original health route. It stays under /api for existing monitors. */
export function createHealthRoutes(): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      service: 'flowqueue-api',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}

/**
 * Probes for the container and orchestrator, at the root so they sit outside the API.
 * /livez says the process runs and touches nothing else. /readyz says it can take work:
 * the database answers and the server is not shutting down.
 */
export function createProbeRoutes(db: DatabaseSync, lifecycle: Lifecycle): Router {
  const router = Router();

  router.get('/livez', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'alive' });
  });

  router.get('/readyz', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (lifecycle.isShuttingDown) return next(new HttpError(503, 'Shutting down'));
    try {
      db.prepare('SELECT 1 AS ok;').get();
    } catch {
      return next(new HttpError(503, 'The database is not available'));
    }
    res.json({ status: 'ready' });
  });

  return router;
}

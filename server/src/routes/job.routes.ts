import { Router } from 'express';
import { JobController } from '../controllers/job.controller.js';
import type { RouteLimiters } from '../middleware/rateLimit.js';

export function createJobRoutes(controller: JobController, limits: RouteLimiters): Router {
  const router = Router();

  router.post('/jobs', limits.enqueue, controller.enqueue);
  router.get('/jobs', limits.search, controller.list);
  router.get('/jobs/:id', controller.getById);
  router.post('/jobs/:id/retry', limits.replay, controller.retry);

  return router;
}

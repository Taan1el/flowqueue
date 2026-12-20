import { Router } from 'express';
import { QueueController } from '../controllers/queue.controller.js';
import type { RouteLimiters } from '../middleware/rateLimit.js';

export function createQueueRoutes(controller: QueueController, limits: RouteLimiters): Router {
  const router = Router();

  router.get('/queues', controller.list);
  router.get('/queues/:id', controller.get);
  router.get('/queues/:id/profile', limits.query, controller.profile);
  router.patch('/queues/:id', controller.update);

  return router;
}

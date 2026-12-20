import { Router } from 'express';
import { WebhookController } from '../controllers/webhook.controller.js';
import type { RouteLimiters } from '../middleware/rateLimit.js';

export function createWebhookRoutes(controller: WebhookController, limits: RouteLimiters): Router {
  const router = Router();

  router.get('/webhooks/subscriptions', controller.listSubscriptions);
  router.post('/webhooks/subscriptions', limits.webhook, controller.createSubscription);
  router.get('/webhooks/deliveries', controller.listDeliveries);
  router.post('/webhooks/test', limits.webhook, controller.testTrigger);
  router.post('/webhooks/test-receiver', controller.testReceiver);

  return router;
}

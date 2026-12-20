import { Request, Response, NextFunction } from 'express';
import { WebhookRepository } from '../repositories/webhook.repository.js';
import { WebhookService } from '../services/webhook.service.js';
import { WebhookSubscription } from '../../../shared/types.js';
import { HttpError } from '../lib/errors.js';
import { expectQuery, maskSecret, parseSubscriptionBody, parseTestTriggerBody } from '../lib/validation.js';

// The signing secret is write-only: the API never sends it back, not even when the subscription is created.
const publicSubscription = (sub: WebhookSubscription): WebhookSubscription => ({ ...sub, secret: maskSecret(sub.secret) });

export class WebhookController {
  constructor(
    private webhookRepo: WebhookRepository,
    private webhookService: WebhookService
  ) {}

  listSubscriptions = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const subs = this.webhookRepo.listSubscriptions();
      res.json({ success: true, data: subs.map(publicSubscription) });
    } catch (err) {
      next(err);
    }
  };

  createSubscription = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const input = parseSubscriptionBody(req.body, (url) => this.webhookService.urlProblem(url));
      const sub = this.webhookRepo.createSubscription(input);
      req.log?.info({ subscription_id: sub.id, events: sub.events }, 'webhook subscription created');
      res.status(201).json({ success: true, data: publicSubscription(sub) });
    } catch (err) {
      next(err);
    }
  };

  listDeliveries = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const deliveries = this.webhookRepo.listDeliveries(50);
      res.json({ success: true, data: deliveries });
    } catch (err) {
      next(err);
    }
  };

  testTrigger = async (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const { subscription_id, event, payload } = parseTestTriggerBody(req.body);
      const sub = this.webhookRepo.getSubscriptionById(subscription_id);
      if (!sub) throw new HttpError(404, 'Subscription not found');

      const delivery = await this.webhookService.deliver(sub, event || 'test.ping', payload || { ping: true, timestamp: Date.now() });
      res.json({ success: true, data: delivery });
    } catch (err) {
      next(err);
    }
  };

  testReceiver = (req: Request, res: Response) => {
    // Built-in sink endpoint for testing HMAC verification live
    const signature = req.headers['x-flowqueue-signature'];
    const event = req.headers['x-flowqueue-event'];
    const payload = req.body;

    // The sink does not hold any subscription secret, so it echoes the
    // signature it received instead of verifying it.
    res.status(200).json({
      status: 'received',
      event: typeof event === 'string' ? event.slice(0, 200) : event,
      receivedSignature: typeof signature === 'string' ? signature.slice(0, 200) : signature,
      timestamp: new Date().toISOString(),
      payloadSummary: typeof payload === 'object' && payload !== null ? Object.keys(payload).slice(0, 50) : 'raw',
    });
  };
}

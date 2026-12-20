import { Request, Response, NextFunction } from 'express';
import { QueueService } from '../services/queue.service.js';
import { expectQuery, parseId, parseProfileWindow, parseQueueUpdate } from '../lib/validation.js';
import { HttpError } from '../lib/errors.js';
import { ifMatchAllows, strongEtag } from '../lib/etag.js';
import type { Queue } from '../../../shared/types.js';

/** The tag changes whenever a field of the queue that a client can edit or read changes. */
export const queueEtag = (queue: Queue): string => strongEtag({ ...queue });

export class QueueController {
  constructor(private queueService: QueueService) {}

  list = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const queues = this.queueService.listQueues();
      res.json({ success: true, data: queues });
    } catch (err) {
      next(err);
    }
  };

  get = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const queue = this.queueService.getQueue(parseId(req.params.id));
      if (!queue) throw new HttpError(404, 'Queue not found');
      res.setHeader('ETag', queueEtag(queue));
      res.json({ success: true, data: queue });
    } catch (err) {
      next(err);
    }
  };

  profile = (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseId(req.params.id);
      const profile = this.queueService.getProfile(id, parseProfileWindow(req.query.window_minutes, req.query));
      if (!profile) throw new HttpError(404, 'Queue not found');
      res.json({ success: true, data: profile });
    } catch (err) {
      next(err);
    }
  };

  update = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const id = parseId(req.params.id);
      const changes = parseQueueUpdate(req.body);
      const current = this.queueService.getQueue(id);
      if (!current) throw new HttpError(404, 'Queue not found');
      // If-Match is optional: a client that sends it is protected from overwriting a newer change.
      if (!ifMatchAllows(req.get('If-Match'), queueEtag(current))) {
        throw new HttpError(412, 'The queue was changed by someone else since you loaded it. Reload it and try again.');
      }
      const updated = this.queueService.updateQueue(id, changes);
      if (!updated) throw new HttpError(404, 'Queue not found');
      res.setHeader('ETag', queueEtag(updated));
      res.json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  };
}

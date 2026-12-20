import { Request, Response, NextFunction } from 'express';
import { QueueService } from '../services/queue.service.js';
import { expectQuery, parseEnqueueBody, parseId, parseIdempotencyKeyHeader, parseJobListQuery } from '../lib/validation.js';
import { HttpError } from '../lib/errors.js';

export class JobController {
  constructor(private queueService: QueueService) {}

  enqueue = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const dto = parseEnqueueBody(req.body);
      const headerKey = parseIdempotencyKeyHeader(req.headers['idempotency-key']);
      if (headerKey !== undefined && dto.idempotency_key !== undefined && dto.idempotency_key !== headerKey) {
        throw new HttpError(400, 'The Idempotency-Key header and the idempotency_key field must match when both are sent');
      }
      if (headerKey !== undefined) dto.idempotency_key = headerKey;
      const result = this.queueService.enqueue(dto, { checkPayload: headerKey !== undefined });

      // 201 Created, or 200 OK when the idempotency key already exists
      res.status(result.duplicate ? 200 : 201).json({
        success: true,
        data: result.job,
        meta: {
          idempotent_duplicate: result.duplicate,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  list = (req: Request, res: Response, next: NextFunction) => {
    try {
      const filters = parseJobListQuery(req.query);
      const result = this.queueService.listJobs(filters);

      res.json({
        success: true,
        data: result.jobs,
        meta: { total: result.total, limit: filters.limit, offset: result.offset, next_cursor: result.next_cursor },
      });
    } catch (err) {
      next(err);
    }
  };

  getById = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const job = this.queueService.getJob(parseId(req.params.id));
      if (!job) throw new HttpError(404, 'Job not found');
      res.json({ success: true, data: job });
    } catch (err) {
      next(err);
    }
  };

  retry = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      res.json({ success: true, data: this.queueService.retryJob(parseId(req.params.id)) });
    } catch (err) {
      next(err);
    }
  };
}

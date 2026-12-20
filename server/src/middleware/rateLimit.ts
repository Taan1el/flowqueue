import { rateLimit, type AugmentedRequest } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendProblem } from '../lib/problem.js';
import type { RateLimitConfig } from '../lib/config.js';

const WINDOW_MS = 60_000;

/** A per-address limit for a route group. Over the limit it answers 429 with Retry-After. */
export function createRateLimiter(perMinute: number): RequestHandler {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: perMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // The library would print a warning to the console when X-Forwarded-For arrives with no trusted proxy. Startup logs the proxy setting instead.
    validate: { xForwardedForHeader: false },
    handler: (req: Request, res: Response) => {
      const resetAt = (req as AugmentedRequest).rateLimit?.resetTime?.getTime() ?? Date.now() + WINDOW_MS;
      const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      req.log?.warn({ limit: perMinute, retryAfter }, 'rate limit reached');
      sendProblem(req, res, 429, `Too many requests. Try again in ${retryAfter} seconds.`);
    },
  });
}

export interface RouteLimiters {
  enqueue: RequestHandler;
  replay: RequestHandler;
  webhook: RequestHandler;
  query: RequestHandler;
  /** Applies the query limit only when the request searches, so plain listing stays unlimited. */
  search: RequestHandler;
}

export function createRouteLimiters(config: RateLimitConfig): RouteLimiters {
  const query = createRateLimiter(config.queryPerMinute);
  return {
    enqueue: createRateLimiter(config.enqueuePerMinute),
    replay: createRateLimiter(config.replayPerMinute),
    webhook: createRateLimiter(config.webhookPerMinute),
    query,
    search: (req: Request, res: Response, next: NextFunction) => (req.query.search ? query(req, res, next) : next()),
  };
}

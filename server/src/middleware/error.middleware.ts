import { STATUS_CODES } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../lib/errors.js';
import { sendProblem } from '../lib/problem.js';

// body-parser errors carry their own type; their messages describe the parser, so they are replaced.
const PARSER_PROBLEMS: Record<string, { status: number; detail: string }> = {
  'entity.too.large': { status: 413, detail: 'Request body is too large' },
  'entity.parse.failed': { status: 400, detail: 'Request body is not valid JSON' },
  'encoding.unsupported': { status: 415, detail: 'Request body encoding is not supported' },
  'charset.unsupported': { status: 415, detail: 'Request body charset is not supported' },
  'request.aborted': { status: 400, detail: 'Request was cancelled before it finished' },
  'request.size.invalid': { status: 400, detail: 'Request body size did not match its length' },
};

/**
 * The one place errors leave the API. Clients always get a problem+json body with a short,
 * generic or validated message. Stack traces, SQL and file paths stay in the log.
 */
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);

  const type = (err as { type?: unknown } | null)?.type;
  const parser = typeof type === 'string' ? PARSER_PROBLEMS[type] : undefined;
  const rawStatus = (err as { status?: unknown } | null)?.status;

  let status = 500;
  let detail = 'Internal Server Error';
  if (err instanceof HttpError) {
    // An HttpError is thrown on purpose with a message written for the client.
    status = err.status;
    detail = err.message;
  } else if (parser) {
    ({ status, detail } = parser);
  } else if (typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 500) {
    status = rawStatus;
    detail = STATUS_CODES[status] ?? 'Request failed';
  }

  if (status >= 500 && !(err instanceof HttpError)) req.log?.error({ err }, 'request failed');
  else req.log?.info({ status, detail }, 'request rejected');

  sendProblem(req, res, status, detail);
}

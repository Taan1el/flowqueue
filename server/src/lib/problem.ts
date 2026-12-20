import { STATUS_CODES } from 'node:http';
import type { Request, Response } from 'express';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  /** Kept from the earlier error shape so existing clients keep working. */
  success: false;
  error: string;
}

export function requestInstance(id: unknown): string | undefined {
  return typeof id === 'string' && id !== '' ? `urn:flowqueue:request:${id}` : undefined;
}

export function problemBody(status: number, detail: string, requestId?: unknown): Problem {
  const instance = requestInstance(requestId);
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail,
    ...(instance ? { instance } : {}),
    success: false,
    error: detail,
  };
}

/** Sends an RFC 9457 problem response that also carries the legacy success and error fields. */
export function sendProblem(req: Request, res: Response, status: number, detail: string): void {
  res.status(status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problemBody(status, detail, req.id)));
}

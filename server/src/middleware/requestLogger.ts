import { randomUUID } from 'node:crypto';
import { pinoHttp } from 'pino-http';
import type { Logger } from '../lib/logger.js';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** An incoming X-Request-Id is kept only when it is short and plain, so it is safe in logs, headers and URNs. */
export function pickRequestId(incoming: string | undefined, generate: () => string = randomUUID): string {
  return incoming !== undefined && REQUEST_ID_PATTERN.test(incoming) ? incoming : generate();
}

/** Gives each request an id (echoed in X-Request-Id) and writes one structured line per finished request. */
export function createRequestLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req, res) => {
      const header = req.headers['x-request-id'];
      const id = pickRequestId(typeof header === 'string' ? header : undefined);
      res.setHeader('X-Request-Id', id);
      return id;
    },
    // Probes run every few seconds; their lines would bury the real traffic.
    autoLogging: { ignore: (req) => req.url === '/livez' || req.url === '/readyz' },
    customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    // Method, path and client only: no headers, no query string, no body.
    serializers: {
      req: (req) => ({
        id: req.id,
        method: req.method,
        url: String(req.url ?? '').split('?')[0].slice(0, 300),
        remoteAddress: req.socket?.remoteAddress,
      }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  });
}

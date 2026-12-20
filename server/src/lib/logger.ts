import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

// Anything that could carry a credential is replaced before it is written.
export const REDACT_PATHS = [
  'secret',
  '*.secret',
  'password',
  '*.password',
  'token',
  '*.token',
  'authorization',
  '*.authorization',
  'cookie',
  '*.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

export function createLogger(options: { level?: string; destination?: DestinationStream } = {}): Logger {
  const level = options.level ?? (process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'));
  return pino(
    {
      level,
      base: { service: 'flowqueue' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
    },
    options.destination
  );
}

/** Process-wide logger used when a service is not given one. Silent under test. */
export const rootLogger: Logger = createLogger();

/** A URL without credentials, query or fragment, so a token in it never reaches a log line. */
export function safeUrlForLog(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 300);
  } catch {
    return 'invalid-url';
  }
}

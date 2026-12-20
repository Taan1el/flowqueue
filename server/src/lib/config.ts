import { parseHostRules, type HostRule } from './ssrf.js';

export interface RateLimitConfig {
  /** POST /api/jobs per client address per minute. */
  enqueuePerMinute: number;
  /** POST /api/jobs/:id/retry, the dead-letter replay. */
  replayPerMinute: number;
  /** Routes that make the server send a webhook request, and subscription creation. */
  webhookPerMinute: number;
  /** Job search and the queue profile, which scan the job tables. */
  queryPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  enqueuePerMinute: 600,
  replayPerMinute: 60,
  webhookPerMinute: 30,
  queryPerMinute: 120,
};

export interface ServerConfig {
  port: number;
  dbPath: string;
  pollIntervalMs: number;
  leaseSeconds: number;
  batchSize: number;
  logLevel: string;
  /** Number of reverse proxies in front of the server, or null when it is reached directly. */
  trustProxy: number | null;
  corsOrigins: string[];
  rateLimits: RateLimitConfig;
  webhookAllowedHosts: HostRule[];
  shutdownTimeoutMs: number;
}

type Env = Record<string, string | undefined>;

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

function whole(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return value;
}

/** Reads and checks every setting once at start, so a typo stops the server instead of changing its behaviour. */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return [];
  return raw.split(',').map((entry) => {
    const origin = entry.trim();
    let parsed: URL | null = null;
    try {
      parsed = new URL(origin);
    } catch {
      // Falls through to the error below.
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`CORS_ORIGINS entries must be exact origins such as https://app.example.com, got "${origin}"`);
    }
    return origin;
  });
}

export function loadConfig(env: Env = process.env): ServerConfig {
  const logLevel = (env.LOG_LEVEL?.trim() || (env.NODE_ENV === 'test' ? 'silent' : 'info')).toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const proxyHops = env.TRUST_PROXY?.trim();
  const trustProxy = proxyHops === undefined || proxyHops === '' || proxyHops === '0' ? null : whole(env, 'TRUST_PROXY', 0, 1, 10);

  return {
    port: whole(env, 'PORT', 4000, 1, 65535),
    dbPath: env.DB_PATH?.trim() || './data/flowqueue.db',
    pollIntervalMs: whole(env, 'WORKER_POLL_MS', 1000, 10, 3_600_000),
    leaseSeconds: whole(env, 'LEASE_SECONDS', 60, 1, 86_400),
    batchSize: whole(env, 'WORKER_BATCH_SIZE', 5, 1, 1000),
    logLevel,
    trustProxy,
    corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
    rateLimits: {
      enqueuePerMinute: whole(env, 'RATE_LIMIT_ENQUEUE_PER_MINUTE', DEFAULT_RATE_LIMITS.enqueuePerMinute, 1, 1_000_000),
      replayPerMinute: whole(env, 'RATE_LIMIT_REPLAY_PER_MINUTE', DEFAULT_RATE_LIMITS.replayPerMinute, 1, 1_000_000),
      webhookPerMinute: whole(env, 'RATE_LIMIT_WEBHOOK_PER_MINUTE', DEFAULT_RATE_LIMITS.webhookPerMinute, 1, 1_000_000),
      queryPerMinute: whole(env, 'RATE_LIMIT_QUERY_PER_MINUTE', DEFAULT_RATE_LIMITS.queryPerMinute, 1, 1_000_000),
    },
    webhookAllowedHosts: parseHostRules(env.WEBHOOK_ALLOWED_HOSTS),
    shutdownTimeoutMs: whole(env, 'SHUTDOWN_TIMEOUT_MS', 10_000, 100, 120_000),
  };
}

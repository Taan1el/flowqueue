import type { Lifecycle } from './lifecycle.js';
import type { Logger } from './logger.js';

export interface ShutdownTargets {
  server: {
    close(callback?: (err?: Error) => void): unknown;
    closeIdleConnections?(): void;
    closeAllConnections?(): void;
  };
  lifecycle: Lifecycle;
  /** Resolves once the worker has finished the poll it was in the middle of. */
  worker: { stop(): void; drain(): Promise<void> };
  webhooks: { idle(): Promise<void> };
  db: { close(): void };
  logger: Logger;
  exit: (code: number) => void;
  timeoutMs?: number;
}

/**
 * The handler for SIGTERM and SIGINT. It reports not ready, stops taking work, lets running
 * work finish, closes the database and exits, and forces the exit when that takes too long.
 */
export function createShutdownHandler(targets: ShutdownTargets): (signal: string) => Promise<void> {
  const { server, lifecycle, worker, webhooks, db, logger, exit, timeoutMs = 10_000 } = targets;
  let started = false;

  return async (signal: string) => {
    if (started) return;
    started = true;
    logger.info({ signal, timeoutMs }, 'shutdown started');
    lifecycle.beginShutdown();

    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, 'shutdown timed out, closing remaining connections');
      server.closeAllConnections?.();
      exit(1);
    }, timeoutMs);
    timer.unref();

    try {
      worker.stop();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      await Promise.all([closed, worker.drain()]);
      await webhooks.idle();
      db.close();
      clearTimeout(timer);
      logger.info('shutdown complete');
      exit(0);
    } catch (err) {
      clearTimeout(timer);
      logger.error({ err }, 'shutdown failed');
      exit(1);
    }
  };
}

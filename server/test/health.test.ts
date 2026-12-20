import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';
import { createShutdownHandler } from '../src/lib/shutdown.js';
import { createLogger } from '../src/lib/logger.js';

describe('Probes', () => {
  it('/livez answers without touching the database', async () => {
    const { ctx } = createTestApp();
    ctx.db.close();
    const res = await request(ctx.app).get('/livez');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'alive' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('/readyz pings the database and says ready', async () => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
  });

  it('/readyz answers 503 when the database is gone', async () => {
    const { ctx } = createTestApp();
    ctx.db.close();
    const res = await request(ctx.app).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  it('/readyz answers 503 while shutting down, and finished responses close their connection', async () => {
    const { ctx } = createTestApp();
    ctx.lifecycle.beginShutdown();
    const res = await request(ctx.app).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body.detail).toBe('Shutting down');
    expect(res.headers.connection).toBe('close');
    expect((await request(ctx.app).get('/livez')).status).toBe(200);
  });

  it('keeps the original /api/health route', async () => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
  });
});

describe('Graceful shutdown', () => {
  function targets(overrides: Partial<Parameters<typeof createShutdownHandler>[0]> = {}) {
    const order: string[] = [];
    const lifecycle = { isShuttingDown: false, beginShutdown: vi.fn(() => { order.push('not-ready'); }) };
    const base = {
      server: {
        close: vi.fn((cb?: () => void) => { order.push('server.close'); setTimeout(() => cb?.(), 5); }),
        closeIdleConnections: vi.fn(() => { order.push('close-idle'); }),
        closeAllConnections: vi.fn(() => { order.push('close-all'); }),
      },
      lifecycle,
      worker: { stop: vi.fn(() => { order.push('worker.stop'); }), drain: vi.fn(async () => { order.push('worker.drain'); }) },
      webhooks: { idle: vi.fn(async () => { order.push('webhooks.idle'); }) },
      db: { close: vi.fn(() => { order.push('db.close'); }) },
      logger: createLogger({ level: 'silent' }),
      exit: vi.fn((code: number) => { order.push(`exit:${code}`); }),
      timeoutMs: 50,
    };
    return { order, ...base, ...overrides } as typeof base & { order: string[] };
  }

  it('fails readiness first, drains work, closes the database, then exits 0', async () => {
    const t = targets();
    await createShutdownHandler(t as never)('SIGTERM');
    expect(t.order).toEqual(['not-ready', 'worker.stop', 'server.close', 'close-idle', 'worker.drain', 'webhooks.idle', 'db.close', 'exit:0']);
  });

  it('ignores a second signal while it is running', async () => {
    const t = targets();
    const handler = createShutdownHandler(t as never);
    await Promise.all([handler('SIGTERM'), handler('SIGINT')]);
    expect(t.exit).toHaveBeenCalledTimes(1);
    expect(t.db.close).toHaveBeenCalledTimes(1);
  });

  it('forces the exit with code 1 when the server does not close in time', async () => {
    const t = targets({ server: { close: vi.fn(), closeIdleConnections: vi.fn(), closeAllConnections: vi.fn() } as never });
    void createShutdownHandler(t as never)('SIGTERM');
    await vi.waitFor(() => expect(t.exit).toHaveBeenCalledWith(1), { timeout: 1000 });
    expect(t.server.closeAllConnections).toHaveBeenCalled();
    expect(t.db.close).not.toHaveBeenCalled();
  });

  it('exits 1 when closing the database fails', async () => {
    const t = targets({ db: { close: vi.fn(() => { throw new Error('locked'); }) } as never });
    await createShutdownHandler(t as never)('SIGTERM');
    expect(t.exit).toHaveBeenCalledWith(1);
  });

  it('lets a poll that is in flight finish before the database closes', async () => {
    const { ctx } = createTestApp();
    let release!: () => void;
    ctx.workerService.pollOnce = () => new Promise<number>((resolve) => { release = () => resolve(0); });
    ctx.workerService.start(10);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'), { timeout: 1000 });
    ctx.workerService.stop();
    let drained = false;
    const drain = ctx.workerService.drain().then(() => { drained = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);
    release();
    await drain;
    expect(drained).toBe(true);
  });
});

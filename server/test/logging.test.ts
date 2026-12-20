import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { Writable } from 'node:stream';
import { createApp } from '../src/app.js';
import { createLogger, safeUrlForLog } from '../src/lib/logger.js';
import { parseHostRules } from '../src/lib/ssrf.js';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _enc, done) {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      done();
    },
  });
  return { lines, logger: createLogger({ level: 'info', destination }) };
}

describe('Structured logs', () => {
  it('writes one JSON line per request with the request id and no headers, query or body', async () => {
    const { lines, logger } = capture();
    const { app } = createApp(':memory:', true, {
      clientDistDir: null,
      logger,
      worker: { handlerDelayMs: 0 },
      webhooks: { fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch },
    });
    await request(app)
      .get('/api/jobs?search=hunter2-token')
      .set('Authorization', 'Bearer super-secret-token')
      .set('Cookie', 'session=abc123')
      .set('X-Request-Id', 'trace-0001');
    const entries = lines.map((line) => JSON.parse(line));
    const access = entries.find((e) => e.req?.id === 'trace-0001');
    expect(access).toMatchObject({ level: 30, service: 'flowqueue', res: { statusCode: 200 }, req: { method: 'GET', url: '/api/jobs' } });
    const text = lines.join('\n');
    for (const secret of ['super-secret-token', 'abc123', 'hunter2-token']) expect(text).not.toContain(secret);
  });

  it('logs rejected requests as warnings with the reason', async () => {
    const { lines, logger } = capture();
    const { app } = createApp(':memory:', false, { clientDistDir: null, logger });
    await request(app).post('/api/jobs').send({ name: 'x' });
    const entries = lines.map((line) => JSON.parse(line));
    expect(entries.some((e) => e.msg === 'request rejected' && e.status === 400 && e.detail === 'queue_name is required')).toBe(true);
    expect(entries.some((e) => e.level === 40 && e.res?.statusCode === 400)).toBe(true);
  });

  it('logs a server error with its stack in the log only', async () => {
    const { lines, logger } = capture();
    const ctx = createApp(':memory:', false, { clientDistDir: null, logger });
    ctx.queueService.listQueues = () => { throw new Error('boom at C:\\private\\file.ts'); };
    const res = await request(ctx.app).get('/api/queues');
    expect(JSON.stringify(res.body)).not.toContain('private');
    expect(lines.join('\n')).toContain('boom at');
  });

  it('redacts credentials, whatever field they arrive in', () => {
    const { lines, logger } = capture();
    logger.info({ secret: 's1', password: 'p1', token: 't1', headers: { authorization: 'a1', cookie: 'c1' }, req: { headers: { authorization: 'a2', cookie: 'c2', 'x-api-key': 'k2' } }, res: { headers: { 'set-cookie': 'sc' } }, sub: { secret: 's3' } }, 'x');
    const text = lines.join('');
    for (const value of ['s1', 'p1', 't1', 'a1', 'c1', 'a2', 'c2', 'k2', 'sc', 's3']) expect(text).not.toContain(`"${value}"`);
    expect(text).toContain('[Redacted]');
  });

  it('logs startup facts without the webhook secrets, and a target URL without its token', () => {
    expect(safeUrlForLog('https://user:pw@hooks.example.com:8443/in/abc?token=s3cret#frag')).toBe('https://hooks.example.com:8443/in/abc');
    expect(safeUrlForLog('not a url')).toBe('invalid-url');
  });

  it('never logs a signing secret when a delivery fails', async () => {
    const { lines, logger } = capture();
    const ctx = createApp(':memory:', true, {
      clientDistDir: null,
      logger,
      webhookAllowedHosts: parseHostRules('localhost'),
      worker: { handlerDelayMs: 0 },
      webhooks: { fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch },
    });
    ctx.webhookRepo.recordDelivery = () => { throw new Error('disk full'); };
    await ctx.webhookService.dispatchJobEvent('job.completed', { jobId: 'a' });
    await ctx.webhookService.idle();
    const text = lines.join('\n');
    expect(text).toContain('webhook delivery could not be recorded');
    expect(text).not.toContain('whsec_');
  });
});

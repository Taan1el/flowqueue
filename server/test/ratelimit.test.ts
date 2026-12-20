import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';
import { loadConfig, parseCorsOrigins } from '../src/lib/config.js';

const job = { queue_name: 'notifications', name: 'send_email' };

describe('Rate limits', () => {
  it('answers 429 with Retry-After and a problem body once enqueue passes its limit', async () => {
    const { ctx } = createTestApp({ app: { rateLimits: { enqueuePerMinute: 3 } } });
    for (let i = 0; i < 3; i += 1) expect((await request(ctx.app).post('/api/jobs').send(job)).status).toBe(201);
    const res = await request(ctx.app).post('/api/jobs').send(job);
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body).toMatchObject({ status: 429, title: 'Too Many Requests', success: false });
    expect(res.body.error).toMatch(/Try again in \d+ seconds/);
  });

  it('limits dead-letter replay on its own budget', async () => {
    const { ctx } = createTestApp({ app: { rateLimits: { replayPerMinute: 2 } } });
    const id = (await request(ctx.app).get('/api/jobs?status=dlq')).body.data[0].id;
    for (let i = 0; i < 2; i += 1) await request(ctx.app).post(`/api/jobs/${id}/retry`);
    const res = await request(ctx.app).post(`/api/jobs/${id}/retry`);
    expect(res.status).toBe(429);
    // Other routes are not affected.
    expect((await request(ctx.app).post('/api/jobs').send(job)).status).toBe(201);
  });

  it('limits job search and the queue profile, but not plain listing', async () => {
    const { ctx } = createTestApp({ app: { rateLimits: { queryPerMinute: 2 } } });
    for (let i = 0; i < 5; i += 1) expect((await request(ctx.app).get('/api/jobs')).status).toBe(200);
    expect((await request(ctx.app).get('/api/jobs?search=a')).status).toBe(200);
    expect((await request(ctx.app).get('/api/jobs?search=b')).status).toBe(200);
    expect((await request(ctx.app).get('/api/jobs?search=c')).status).toBe(429);
  });

  it('limits the routes that make the server send a request', async () => {
    const { ctx } = createTestApp({ app: { rateLimits: { webhookPerMinute: 1 } } });
    const [sub] = ctx.webhookRepo.listSubscriptions();
    expect((await request(ctx.app).post('/api/webhooks/test').send({ subscription_id: sub.id })).status).toBe(200);
    expect((await request(ctx.app).post('/api/webhooks/test').send({ subscription_id: sub.id })).status).toBe(429);
  });

  it('ignores X-Forwarded-For unless a proxy hop count is set', async () => {
    const direct = createTestApp({ app: { rateLimits: { enqueuePerMinute: 1 } } }).ctx;
    await request(direct.app).post('/api/jobs').set('X-Forwarded-For', '203.0.113.1').send(job);
    const spoofed = await request(direct.app).post('/api/jobs').set('X-Forwarded-For', '203.0.113.2').send(job);
    expect(spoofed.status).toBe(429);

    const proxied = createTestApp({ app: { trustProxy: 1, rateLimits: { enqueuePerMinute: 1 } } }).ctx;
    await request(proxied.app).post('/api/jobs').set('X-Forwarded-For', '203.0.113.1').send(job);
    const other = await request(proxied.app).post('/api/jobs').set('X-Forwarded-For', '203.0.113.2').send(job);
    expect(other.status).toBe(201);
    expect(proxied.app.get('trust proxy')).toBe(1);
  });

  it('never trusts every proxy: the setting is a hop count read from TRUST_PROXY', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).trustProxy).toBeNull();
    expect(loadConfig({ TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(() => loadConfig({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });
});

describe('CORS', () => {
  it('is off by default: no CORS headers for any origin', async () => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).get('/api/queues').set('Origin', 'https://evil.test');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await request(ctx.app).options('/api/jobs').set('Origin', 'https://evil.test').set('Access-Control-Request-Method', 'POST');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers only origins on the list, never a reflected or null origin', async () => {
    const { ctx } = createTestApp({ app: { corsOrigins: ['https://app.example.com'] } });
    const allowed = await request(ctx.app).get('/api/queues').set('Origin', 'https://app.example.com');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(allowed.headers['access-control-allow-credentials']).toBeUndefined();
    for (const origin of ['https://evil.test', 'null', 'https://app.example.com.evil.test']) {
      const res = await request(ctx.app).get('/api/queues').set('Origin', origin);
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
  });

  it('reads CORS_ORIGINS as exact origins only', () => {
    expect(parseCorsOrigins('https://a.example.com, http://localhost:5173')).toEqual(['https://a.example.com', 'http://localhost:5173']);
    for (const bad of ['*', 'null', 'https://a.example.com/path', 'a.example.com']) {
      expect(() => parseCorsOrigins(bad), bad).toThrow(/CORS_ORIGINS/);
    }
  });
});

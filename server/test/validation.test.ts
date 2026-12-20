import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';

const job = { queue_name: 'notifications', name: 'send_email' };
const sub = { name: 'Hook', url: 'https://hooks.example.com/in', secret: 'whsec_test_value', events: ['job.completed'] };

describe('Input allowlists', () => {
  const { ctx } = createTestApp();
  const post = (url: string, body: unknown) => request(ctx.app).post(url).send(body as object);

  it('rejects unknown fields on enqueue instead of dropping them', async () => {
    const res = await post('/api/jobs', { ...job, priorty: 'high' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Unknown field "priorty"');
  });

  it('rejects unknown fields on a queue update, a subscription and a test trigger', async () => {
    const [queue] = (await request(ctx.app).get('/api/queues')).body.data;
    expect((await request(ctx.app).patch(`/api/queues/${queue.id}`).send({ concurrency: 2, name: 'renamed' })).status).toBe(400);
    expect((await post('/api/webhooks/subscriptions', { ...sub, is_active: false })).status).toBe(400);
    expect((await post('/api/webhooks/test', { subscription_id: 'abc', extra: 1 })).status).toBe(400);
  });

  it('rejects unknown query parameters on routes with a fixed shape', async () => {
    for (const url of ['/api/jobs?foo=1', '/api/queues?x=1', '/api/metrics?x=1', '/api/webhooks/deliveries?x=1', '/api/jobs/abc?x=1']) {
      const res = await request(ctx.app).get(url);
      expect(res.status, url).toBe(400);
      expect(res.body.error).toContain('Unknown query parameter');
    }
    const [queue] = (await request(ctx.app).get('/api/queues')).body.data;
    expect((await request(ctx.app).get(`/api/queues/${queue.id}/profile?window_minutes=60&x=1`)).status).toBe(400);
  });

  it('limits the length of the search text and the queue filter', async () => {
    expect((await request(ctx.app).get(`/api/jobs?search=${'a'.repeat(201)}`)).status).toBe(400);
    expect((await request(ctx.app).get(`/api/jobs?queue_id=${'a'.repeat(101)}`)).status).toBe(400);
    expect((await request(ctx.app).get('/api/jobs?search=email')).status).toBe(200);
  });

  it('refuses ids that are not plain id text', async () => {
    for (const id of ['a%20b', 'a%27%20OR%201%3D1', 'x'.repeat(101)]) {
      expect((await request(ctx.app).get(`/api/jobs/${id}`)).status, id).toBe(400);
      expect((await request(ctx.app).get(`/api/queues/${id}`)).status, id).toBe(400);
    }
  });

  it('limits how deep and how large a payload can be', async () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i += 1) deep = { child: deep };
    const nested = await post('/api/jobs', { ...job, payload: deep });
    expect(nested.status).toBe(400);
    expect(nested.body.error).toContain('nested too deeply');

    const wide = await post('/api/jobs', { ...job, payload: { items: Array.from({ length: 6000 }, (_, i) => i) } });
    expect(wide.status).toBe(400);
    expect(wide.body.error).toContain('too many values');
  });

  it('limits the number and length of subscription events', async () => {
    const many = await post('/api/webhooks/subscriptions', { ...sub, events: Array.from({ length: 51 }, (_, i) => `e${i}`) });
    expect(many.status).toBe(400);
    const long = await post('/api/webhooks/subscriptions', { ...sub, events: ['e'.repeat(101)] });
    expect(long.status).toBe(400);
    expect((await post('/api/webhooks/subscriptions', sub)).status).toBe(201);
  });

  it('keeps every SQL statement parameterized', async () => {
    // A quote or comment in a filter is data, never SQL.
    const res = await request(ctx.app).get(`/api/jobs?search=${encodeURIComponent("'; DROP TABLE jobs; --")}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect((await request(ctx.app).get('/api/jobs')).body.meta.total).toBeGreaterThan(0);
  });
});

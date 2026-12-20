import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';

const base = { queue_name: 'notifications', name: 'send_email', payload: { to: 'a@example.com' } };

describe('Idempotency-Key header', () => {
  it('creates once and answers a replay with the same job', async () => {
    const { ctx } = createTestApp();
    const first = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'order-1001').send(base);
    expect(first.status).toBe(201);
    expect(first.body.meta.idempotent_duplicate).toBe(false);
    expect(first.body.data.idempotency_key).toBe('order-1001');

    const again = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'order-1001').send(base);
    expect(again.status).toBe(200);
    expect(again.body.meta.idempotent_duplicate).toBe(true);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await request(ctx.app).get('/api/jobs?search=a@example.com')).body.meta.total).toBe(1);
  });

  it('answers 422 when the key is reused for a different request', async () => {
    const { ctx } = createTestApp();
    await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'order-1002').send(base);
    for (const changed of [
      { ...base, payload: { to: 'b@example.com' } },
      { ...base, name: 'send_sms' },
      { ...base, priority: 'high' },
    ]) {
      const res = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'order-1002').send(changed);
      expect(res.status).toBe(422);
      expect(res.headers['content-type']).toMatch(/problem\+json/);
      expect(res.body).toMatchObject({ status: 422, success: false });
    }
    expect((await request(ctx.app).get('/api/jobs?search=b@example.com')).body.meta.total).toBe(0);
  });

  it('treats the same fields in another key order as the same request', async () => {
    const { ctx } = createTestApp();
    await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'k-order').send({ queue_name: 'notifications', name: 'x', payload: { a: 1, b: { c: 2, d: 3 } } });
    const res = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'k-order').send({ payload: { b: { d: 3, c: 2 }, a: 1 }, name: 'x', queue_name: 'notifications' });
    expect(res.status).toBe(200);
  });

  it('accepts the quoted form of the header', async () => {
    const { ctx } = createTestApp();
    const first = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', '"quoted-key"').send(base);
    expect(first.body.data.idempotency_key).toBe('quoted-key');
    expect((await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'quoted-key').send(base)).status).toBe(200);
  });

  it('accepts the header and the body field together when they match, and refuses when they differ', async () => {
    const { ctx } = createTestApp();
    expect((await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'same').send({ ...base, idempotency_key: 'same' })).status).toBe(201);
    const clash = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'one').send({ ...base, idempotency_key: 'two' });
    expect(clash.status).toBe(400);
    expect(clash.body.error).toContain('must match');
  });

  it.each([['has space'], ['a,b'], ['"'], ['k'.repeat(201)]])('refuses the key %j', async (key) => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', key).send(base);
    expect(res.status).toBe(400);
  });

  it('keeps the earlier behaviour for the body field: a repeat returns the first job whatever the payload', async () => {
    const { ctx } = createTestApp();
    const first = await request(ctx.app).post('/api/jobs').send({ ...base, idempotency_key: 'body-key' });
    const second = await request(ctx.app).post('/api/jobs').send({ ...base, payload: { to: 'other@example.com' }, idempotency_key: 'body-key' });
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    // A header replay of a job made without a fingerprint has nothing to compare, so it is a plain replay.
    const viaHeader = await request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'body-key').send({ ...base, payload: { to: 'third@example.com' } });
    expect(viaHeader.status).toBe(200);
  });

  it('is not one request at a time: two sends of one key in a row give one job', async () => {
    const { ctx } = createTestApp();
    const [a, b] = await Promise.all([
      request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'race').send(base),
      request(ctx.app).post('/api/jobs').set('Idempotency-Key', 'race').send(base),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
  });
});

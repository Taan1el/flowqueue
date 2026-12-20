import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';
import { ifMatchAllows, strongEtag } from '../src/lib/etag.js';

describe('Queue ETag and If-Match', () => {
  const { ctx } = createTestApp();
  const queueId = () => ctx.queueRepo.getAllQueues().find((q) => q.name === 'notifications')!.id;

  it('sends a strong ETag with a queue and with the result of an update', async () => {
    const got = await request(ctx.app).get(`/api/queues/${queueId()}`);
    expect(got.status).toBe(200);
    expect(got.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(got.body.data).toMatchObject({ name: 'notifications' });

    const patched = await request(ctx.app).patch(`/api/queues/${queueId()}`).send({ concurrency: 4 });
    expect(patched.status).toBe(200);
    expect(patched.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(patched.headers.etag).not.toBe(got.headers.etag);
    expect((await request(ctx.app).get(`/api/queues/${queueId()}`)).headers.etag).toBe(patched.headers.etag);
  });

  it('still accepts an update with no If-Match header', async () => {
    expect((await request(ctx.app).patch(`/api/queues/${queueId()}`).send({ is_paused: true })).status).toBe(200);
  });

  it('answers 412 when two clients edit from the same version', async () => {
    const first = await request(ctx.app).get(`/api/queues/${queueId()}`);
    const second = await request(ctx.app).get(`/api/queues/${queueId()}`);
    const a = await request(ctx.app).patch(`/api/queues/${queueId()}`).set('If-Match', first.headers.etag).send({ concurrency: 7 });
    expect(a.status).toBe(200);
    const b = await request(ctx.app).patch(`/api/queues/${queueId()}`).set('If-Match', second.headers.etag).send({ concurrency: 9 });
    expect(b.status).toBe(412);
    expect(b.headers['content-type']).toMatch(/problem\+json/);
    expect(b.body).toMatchObject({ status: 412, success: false });
    expect(ctx.queueRepo.getQueueById(queueId())!.concurrency).toBe(7);
    // The newer tag works.
    expect((await request(ctx.app).patch(`/api/queues/${queueId()}`).set('If-Match', a.headers.etag).send({ concurrency: 9 })).status).toBe(200);
  });

  it('refuses a weak tag and accepts *', async () => {
    const got = await request(ctx.app).get(`/api/queues/${queueId()}`);
    expect((await request(ctx.app).patch(`/api/queues/${queueId()}`).set('If-Match', `W/${got.headers.etag}`).send({ concurrency: 3 })).status).toBe(412);
    expect((await request(ctx.app).patch(`/api/queues/${queueId()}`).set('If-Match', '*').send({ concurrency: 3 })).status).toBe(200);
  });

  it('answers 404 for an unknown queue before it looks at If-Match', async () => {
    const res = await request(ctx.app).patch('/api/queues/missing').set('If-Match', '"x"').send({ concurrency: 3 });
    expect(res.status).toBe(404);
  });

  it('matches tags exactly and in a list', () => {
    expect(ifMatchAllows(undefined, '"a"')).toBe(true);
    expect(ifMatchAllows('"b", "a"', '"a"')).toBe(true);
    expect(ifMatchAllows('"b"', '"a"')).toBe(false);
    expect(strongEtag({ a: 1, b: 2 })).toBe(strongEtag({ b: 2, a: 1 }));
  });
});

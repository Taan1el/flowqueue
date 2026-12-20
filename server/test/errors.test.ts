import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createTestApp } from './helpers.js';

const enqueue = { queue_name: 'notifications', name: 'send_email' };

describe('Request bodies', () => {
  const { ctx } = createTestApp();

  it('refuses a body over the limit with 413', async () => {
    const res = await request(ctx.app)
      .post('/api/jobs')
      .send({ ...enqueue, payload: { blob: 'x'.repeat(300 * 1024) } });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ status: 413, success: false, error: 'Request body is too large' });
  });

  it('accepts a payload close to the limit', async () => {
    const res = await request(ctx.app)
      .post('/api/jobs')
      .send({ ...enqueue, payload: { blob: 'x'.repeat(200 * 1024) } });
    expect(res.status).toBe(201);
  });

  it('refuses a body that is not JSON with 415', async () => {
    const res = await request(ctx.app).post('/api/jobs').set('Content-Type', 'text/plain').send(JSON.stringify(enqueue));
    expect(res.status).toBe(415);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ status: 415, success: false });
  });

  it('refuses a form post with 415', async () => {
    const res = await request(ctx.app).post('/api/jobs').type('form').send({ queue_name: 'notifications', name: 'x' });
    expect(res.status).toBe(415);
  });

  it('lets a request with no body through the JSON check', async () => {
    const dlq = (await request(ctx.app).get('/api/jobs?status=dlq')).body.data[0];
    expect((await request(ctx.app).post(`/api/jobs/${dlq.id}/retry`)).status).toBe(200);
  });

  it('accepts a +json content type', async () => {
    const res = await request(ctx.app).post('/api/jobs').set('Content-Type', 'application/vnd.api+json').send(JSON.stringify(enqueue));
    expect(res.status).toBe(201);
  });

  it('keeps a malformed JSON message generic', async () => {
    const res = await request(ctx.app).post('/api/jobs').set('Content-Type', 'application/json').send('{"queue_name":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Request body is not valid JSON');
    expect(JSON.stringify(res.body)).not.toContain('position');
  });
});

describe('Error responses', () => {
  it('uses problem+json and keeps the legacy fields', async () => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).post('/api/jobs').set('X-Request-Id', 'req-abc-123').send({ name: 'x' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      detail: 'queue_name is required',
      instance: 'urn:flowqueue:request:req-abc-123',
      success: false,
      error: 'queue_name is required',
    });
    expect(res.headers['x-request-id']).toBe('req-abc-123');
  });

  it('answers a 404 and a 409 as problems too', async () => {
    const { ctx } = createTestApp();
    const missing = await request(ctx.app).get('/api/jobs/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toMatch(/problem\+json/);
    const queued = (await request(ctx.app).get('/api/jobs?status=queued')).body.data[0];
    const conflict = await request(ctx.app).post(`/api/jobs/${queued.id}/retry`);
    expect(conflict.status).toBe(409);
    expect(conflict.headers['content-type']).toMatch(/problem\+json/);
    expect(conflict.body.title).toBe('Conflict');
  });

  it('gives a forced 500 a generic body with no stack, SQL or path', async () => {
    const { ctx } = createTestApp();
    ctx.queueService.listQueues = () => {
      throw new Error('SQLITE_ERROR: no such table: secret_table at C:\\Users\\ops\\flowqueue\\server\\src\\db.ts:42');
    };
    const res = await request(ctx.app).get('/api/queues');
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
    expect(res.body).toMatchObject({ status: 500, title: 'Internal Server Error', detail: 'Internal Server Error', error: 'Internal Server Error' });
    const text = JSON.stringify(res.body);
    for (const leak of ['SQLITE', 'secret_table', 'Users', '.ts', 'at ', 'stack']) expect(text).not.toContain(leak);
  });

  it('replaces a request id that is not plain text', async () => {
    const { ctx } = createTestApp();
    const res = await request(ctx.app).get('/api/queues').set('X-Request-Id', 'bad id with spaces\t');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

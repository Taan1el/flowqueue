import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createTestApp } from './helpers.js';

describe('Response headers', () => {
  const { ctx } = createTestApp();

  it('sends the security headers on API responses', async () => {
    const res = await request(ctx.app).get('/api/queues');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+; includeSubDomains/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('marks API responses, errors included, as not cacheable', async () => {
    for (const url of ['/api/queues', '/api/nope', '/api/jobs?status=bogus']) {
      const res = await request(ctx.app).get(url);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('sends the security headers on a 404 outside the API too', async () => {
    const res = await request(ctx.app).get('/nothing-here');
    expect(res.status).toBe(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  describe('with a built client', () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'flowqueue-csp-'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>FlowQueue</title><div id="root"></div>');
    afterAll(() => fs.rmSync(dist, { recursive: true, force: true }));
    const { app } = createApp(':memory:', false, { clientDistDir: dist });

    it('gives the page the same policy as the Pages build, with no inline script and no plugins', async () => {
      const res = await request(app).get('/');
      const csp = res.headers['content-security-policy'];
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    });
  });
});

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { createTestApp } from './helpers.js';
import { addressProblem, expandIPv6, isBlockedAddress, parseHostRules, urlProblem } from '../src/lib/ssrf.js';
import { createSafeFetch, type Resolver } from '../src/lib/safeFetch.js';
import { WebhookService } from '../src/services/webhook.service.js';
import { loadConfig } from '../src/lib/config.js';

describe('Blocked addresses', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '[::1]',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::1', '2001:db8::1', 'fe80::1%eth0',
    'not an address',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2001:4860:4860::8888'])('allows %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it('expands IPv6 forms', () => {
    expect(expandIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIPv6('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    expect(expandIPv6('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(expandIPv6('nope')).toBeNull();
  });
});

describe('Webhook URL rules', () => {
  const none = parseHostRules(undefined);
  const check = (url: string, rules = none) => urlProblem(new URL(url), rules);

  it.each([
    'http://127.0.0.1/hook', 'http://localhost:4000/hook', 'http://LOCALHOST./hook', 'http://api.localhost/hook', 'http://[::1]/hook',
    'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/x', 'http://192.168.0.1/x', 'http://2130706433/', 'http://0x7f.1/', 'http://017700000001/',
    'http://[::ffff:127.0.0.1]/', 'http://printer.local/x', 'http://db.internal/x',
  ])('refuses %s', (url) => {
    expect(check(url)).toMatch(/private, loopback or link-local/);
  });

  it('refuses a user name or password and other schemes', () => {
    expect(check('https://user:pw@hooks.example.com/')).toMatch(/user name or password/);
    expect(check('ftp://hooks.example.com/')).toMatch(/http or https/);
  });

  it('accepts public hosts and addresses', () => {
    expect(check('https://hooks.example.com/in?x=1')).toBeNull();
    expect(check('http://93.184.216.34:8080/in')).toBeNull();
  });

  it('lets the operator allow a host, an address or a range', () => {
    expect(check('http://localhost:4000/x', parseHostRules('localhost'))).toBeNull();
    expect(check('http://10.1.2.3/x', parseHostRules('10.0.0.0/8'))).toBeNull();
    expect(check('http://10.1.2.3/x', parseHostRules('10.1.2.3'))).toBeNull();
    expect(check('http://10.1.2.4/x', parseHostRules('10.1.2.3'))).toMatch(/private/);
    expect(check('http://192.168.1.1/x', parseHostRules('10.0.0.0/8, localhost'))).toMatch(/private/);
    expect(check('http://[::1]/x', parseHostRules('::1'))).toBeNull();
  });

  it('rejects a bad allow list entry at start', () => {
    for (const bad of ['*', 'http://x.example', '10.0.0.0/33', 'a b', '10.0.0.0/8/9']) {
      expect(() => parseHostRules(bad), bad).toThrow(/WEBHOOK_ALLOWED_HOSTS/);
    }
    expect(() => loadConfig({ WEBHOOK_ALLOWED_HOSTS: 'nope!' })).toThrow(/WEBHOOK_ALLOWED_HOSTS/);
    expect(loadConfig({ WEBHOOK_ALLOWED_HOSTS: 'localhost,10.0.0.0/8' }).webhookAllowedHosts).toHaveLength(2);
  });

  it('applies an allowed host to every address it resolves to, an allowed address only to itself', () => {
    expect(addressProblem('hooks.internal.example', '10.0.0.9', parseHostRules('hooks.internal.example'))).toBeNull();
    expect(addressProblem('other.example', '10.0.0.9', parseHostRules('hooks.internal.example'))).not.toBeNull();
    expect(addressProblem('other.example', '10.0.0.9', parseHostRules('10.0.0.0/24'))).toBeNull();
  });
});

describe('Creating a subscription', () => {
  const { ctx } = createTestApp({ app: { webhookAllowedHosts: parseHostRules('allowed.internal') } });
  const body = (url: string) => ({ name: 'Hook', url, secret: 'whsec_value_for_test', events: ['job.completed'] });

  it.each(['http://127.0.0.1:4000/x', 'http://localhost/x', 'http://169.254.169.254/', 'http://[::1]/x', 'http://10.0.0.1/x', 'https://u:p@hooks.example.com/x'])(
    'answers 400 for %s',
    async (url) => {
      const res = await request(ctx.app).post('/api/webhooks/subscriptions').send(body(url));
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/^url must/);
    }
  );

  it('points the operator to the allow list', async () => {
    const res = await request(ctx.app).post('/api/webhooks/subscriptions').send(body('http://10.0.0.1/x'));
    expect(res.body.error).toContain('WEBHOOK_ALLOWED_HOSTS');
  });

  it('accepts a public URL and a host the operator allowed', async () => {
    expect((await request(ctx.app).post('/api/webhooks/subscriptions').send(body('https://hooks.example.com/in'))).status).toBe(201);
    expect((await request(ctx.app).post('/api/webhooks/subscriptions').send(body('http://allowed.internal/in'))).status).toBe(201);
  });
});

describe('Delivering', () => {
  let server: http.Server;
  let port = 0;
  let mode: 'ok' | 'redirect' | 'flood' | 'hang' = 'ok';
  const hits: string[] = [];
  const floodStats = { written: 0, closed: false };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end('moved');
      } else if (mode === 'flood') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        const chunk = 'x'.repeat(16 * 1024);
        const timer = setInterval(() => {
          floodStats.written += chunk.length;
          res.write(chunk);
        }, 1);
        res.on('close', () => {
          floodStats.closed = true;
          clearInterval(timer);
        });
      } else if (mode === 'hang') {
        // Never answers.
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('received');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const resolveTo = (...addresses: string[]): Resolver => (_host, _opts, cb) =>
    cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  const post = (fetchImpl: typeof fetch, url: string) => fetchImpl(url, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });

  it('refuses a private address literal', async () => {
    const before = hits.length;
    await expect(post(createSafeFetch({ rules: [] }), `http://127.0.0.1:${port}/hook`)).rejects.toThrow(/Blocked: url must not point to a private/);
    expect(hits.length).toBe(before);
  });

  it('refuses a name that resolves to a private address, even though the name looks public', async () => {
    const before = hits.length;
    const safe = createSafeFetch({ rules: [], resolve: resolveTo('127.0.0.1') });
    await expect(post(safe, `http://rebind.example.com:${port}/hook`)).rejects.toThrow(/rebind\.example\.com resolves to a private, loopback or link-local address/);
    expect(hits.length).toBe(before);
  });

  it('refuses when any one of several resolved addresses is private', async () => {
    const before = hits.length;
    const safe = createSafeFetch({ rules: [], resolve: resolveTo('93.184.216.34', '127.0.0.1') });
    await expect(post(safe, `http://mixed.example.com:${port}/hook`)).rejects.toThrow(/resolves to a private/);
    expect(hits.length).toBe(before);
  });

  it('connects to the address it checked', async () => {
    mode = 'ok';
    const safe = createSafeFetch({ rules: parseHostRules('rebind.example.com'), resolve: resolveTo('127.0.0.1') });
    const res = await post(safe, `http://rebind.example.com:${port}/hook`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('received');
    expect(hits.at(-1)).toBe('POST /hook');
  });

  it('allows a private literal the operator listed', async () => {
    mode = 'ok';
    const res = await post(createSafeFetch({ rules: parseHostRules('127.0.0.1') }), `http://127.0.0.1:${port}/ok`);
    expect(res.status).toBe(200);
  });

  it('does not follow a redirect to a private address', async () => {
    mode = 'redirect';
    const service = serviceFor({ allowedHosts: parseHostRules('127.0.0.1') });
    const delivery = await service.deliver(subscription(service, `http://127.0.0.1:${port}/r`), 'job.failed', {});
    expect(delivery.status_code).toBe(302);
    expect(hits.filter((h) => h.includes('meta-data'))).toHaveLength(0);
  });

  it('stops reading a response that is too large and keeps only a short excerpt', async () => {
    mode = 'flood';
    floodStats.written = 0;
    floodStats.closed = false;
    const service = serviceFor({ allowedHosts: parseHostRules('127.0.0.1'), maxResponseBytes: 2048, timeoutMs: 5000 });
    const delivery = await service.deliver(subscription(service, `http://127.0.0.1:${port}/flood`), 'job.failed', {});
    expect(delivery.status_code).toBe(200);
    expect(delivery.response_body!.length).toBeLessThanOrEqual(500);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(floodStats.closed).toBe(true);
    expect(floodStats.written).toBeLessThan(2 * 1024 * 1024);
  });

  it('gives up on a receiver that never answers', async () => {
    mode = 'hang';
    const service = serviceFor({ allowedHosts: parseHostRules('127.0.0.1'), timeoutMs: 150 });
    const started = Date.now();
    const delivery = await service.deliver(subscription(service, `http://127.0.0.1:${port}/slow`), 'job.failed', {});
    expect(Date.now() - started).toBeLessThan(3000);
    expect(delivery.status_code).toBe(504);
    expect(delivery.response_body).toMatch(/^Delivery error:/);
  });

  it('records a blocked delivery for a subscription made before the rules existed', async () => {
    const fresh = createApp(':memory:', true, { clientDistDir: null, worker: { handlerDelayMs: 0 } });
    const [seeded] = fresh.webhookRepo.listSubscriptions().filter((s) => s.url.includes('localhost'));
    const before = hits.length;
    const delivery = await fresh.webhookService.deliver(seeded, 'job.completed', {});
    expect(delivery.status_code).toBe(504);
    expect(delivery.response_body).toContain('Blocked: url must not point to a private, loopback or link-local address');
    expect(hits.length).toBe(before);
  });

  function serviceFor(options: ConstructorParameters<typeof WebhookService>[1]) {
    const { ctx } = createTestApp();
    return new WebhookService(ctx.webhookRepo, options);
  }
  function subscription(service: WebhookService, url: string) {
    const repo = (service as unknown as { webhookRepo: { createSubscription: (d: object) => ReturnType<typeof createTestApp>['ctx']['webhookRepo']['createSubscription'] extends (...a: never[]) => infer R ? R : never } }).webhookRepo;
    return repo.createSubscription({ name: 'T', url, secret: 'whsec_x', events: ['job.failed'] }) as never;
  }
});

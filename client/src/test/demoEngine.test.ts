// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { DEMO_HISTORY, DemoEngine, hmacSha256 } from '../demo/engine.js';

const T0 = Date.parse('2026-10-02T09:00:00.000Z');

describe('DemoEngine', () => {
  let clock: number;
  let engine: DemoEngine;
  const advance = (ms: number) => {
    clock += ms;
    engine.tick();
  };
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 2; i++) advance(500);
  };

  beforeEach(() => {
    clock = T0;
    engine = new DemoEngine(() => clock);
  });

  describe('sample data', () => {
    it('starts with four queues, twelve hand-written jobs, a day of billing traffic and two dead letters', async () => {
      const queues = await engine.getQueues();
      expect(queues.map((q) => q.name)).toEqual(['billing-webhooks', 'data-sync', 'heavy-reports', 'notifications']);
      const { jobs, total } = await engine.listJobs();
      expect(total).toBe(587);
      expect(jobs).toHaveLength(50);
      // The hand-written jobs are the newest few and stay on the first page.
      const ids = jobs.map((j) => j.id);
      for (let n = 1; n <= 12; n++) expect(ids).toContain(`job_${String(n).padStart(4, '0')}`);
      expect((await engine.listJobs({ status: 'dlq' })).total).toBe(2);
      expect((await engine.listJobs({ status: 'processing' })).total).toBe(1);
      expect((await engine.listJobs({ status: 'queued' })).total).toBe(3);
      const others = queues.filter((q) => q.name !== 'billing-webhooks');
      const otherTotals = await Promise.all(others.map((q) => engine.listJobs({ queue_id: q.id })));
      expect(otherTotals.reduce((sum, r) => sum + r.total, 0)).toBe(9);
    });

    it('pages the job list with limit and offset like the API', async () => {
      const all = (await engine.listJobs({ limit: 200 })).jobs;
      expect(all).toHaveLength(200);
      const second = await engine.listJobs({ offset: 50 });
      expect(second.total).toBe(587);
      expect(second.jobs.map((j) => j.id)).toEqual(all.slice(50, 100).map((j) => j.id));
      const last = await engine.listJobs({ offset: 550 });
      expect(last.jobs).toHaveLength(37);
      expect((await engine.listJobs({ offset: 600 })).jobs).toEqual([]);
      await expect(engine.listJobs({ limit: 0 })).rejects.toThrow('limit must be a whole number from 1 to 200');
      await expect(engine.listJobs({ limit: 201 })).rejects.toThrow('limit must be a whole number from 1 to 200');
      await expect(engine.listJobs({ offset: -1 })).rejects.toThrow(/^offset must be a whole number from 0/);
    });

    it('pages with a cursor that holds still while new jobs arrive, like the API', async () => {
      const all = (await engine.listJobs({ limit: 200 })).jobs.map((j) => j.id);
      const first = await engine.listJobs();
      expect(first.offset).toBe(0);
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = await engine.listJobs({ cursor: first.nextCursor! });
      expect(second.offset).toBe(50);
      expect(second.jobs.map((j) => j.id)).toEqual(all.slice(50, 100));

      clock += 1000;
      for (let i = 0; i < 3; i++) await engine.enqueueJob({ queue_name: 'notifications', name: `send_digest_${i}` });
      const again = await engine.listJobs({ cursor: first.nextCursor! });
      expect(again.jobs.map((j) => j.id)).toEqual(second.jobs.map((j) => j.id));
      expect(again).toMatchObject({ total: 590, offset: 53 });

      let page = again;
      let seen = 53 + page.jobs.length;
      while (page.nextCursor) {
        page = await engine.listJobs({ cursor: page.nextCursor });
        seen += page.jobs.length;
      }
      expect(seen).toBe(590);
      expect(page.nextCursor).toBeNull();

      await expect(engine.listJobs({ cursor: first.nextCursor!, offset: 1 })).rejects.toThrow('Use cursor or offset, not both');
      await expect(engine.listJobs({ cursor: 'not-a-cursor' })).rejects.toThrow(/^cursor is not valid/);
    });

    it('is identical for two engines started at the same moment', async () => {
      const other = new DemoEngine(() => clock);
      expect(await other.listJobs()).toEqual(await engine.listJobs());
      expect(await other.getWebhookDeliveries()).toEqual(await engine.getWebhookDeliveries());
      for (let i = 0; i < 20; i++) {
        clock += 500;
        engine.tick();
        other.tick();
      }
      expect(await other.listJobs()).toEqual(await engine.listJobs());
    });

    it('seeds deliveries whose signatures are real HMACs of their bodies', async () => {
      const [first] = await engine.getWebhookDeliveries();
      const secret = first.subscription_id === 'sub_internal' ? 'whsec_flowqueue_sample_secret_99' : 'whsec_partner_hmac_secret_4488';
      expect(first.signature).toBe(await hmacSha256(JSON.stringify(first.payload), secret));
      expect(first.signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    });

    it('never exposes subscription secrets', async () => {
      const subs = await engine.getWebhookSubscriptions();
      expect(JSON.stringify(subs)).not.toContain('flowqueue_sample_secret');
      expect(subs.every((s) => s.secret.endsWith('********'))).toBe(true);
    });
  });

  describe('worker', () => {
    it('finishes the running job and starts due ones within the queue capacity', async () => {
      advance(3000);
      const jobs = (await engine.listJobs()).jobs;
      const byName = (n: string) => jobs.find((j) => j.name === n)!;
      expect(byName('sync_warehouse_stock').status).toBe('completed');
      expect(byName('generate_monthly_analytics_pdf').status).toBe('processing');
      expect(byName('send_digest_email').status).toBe('processing');
      // not due yet: scheduled 45 s ahead
      expect(byName('process_refund').status).toBe('queued');
    });

    it('runs the delayed job once it is due', async () => {
      run(60);
      const refund = (await engine.listJobs({ search: 'process_refund' })).jobs[0];
      expect(refund.status).toBe('completed');
      expect(refund.result).toMatchObject({ status: 'cleared', amount: 2500 });
    });

    it('never exceeds a queue capacity', async () => {
      for (let i = 0; i < 6; i++) await engine.enqueueJob({ queue_name: 'heavy-reports', name: `export_${i}` });
      for (let i = 0; i < 40; i++) {
        advance(500);
        const heavy = (await engine.getQueues()).find((q) => q.name === 'heavy-reports')!;
        expect(heavy.active_jobs).toBeLessThanOrEqual(heavy.concurrency);
      }
    });

    it('does not start jobs of a paused queue', async () => {
      const [queue] = (await engine.getQueues()).filter((q) => q.name === 'notifications');
      await engine.updateQueue(queue.id, { is_paused: true });
      const { job } = await engine.enqueueJob({ queue_name: 'notifications', name: 'send_email' });
      run(10);
      expect((await engine.getJob(job.id)).status).toBe('queued');
      await engine.updateQueue(queue.id, { is_paused: false });
      run(10);
      expect((await engine.getJob(job.id)).status).toBe('completed');
    });

    it('retries a failing job with backoff, then dead-letters it and sends job.dlq', async () => {
      const { job } = await engine.enqueueJob({
        queue_name: 'notifications',
        name: 'send_failing',
        max_retries: 2,
        payload: { should_fail: true, error_message: 'SMTP refused' },
      });
      run(5);
      let current = await engine.getJob(job.id);
      expect(current.status).toBe('queued');
      expect(current.attempts).toBe(1);
      expect(current.error).toBe('SMTP refused');
      // notifications back off from 2 s: 2 s plus 0 or 1 s of jitter
      const wait = Date.parse(current.run_at) - Date.parse(current.attempts_list[0].finished_at!);
      expect([2000, 3000]).toContain(wait);

      run(10);
      current = await engine.getJob(job.id);
      expect(current.status).toBe('dlq');
      expect(current.attempts_list.map((a) => a.status)).toEqual(['failed', 'failed']);
      const events = (await engine.getWebhookDeliveries()).map((d) => d.event);
      expect(events).toEqual(expect.arrayContaining(['job.failed', 'job.dlq']));
    });

    it('records a completed attempt and a job.completed delivery for a normal job', async () => {
      const { job } = await engine.enqueueJob({ queue_name: 'notifications', name: 'send_welcome_email', payload: { email: 'a@b.co' } });
      run(8);
      const done = await engine.getJob(job.id);
      expect(done).toMatchObject({ status: 'completed', attempts: 1 });
      expect(done.result).toMatchObject({ recipient: 'a@b.co', status: 'delivered' });
      expect(done.attempts_list[0]).toMatchObject({ status: 'completed', worker_id: 'demo_worker_1' });
      const delivery = (await engine.getWebhookDeliveries()).find((d) => (d.payload as any).data?.jobId === job.id);
      expect(delivery).toMatchObject({ event: 'job.completed', status_code: 200 });
    });
  });

  describe('sample traffic', () => {
    const billingProfile = async (e: DemoEngine, windowMinutes: number) => {
      const billing = (await e.getQueues()).find((q) => q.name === DEMO_HISTORY.queue)!;
      return e.getQueueProfile(billing.id, windowMinutes);
    };
    const minutesBefore = (at: number, minutes: number) => new Date(at - minutes * 60_000).toISOString();

    it('makes the renewal burst the busiest minute of the last hour', async () => {
      const hour = await billingProfile(engine, 60);
      expect(hour.busiest_minute_jobs).toBe(22);
      expect(hour.busiest_minute_start).toBe(minutesBefore(T0, 41));
      expect(hour.arrivals_per_minute.slice(60 - 42, 60 - 39)).toEqual([9, 22, 14]);
      expect(hour.jobs_per_minute).toBeGreaterThan(0.5);
      expect(hour.failed_run_share).toBeGreaterThan(0);
    });

    it('makes the nightly billing run the busiest minute of the day', async () => {
      const day = await billingProfile(engine, 1440);
      expect(day.busiest_minute_jobs).toBe(31);
      expect(day.busiest_minute_start).toBe(minutesBefore(T0, 7 * 60 - 1));
      // Every billing job falls inside the day.
      const billing = (await engine.getQueues()).find((q) => q.name === DEMO_HISTORY.queue)!;
      expect(day.jobs_created).toBe((await engine.listJobs({ queue_id: billing.id })).total);
    });

    it('leaves the last minute to the hand-written jobs', async () => {
      const recent = await billingProfile(engine, 15);
      // Only the refund scheduled at start-up arrives in the last minute.
      expect(recent.arrivals_per_minute.at(-1)).toBe(1);
    });

    it('keeps the same shape at a busy hour of the day', async () => {
      const midday = Date.parse('2026-10-02T13:00:00.000Z');
      const busy = new DemoEngine(() => midday);
      const hour = await billingProfile(busy, 60);
      expect(hour.busiest_minute_jobs).toBe(22);
      expect(hour.busiest_minute_start).toBe(minutesBefore(midday, 41));
      const { jobs } = await busy.listJobs({ status: 'dlq' });
      expect(jobs).toHaveLength(2);
      const firstPage = (await busy.listJobs()).jobs.map((j) => j.id);
      expect(firstPage).toEqual(expect.arrayContaining(jobs.map((j) => j.id)));
    });

    it('retries rate-limited charges after the queue backoff', async () => {
      const billing = (await engine.getQueues()).find((q) => q.name === DEMO_HISTORY.queue)!;
      const retried = (await engine.listJobs({ queue_id: billing.id })).jobs.find((j) => j.attempts === 2)!;
      const full = await engine.getJob(retried.id);
      const [first, second] = full.attempts_list;
      expect(full.status).toBe('completed');
      expect(first).toMatchObject({ status: 'failed', error: expect.stringContaining('429') });
      expect(second.status).toBe('completed');
      const gap = Date.parse(second.started_at) - Date.parse(first.finished_at!);
      expect(gap).toBe(billing.backoff_base_sec * 1000);
      expect(Date.parse(second.finished_at!)).toBeLessThan(T0);
    });
  });

  describe('API surface', () => {
    it('measures a queue from its own jobs and runs', async () => {
      const notifications = (await engine.getQueues()).find((q) => q.name === 'notifications')!;
      const before = await engine.getQueueProfile(notifications.id);
      expect(before).toMatchObject({ queue_id: notifications.id, window_minutes: 60 });
      await engine.enqueueJob({ queue_name: 'notifications', name: 'send_welcome_email', payload: { email: 'a@b.co' } });
      run(8);
      const after = await engine.getQueueProfile(notifications.id);
      expect(after.jobs_created).toBe(before.jobs_created + 1);
      expect(after.finished_runs).toBeGreaterThan(before.finished_runs);
      expect(after.avg_run_ms).toBeGreaterThan(0);
      expect(after.busiest_minute_jobs).toBeGreaterThanOrEqual(1);
      expect(after.busiest_minute_jobs).toBeLessThanOrEqual(after.jobs_created);
      expect(Number.isNaN(Date.parse(after.busiest_minute_start ?? ''))).toBe(false);
      await expect(engine.getQueueProfile('missing')).rejects.toThrow('Queue not found');
      await expect(engine.getQueueProfile(notifications.id, 2)).rejects.toThrow(/window_minutes/);
    });

    it('applies the filters and the search', async () => {
      const queues = await engine.getQueues();
      const billing = queues.find((q) => q.name === 'billing-webhooks')!;
      const billingJobs = await engine.listJobs({ queue_id: billing.id });
      expect(billingJobs.total).toBe(578);
      expect(new Set(billingJobs.jobs.map((j) => j.queue_name))).toEqual(new Set(['billing-webhooks']));
      expect(new Set(billingJobs.jobs.map((j) => j.name))).toEqual(new Set(['process_refund', 'reconcile_stripe_charge']));
      expect((await engine.listJobs({ priority: 'high' })).jobs.every((j) => j.priority === 'high')).toBe(true);
      expect((await engine.listJobs({ search: 'WH_TALLINN' })).jobs.map((j) => j.name)).toEqual(['sync_erp_inventory']);
      expect((await engine.listJobs({ status: 'completed', search: 'email' })).total).toBe(3);
      expect((await engine.listJobs({ search: 'job_0001' })).total).toBe(1);
    });

    it('returns attempts only for a single job', async () => {
      const { jobs } = await engine.listJobs({ status: 'dlq' });
      expect(jobs[0]).not.toHaveProperty('attempts_list');
      const full = await engine.getJob(jobs[0].id);
      expect(full.attempts_list).toHaveLength(3);
      await expect(engine.getJob('nope')).rejects.toThrow('Job not found');
    });

    it('enqueues with the queue defaults, priority and delay', async () => {
      const { job, duplicate } = await engine.enqueueJob({ queue_name: 'heavy-reports', name: 'x', priority: 'high', delay_seconds: 30 });
      expect(duplicate).toBe(false);
      expect(job).toMatchObject({ status: 'queued', priority: 'high', max_retries: 2, attempts: 0 });
      expect(Date.parse(job.run_at) - clock).toBe(30_000);
    });

    it('returns the existing job for a repeated idempotency key', async () => {
      const first = await engine.enqueueJob({ queue_name: 'notifications', name: 'a', idempotency_key: 'k1' });
      const second = await engine.enqueueJob({ queue_name: 'notifications', name: 'b', idempotency_key: 'k1' });
      expect(second.duplicate).toBe(true);
      expect(second.job.id).toBe(first.job.id);
      expect((await engine.listJobs()).total).toBe(588);
    });

    it('rejects an unknown queue and a missing name', async () => {
      await expect(engine.enqueueJob({ queue_name: 'ghost', name: 'x' })).rejects.toThrow("Queue 'ghost' does not exist.");
      await expect(engine.enqueueJob({ queue_name: 'notifications', name: '' })).rejects.toThrow('required');
    });

    it('replays a dead letter with one more attempt and refuses other jobs', async () => {
      const [dead] = (await engine.listJobs({ status: 'dlq' })).jobs;
      const replayed = await engine.retryJob(dead.id);
      expect(replayed).toMatchObject({ status: 'queued', error: null, max_retries: 4 });
      const [done] = (await engine.listJobs({ status: 'completed' })).jobs;
      await expect(engine.retryJob(done.id)).rejects.toThrow('Only dead-lettered jobs');
      await expect(engine.retryJob('nope')).rejects.toThrow('not found');
    });

    it('updates queues and validates the values', async () => {
      const queue = (await engine.getQueues())[0];
      expect(await engine.updateQueue(queue.id, { concurrency: 7, max_retries: 4, is_paused: true })).toMatchObject({
        concurrency: 7,
        max_retries: 4,
        is_paused: true,
      });
      await expect(engine.updateQueue(queue.id, { concurrency: 0 })).rejects.toThrow('concurrency');
      await expect(engine.updateQueue(queue.id, { max_retries: 2.5 })).rejects.toThrow('max_retries');
      await expect(engine.updateQueue('nope', {})).rejects.toThrow('Queue not found');
    });

    it('reports metrics with the shared definitions', async () => {
      const m = await engine.getMetrics();
      expect(m).toMatchObject({ total_enqueued: 3, active_processing: 1, dlq_count: 2, completed_today: 247, failed_today: 22 });
      expect(m.avg_duration_ms).toBeGreaterThan(0);
    });

    it('sends test deliveries: the sample sink answers 200, the partner times out', async () => {
      const ok = await engine.triggerTestWebhook('sub_internal', 'job.completed');
      expect(ok).toMatchObject({ status_code: 200, event: 'job.completed' });
      expect(ok.signature).toBe(await hmacSha256(JSON.stringify(ok.payload), 'whsec_flowqueue_sample_secret_99'));
      expect((await engine.triggerTestWebhook('sub_partner', 'job.completed')).status_code).toBe(504);
      await expect(engine.triggerTestWebhook('nope', 'x')).rejects.toThrow('Subscription not found');
      expect((await engine.getWebhookDeliveries())[0].id).toBeDefined();
    });
  });
});

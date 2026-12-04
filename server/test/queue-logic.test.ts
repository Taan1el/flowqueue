import { describe, it, expect } from 'vitest';
import {
  computeBackoffSeconds,
  computeMetrics,
  computeQueueProfile,
  planCapacity,
  planRetrySchedule,
  maxAttemptsAfterReplay,
  priorityToWeight,
  selectClaimable,
  shouldDeadLetter,
  simulatedFailureMessage,
  weightToPriority,
  ClaimJob,
} from '../../shared/queue-logic.js';
import { createDatabase } from '../src/db/database.js';
import { initializeSchema } from '../src/db/schema.js';
import { JobRepository } from '../src/repositories/job.repository.js';
import { MetricsService } from '../src/services/metrics.service.js';

describe('shared queue rules', () => {
  it('maps priorities to weights and back', () => {
    expect(['high', 'normal', 'low'].map((p) => priorityToWeight(p as any))).toEqual([1, 2, 3]);
    expect([1, 2, 3, 9].map(weightToPriority)).toEqual(['high', 'normal', 'low', 'normal']);
  });

  it('doubles the backoff per attempt and adds the jitter', () => {
    expect([1, 2, 3, 4].map((n) => computeBackoffSeconds(5, n))).toEqual([5, 10, 20, 40]);
    expect(computeBackoffSeconds(2, 1, 1)).toBe(3);
    expect(computeBackoffSeconds(0, 1)).toBe(2);
    expect(computeBackoffSeconds(3, 0)).toBe(3);
  });

  it('treats max_retries as the total number of runs', () => {
    expect(shouldDeadLetter(1, 3)).toBe(false);
    expect(shouldDeadLetter(2, 3)).toBe(false);
    expect(shouldDeadLetter(3, 3)).toBe(true);
    expect(shouldDeadLetter(1, 1)).toBe(true);
  });

  it('grants exactly one more run on replay', () => {
    expect(maxAttemptsAfterReplay(3, 3)).toBe(4);
    expect(maxAttemptsAfterReplay(4, 4)).toBe(5);
    expect(maxAttemptsAfterReplay(1, 5)).toBe(5);
  });

  it('detects simulated failures from the payload or the job name', () => {
    expect(simulatedFailureMessage('send', {})).toBeNull();
    expect(simulatedFailureMessage('send', { should_fail: true })).toContain("Task 'send'");
    expect(simulatedFailureMessage('send', { simulate_error: true, error_message: 'boom' })).toBe('boom');
    expect(simulatedFailureMessage('simulate_fail_sync', {})).toContain('simulate_fail_sync');
    expect(simulatedFailureMessage('send', { should_fail: 'true' })).toBeNull();
  });
});

describe('selectClaimable', () => {
  const now = '2026-10-01T12:00:00.000Z';
  const queues = [
    { id: 'a', concurrency: 1, is_paused: false },
    { id: 'b', concurrency: 2, is_paused: false },
    { id: 'p', concurrency: 5, is_paused: true },
  ];
  const job = (id: string, queue_id: string, extra: Partial<ClaimJob> = {}): ClaimJob => ({
    id,
    queue_id,
    status: 'queued',
    priority: 'normal',
    run_at: '2026-10-01T11:00:00.000Z',
    ...extra,
  });

  it('caps each queue before applying the batch limit', () => {
    const jobs = [job('a1', 'a'), job('a2', 'a'), job('b1', 'b'), job('b2', 'b'), job('b3', 'b')];
    expect(selectClaimable(queues, jobs, now, 10).sort()).toEqual(['a1', 'b1', 'b2']);
    expect(selectClaimable(queues, jobs, now, 2)).toHaveLength(2);
    expect(selectClaimable(queues, jobs, now, 0)).toEqual([]);
  });

  it('subtracts running jobs and ignores paused, delayed and unknown-queue jobs', () => {
    const jobs = [
      job('run', 'b', { status: 'processing' }),
      job('b1', 'b'),
      job('b2', 'b'),
      job('later', 'a', { run_at: '2026-10-01T12:00:01.000Z' }),
      job('paused', 'p'),
      job('ghost', 'zzz'),
    ];
    expect(selectClaimable(queues, jobs, now, 10)).toEqual(['b1']);
  });

  it('orders by priority, then due time, then id', () => {
    const jobs = [
      job('n-late', 'b', { run_at: '2026-10-01T11:30:00.000Z' }),
      job('low', 'b', { priority: 'low' }),
      job('high', 'b', { priority: 'high', run_at: '2026-10-01T11:45:00.000Z' }),
      job('n-early', 'b'),
    ];
    expect(selectClaimable([{ id: 'b', concurrency: 10, is_paused: false }], jobs, now, 10)).toEqual([
      'high',
      'n-early',
      'n-late',
      'low',
    ]);
  });

  it('picks the same jobs as the SQL reservation query', () => {
    const db = createDatabase(':memory:');
    initializeSchema(db);
    const repo = new JobRepository(db);
    const created = new Date().toISOString();
    for (const q of queues) {
      db.prepare('INSERT INTO queues (id, name, concurrency, is_paused, created_at) VALUES (?, ?, ?, ?, ?)').run(
        q.id,
        `queue-${q.id}`,
        q.concurrency,
        q.is_paused ? 1 : 0,
        created
      );
    }
    const plan: [string, 'high' | 'normal' | 'low'][] = [
      ['a', 'low'], ['a', 'high'], ['b', 'normal'], ['b', 'high'], ['b', 'low'], ['p', 'high'], ['a', 'normal'], ['b', 'normal'],
    ];
    const ids = plan.map(([queue, priority], i) => {
      const created1 = repo.createJob({ queue_id: queue, name: `j${i}`, priority, payload: {}, max_retries: 3 });
      db.prepare('UPDATE jobs SET run_at = ? WHERE id = ?').run(`2020-01-01T00:00:0${i}.000Z`, created1.id);
      return created1.id;
    });
    db.prepare("UPDATE jobs SET status = 'processing' WHERE id = ?").run(ids[2]);

    const rows = db.prepare('SELECT id, queue_id, status, priority, run_at FROM jobs').all() as any[];
    const claimJobs: ClaimJob[] = rows.map((r) => ({ ...r, priority: weightToPriority(r.priority) }));
    const expected = selectClaimable(queues, claimJobs, new Date().toISOString(), 4);
    const actual = repo.claimEligibleJobs(4).map((j) => j.id);
    expect(actual).toEqual(expected);
    expect(actual.length).toBeGreaterThan(0);
  });
});

describe('computeMetrics', () => {
  it('matches the SQL metrics on the same rows', () => {
    const db = createDatabase(':memory:');
    initializeSchema(db);
    const now = new Date('2026-10-01T12:00:00.000Z');
    const iso = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
    db.prepare('INSERT INTO queues (id, name, created_at) VALUES (?, ?, ?)').run('q', 'work', iso(0));

    const jobs = [
      ['completed', iso(2)],
      ['completed', iso(8)],
      ['completed', iso(60)],
      ['completed', iso(60 * 20)], // yesterday (UTC)
      ['queued', iso(1)],
      ['processing', iso(1)],
      ['dlq', iso(30)],
    ];
    jobs.forEach(([status, updated], i) => {
      db.prepare(
        `INSERT INTO jobs (id, queue_id, name, status, payload, attempts, max_retries, run_at, created_at, updated_at)
         VALUES (?, 'q', 'n', ?, '{}', 1, 3, ?, ?, ?)`
      ).run(`j${i}`, status, updated, updated, updated);
    });
    const attempts = [
      ['j0', 'completed', 100, iso(2)],
      ['j1', 'completed', 301, iso(8)],
      ['j2', 'failed', null, iso(60)],
      ['j3', 'failed', null, iso(60 * 20)],
      ['j6', 'failed', null, iso(30)],
    ];
    attempts.forEach(([jobId, status, duration, finished], i) => {
      db.prepare(
        `INSERT INTO job_attempts (id, job_id, attempt_number, status, worker_id, started_at, finished_at, duration_ms)
         VALUES (?, ?, 1, ?, 'w', ?, ?, ?)`
      ).run(`a${i}`, jobId, status, finished, finished, duration);
    });

    const fromSql = new MetricsService(db).getMetrics(now);
    const rows = db.prepare('SELECT status, updated_at FROM jobs').all() as any[];
    const attemptRows = db.prepare('SELECT status, duration_ms, started_at, finished_at FROM job_attempts').all() as any[];
    const fromShared = computeMetrics(rows, attemptRows, now);

    expect(fromShared).toEqual(fromSql);
    expect(fromSql).toEqual({
      total_enqueued: 1,
      active_processing: 1,
      completed_today: 3,
      failed_today: 2,
      dlq_count: 1,
      avg_duration_ms: 201,
      throughput_per_minute: 0.2,
    });
  });

  it('returns zeros for an empty system', () => {
    expect(computeMetrics([], [], new Date())).toEqual({
      total_enqueued: 0,
      active_processing: 0,
      completed_today: 0,
      failed_today: 0,
      dlq_count: 0,
      avg_duration_ms: 0,
      throughput_per_minute: 0,
    });
  });
});

describe('retry and capacity planner', () => {
  const base = {
    arrivalsPerMinute: 60,
    runSeconds: 2,
    failureRate: 0.1,
    maxRuns: 3,
    concurrency: 5,
    leaseSeconds: 60,
    pollMs: 1000,
    batchSize: 5,
  };

  it('lists the waits the worker uses until the job is dead-lettered', () => {
    const steps = planRetrySchedule(4, 5, 1);
    expect(steps.map((s) => [s.failedRun, s.nextRun, s.waitMinSec, s.waitMaxSec])).toEqual([
      [1, 2, 5, 6],
      [2, 3, 10, 11],
      [3, 4, 20, 21],
      [4, null, 0, 0],
    ]);
    expect(steps.map((s) => s.elapsedMinSec)).toEqual([6, 17, 38, 39]);
    expect(steps[3].elapsedMaxSec).toBe(42);
  });

  it('matches computeBackoffSeconds for every retry', () => {
    planRetrySchedule(6, 3).forEach((step) => {
      if (step.nextRun === null) return;
      expect(step.waitMinSec).toBe(computeBackoffSeconds(3, step.failedRun, 0));
      expect(step.waitMaxSec).toBe(computeBackoffSeconds(3, step.failedRun, 1));
    });
  });

  it('dead-letters after the only run when a queue allows one run', () => {
    expect(planRetrySchedule(1, 2, 4)).toEqual([
      { failedRun: 1, nextRun: null, waitMinSec: 0, waitMaxSec: 0, elapsedMinSec: 4, elapsedMaxSec: 4 },
    ]);
  });

  it('counts the extra runs that failures add', () => {
    const plan = planCapacity(base);
    expect(plan.expectedRunsPerJob).toBeCloseTo(1.11, 10);
    expect(plan.deadLetterShare).toBeCloseTo(0.001, 10);
    expect(plan.runsPerMinute).toBeCloseTo(66.6, 10);
    expect(plan.busySlots).toBeCloseTo(2.22, 10);
    expect(plan.utilization).toBeCloseTo(0.444, 10);
    expect(plan.capacityFor80).toBe(3);
    expect(plan.deadLettersPerHour).toBeCloseTo(3.6, 10);
    expect(plan.pollStartsPerMinute).toBe(300);
    expect(plan.warnings).toEqual([]);
  });

  it('handles no failures and failures on every run', () => {
    expect(planCapacity({ ...base, failureRate: 0 }).expectedRunsPerJob).toBe(1);
    expect(planCapacity({ ...base, failureRate: 0 }).deadLetterShare).toBe(0);
    const always = planCapacity({ ...base, failureRate: 1 });
    expect(always.expectedRunsPerJob).toBe(3);
    expect(always.deadLetterShare).toBe(1);
  });

  it('keeps an exact 80% fit at that capacity', () => {
    expect(planCapacity({ ...base, failureRate: 0, arrivalsPerMinute: 120 }).capacityFor80).toBe(5);
  });

  it('warns about overload, lease expiry, the slot limit and the poll rate', () => {
    expect(planCapacity({ ...base, arrivalsPerMinute: 200 }).warnings[0]).toMatch(/grows without limit/);
    expect(planCapacity({ ...base, arrivalsPerMinute: 120 }).warnings[0]).toMatch(/above 80%/);
    expect(planCapacity({ ...base, runSeconds: 60 }).warnings.join(' ')).toMatch(/lease/);
    expect(planCapacity({ ...base, runSeconds: 120, leaseSeconds: 600 }).warnings.join(' ')).toMatch(/at most 100 slots/);
    expect(planCapacity({ ...base, arrivalsPerMinute: 400, runSeconds: 0.1 }).warnings.join(' ')).toMatch(/poll settings/);
  });

  it('rejects values the queue cannot hold', () => {
    expect(() => planCapacity({ ...base, maxRuns: 0 })).toThrow('Runs per job must be a whole number from 1 to 20.');
    expect(() => planCapacity({ ...base, concurrency: 2.5 })).toThrow(/Capacity/);
    expect(() => planCapacity({ ...base, failureRate: 1.5 })).toThrow(/Failure rate/);
    expect(() => planCapacity({ ...base, runSeconds: Number.NaN })).toThrow(/Run time/);
  });
});

describe('computeQueueProfile', () => {
  const now = new Date('2026-11-28T12:00:00.000Z');
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();

  it('counts arrivals and finished runs inside the window only', () => {
    const jobs = [{ created_at: at(1) }, { created_at: at(30) }, { created_at: at(60) }, { created_at: at(61) }];
    const attempts = [
      { status: 'completed', started_at: at(2), finished_at: at(1), duration_ms: 1000 },
      { status: 'failed', started_at: at(10), finished_at: at(9), duration_ms: 3000 },
      { status: 'failed', started_at: at(70), finished_at: at(65), duration_ms: 9000 },
      { status: 'processing', started_at: at(1), finished_at: null, duration_ms: null },
      { status: 'completed', started_at: at(5), finished_at: null, duration_ms: null },
    ];
    expect(computeQueueProfile('q', jobs, attempts, now)).toEqual({
      queue_id: 'q',
      window_minutes: 60,
      measured_at: now.toISOString(),
      jobs_created: 3,
      jobs_per_minute: 0.05,
      busiest_minute_jobs: 1,
      busiest_minute_start: at(60),
      // Oldest first: the job at the window start joins the first minute, 30 minutes ago the 30th, 1 minute ago the 59th.
      arrivals_per_minute: Array.from({ length: 60 }, (_, i) => (i === 0 || i === 29 || i === 58 ? 1 : 0)),
      finished_runs: 3,
      failed_runs: 1,
      failed_run_share: 0.3333,
      avg_run_ms: 2000,
    });
  });

  it('leaves the share and run time empty when nothing finished', () => {
    const profile = computeQueueProfile('q', [{ created_at: at(3) }], [], now, 5);
    expect(profile).toMatchObject({ jobs_created: 1, jobs_per_minute: 0.2, finished_runs: 0, failed_run_share: null, avg_run_ms: null });
  });

  it('keeps a slow day above zero jobs per minute', () => {
    const jobs = [at(30), at(600), at(1200)].map((created_at) => ({ created_at }));
    expect(computeQueueProfile('q', jobs, [], now, 1440)).toMatchObject({ jobs_created: 3, jobs_per_minute: 0.0021 });
    expect(computeQueueProfile('q', [{ created_at: at(5) }], [], now, 1440).jobs_per_minute).toBe(0.0007);
  });

  it('finds the busiest minute counted back from now', () => {
    const seconds = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
    // Three jobs between 120 s and 179.999 s ago share minute 2; 59 s and 60 s ago fall in minutes 0 and 1.
    const jobs = [seconds(59), seconds(60), seconds(120), seconds(150), seconds(179.999), seconds(600)];
    const profile = computeQueueProfile('q', jobs.map((created_at) => ({ created_at })), [], now, 10);
    expect(profile).toMatchObject({ jobs_created: 6, jobs_per_minute: 0.6, busiest_minute_jobs: 3, busiest_minute_start: at(3) });
    // Oldest first, so minute 2 back from now is the third entry from the end.
    expect(profile.arrivals_per_minute).toEqual([1, 0, 0, 0, 0, 0, 0, 3, 1, 1]);
  });

  it('returns one arrival count per minute of the window', () => {
    for (const minutes of [5, 60, 1440]) {
      const profile = computeQueueProfile('q', [], [], now, minutes);
      expect(profile.arrivals_per_minute).toHaveLength(minutes);
      expect(profile.arrivals_per_minute.every((n) => n === 0)).toBe(true);
    }
    const day = computeQueueProfile('q', [at(30), at(600), at(600.5), at(1200)].map((created_at) => ({ created_at })), [], now, 1440);
    expect(day.arrivals_per_minute.reduce((a, b) => a + b, 0)).toBe(day.jobs_created);
    expect(Math.max(...day.arrivals_per_minute)).toBe(day.busiest_minute_jobs);
  });

  it('picks the earliest minute on a tie and leaves the start empty when nothing arrived', () => {
    const tie = computeQueueProfile('q', [{ created_at: at(0.5) }, { created_at: at(4.5) }], [], now, 5);
    expect(tie).toMatchObject({ busiest_minute_jobs: 1, busiest_minute_start: at(5) });
    expect(computeQueueProfile('q', [], [], now)).toMatchObject({ busiest_minute_jobs: 0, busiest_minute_start: null });
  });

  it('reports a queue whose runs all fail', () => {
    const attempts = [1, 2, 3].map((m) => ({ status: 'failed', started_at: at(m), finished_at: at(m), duration_ms: 500 }));
    expect(computeQueueProfile('q', [], attempts, now)).toMatchObject({ finished_runs: 3, failed_runs: 3, failed_run_share: 1, avg_run_ms: 500 });
  });

  it('ignores events after now and rejects windows it does not support', () => {
    const future = [{ status: 'completed', started_at: at(-2), finished_at: at(-1), duration_ms: 100 }];
    expect(computeQueueProfile('q', [{ created_at: at(-1) }], future, now)).toMatchObject({ jobs_created: 0, finished_runs: 0 });
    expect(() => computeQueueProfile('q', [], [], now, 4)).toThrow('window_minutes must be a whole number from 5 to 1440');
    expect(() => computeQueueProfile('q', [], [], now, 1441)).toThrow(RangeError);
    expect(() => computeQueueProfile('q', [], [], now, 7.5)).toThrow(RangeError);
  });
});

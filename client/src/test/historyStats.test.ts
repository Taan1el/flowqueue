import { describe, expect, it } from 'vitest';
import { buildQueueHistory, busiestWindowStart, deadShare, failedRunShare, historyProfile, historyWindows, percentile, plannerQueue, spanMinutes, type JobRowInput } from '../local/historyStats.js';
import { describeHistory } from '../local/historyText.js';
import { MINUTE0, T0, fixtureHistory } from './historyFixture.js';

describe('percentile', () => {
  it('takes the smallest value with at least p percent at or below it', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile([5], 99)).toBe(5);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([], 50)).toBe(0);
  });
});

describe('measured stats for the synthetic fixture', () => {
  const history = fixtureHistory();

  it('measures arrivals per minute and the peak', () => {
    expect(history.jobs).toBe(20);
    expect(history.arrivals).toEqual([[MINUTE0, 2], [MINUTE0 + 1, 5], [MINUTE0 + 2, 1], [MINUTE0 + 4, 4], [MINUTE0 + 5, 8]]);
    expect(spanMinutes(history)).toBe(6);
    expect(history.avgPerMinute).toBeCloseTo(20 / 6, 10);
    expect(history.peakPerMinute).toBe(8);
    expect(history.peakMinute).toBe(MINUTE0 + 5);
  });

  it('measures run time percentiles, mean and spread', () => {
    expect(history.duration).toMatchObject({ count: 20, minMs: 100, maxMs: 2000, meanMs: 1050, p50Ms: 1000, p95Ms: 1900, p99Ms: 2000 });
    // The standard deviation of 100, 200 ... 2000 is 100 * sqrt((20 * 20 - 1) / 12).
    expect(history.duration?.stdMs).toBeCloseTo(100 * Math.sqrt(399 / 12), 6);
  });

  it('measures the failure rate and the attempts distribution', () => {
    expect(history.statuses).toEqual({ ok: 17, failed: 1, dead: 2 });
    expect(history.attempts).toEqual([[1, 14], [2, 3], [3, 3]]);
    // 14 + 3 * 2 + 3 + 2 * 3 = 29 runs, of which 3 + 3 + 6 = 12 failed.
    expect(history.runs).toEqual({ total: 29, failed: 12 });
    expect(failedRunShare(history)).toBeCloseTo(12 / 29, 10);
    expect(deadShare(history)).toBe(0.1);
  });

  it('measures the wait of jobs that ran once', () => {
    expect(history.wait).toEqual({ count: 14, p50Ms: 7000, p95Ms: 14000 });
  });

  it('keeps no rows, only totals and tables', () => {
    expect(Object.keys(history).sort()).toEqual([
      'arrivals', 'arrivalsByHand', 'attempts', 'avgPerMinute', 'duration', 'file', 'firstMinute', 'jobs', 'lastMinute', 'name',
      'peakMinute', 'peakPerMinute', 'priorities', 'runs', 'source', 'statuses', 'wait',
    ]);
  });
});

/** Jobs of 1 second, enqueued at the given minutes after the start. */
function jobsAt(minutes: number[]): JobRowInput[] {
  return minutes.map((minute) => ({ enqueuedMs: T0 + minute * 60_000, startedMs: T0 + minute * 60_000, finishedMs: T0 + minute * 60_000 + 1000, status: 'ok', attempts: 1 }));
}

describe('profile windows', () => {
  // Two quiet minutes, a burst of 7 jobs in the 2 minutes from minute 300, and a lone job at minute 2000.
  const history = buildQueueHistory({ name: 'q', file: 'jobs.csv', rows: jobsAt([0, 10, 300, 300, 300, 300, 301, 301, 301, 2000]) });

  it('picks the busiest window, the earliest on a tie', () => {
    expect(busiestWindowStart(history, 60)).toBe(MINUTE0 + 300);
    // The first 1440 minutes hold the two early jobs as well as the burst.
    expect(busiestWindowStart(history, 1440)).toBe(MINUTE0);
    expect(busiestWindowStart(buildQueueHistory({ name: 'q', file: 'f', rows: jobsAt([5, 100, 200]) }), 10)).toBe(MINUTE0 + 5);
  });

  it('builds the busiest hour with its own arrivals and peak', () => {
    const profile = historyProfile(history, 60);
    expect(profile).toMatchObject({ window_minutes: 60, jobs_created: 7, busiest_minute_jobs: 4, finished_runs: 10, failed_runs: 0, avg_run_ms: 1000 });
    expect(profile.jobs_per_minute).toBe(0.1167);
    expect(profile.arrivals_per_minute).toHaveLength(60);
    expect(profile.arrivals_per_minute.slice(0, 3)).toEqual([4, 3, 0]);
    expect(profile.busiest_minute_start).toBe(new Date((MINUTE0 + 300) * 60_000).toISOString());
    expect(profile.measured_at).toBe(new Date((MINUTE0 + 360) * 60_000).toISOString());
  });

  it('builds the whole history with its average and without a per-minute series', () => {
    const profile = historyProfile(history, 0);
    expect(profile.window_minutes).toBe(2001);
    expect(profile.jobs_created).toBe(10);
    expect(profile.jobs_per_minute).toBe(0.005);
    expect(profile.busiest_minute_jobs).toBe(4);
    expect(profile.arrivals_per_minute).toEqual([]);
  });

  it('cuts a window to the span of a short file', () => {
    const short = buildQueueHistory({ name: 'q', file: 'jobs.csv', rows: jobsAt([0, 0, 1, 3]) });
    const profile = historyProfile(short, 60);
    expect(profile.window_minutes).toBe(4);
    expect(profile.jobs_per_minute).toBe(1);
    expect(describeHistory(short, profile, 60)).toBe(
      'Measured from jobs.csv over the busiest hour (all 4 minutes of the file): 4 jobs (1 per minute, busiest minute 2 jobs). Run time and failed runs cover all 4 jobs: median run 1 s, 95th percentile 1 s, 0% of runs failed.'
    );
  });

  it('offers a whole-file window only for a durations file', () => {
    expect(historyWindows(history).map((w) => w.minutes)).toEqual([60, 1440, 0]);
    const durations = buildQueueHistory({ name: 'mail', file: 'runs.txt', durations: [100, 200, 300], perMinute: 6, peakPerMinute: 20 });
    expect(historyWindows(durations)).toEqual([{ minutes: 0, label: 'Whole file' }]);
    expect(historyProfile(durations, 0)).toMatchObject({ jobs_created: 3, jobs_per_minute: 6, busiest_minute_jobs: 20, busiest_minute_start: null, avg_run_ms: 200, failed_run_share: null });
    const noRate = buildQueueHistory({ name: 'mail', file: 'runs.txt', durations: [100] });
    expect(historyProfile(noRate, 0).jobs_created).toBe(0);
  });

  it('gives the planner a queue with the limit the file implies', () => {
    expect(plannerQueue(fixtureHistory())).toMatchObject({ name: 'orders', concurrency: 5, max_retries: 3, backoff_base_sec: 2 });
    const many = buildQueueHistory({ name: 'q', file: 'f', rows: jobsAt([0]).map((row) => ({ ...row, status: 'dead' as const, attempts: 6 })) });
    expect(plannerQueue(many).max_retries).toBe(6);
  });
});

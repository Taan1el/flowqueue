import type { QueueProfile } from '../../../shared/types.js';
import type { QueueWithStats } from '../services/index.js';

/** One job row that passed validation. */
export interface JobRowInput {
  enqueuedMs: number;
  startedMs: number;
  finishedMs: number;
  status: 'ok' | 'failed' | 'dead';
  attempts: number;
  priority?: 'high' | 'normal' | 'low';
}

export interface DurationStats {
  count: number;
  meanMs: number;
  stdMs: number;
  minMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

/**
 * What an import measured for one queue. Only totals and tables are kept, never
 * the rows, so a workspace stays small however long the file was.
 */
export interface QueueHistory {
  name: string;
  source: 'jobs' | 'durations';
  /** Name of the file the numbers came from. */
  file: string;
  /** Rows read for this queue (job rows, or duration lines). */
  jobs: number;
  statuses: { ok: number; failed: number; dead: number } | null;
  priorities: { high: number; normal: number; low: number } | null;
  /** Epoch minutes (UTC) of the first and last enqueue; null when the file has no enqueue times. */
  firstMinute: number | null;
  lastMinute: number | null;
  /** Jobs enqueued in each minute that had any: [epoch minute, jobs], oldest first. */
  arrivals: [number, number][];
  /** Jobs per minute over the span from the first to the last enqueue. Typed by hand for a durations file. */
  avgPerMinute: number;
  /** Jobs in the busiest minute (the earliest on a tie), and that minute. Typed by hand for a durations file. */
  peakPerMinute: number;
  peakMinute: number | null;
  /** True when the arrival figures were typed in, not measured. */
  arrivalsByHand: boolean;
  /** Length of a run: finished_at minus started_at of the last run of each job. */
  duration: DurationStats | null;
  /** Runs counted from attempts: every attempt of a job is a run, and every run but the last of an ok job failed. */
  runs: { total: number; failed: number } | null;
  /** Jobs by number of attempts: [attempts, jobs], fewest attempts first. */
  attempts: [number, number][] | null;
  /** Time from enqueue to start, for jobs that ran once (later runs also wait out a backoff). */
  wait: { count: number; p50Ms: number; p95Ms: number } | null;
}

/** Nearest-rank percentile of an ascending list: the smallest value with at least p percent at or below it. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length - 1e-9));
  return sorted[Math.min(sorted.length, rank) - 1];
}

function durationStats(values: number[]): DurationStats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const value of sorted) sum += value;
  const mean = sum / sorted.length;
  let squares = 0;
  for (const value of sorted) squares += (value - mean) ** 2;
  return {
    count: sorted.length,
    meanMs: mean,
    stdMs: Math.sqrt(squares / sorted.length),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
  };
}

interface BuildInput {
  name: string;
  file: string;
  rows?: JobRowInput[];
  durations?: number[];
  perMinute?: number | null;
  peakPerMinute?: number | null;
}

const toMinute = (ms: number) => Math.floor(ms / 60_000);

/** Measures one queue from its job rows, or from a list of durations and arrival figures typed by hand. */
export function buildQueueHistory(input: BuildInput): QueueHistory {
  if (!input.rows) {
    const durations = input.durations ?? [];
    return {
      name: input.name,
      source: 'durations',
      file: input.file,
      jobs: durations.length,
      statuses: null,
      priorities: null,
      firstMinute: null,
      lastMinute: null,
      arrivals: [],
      avgPerMinute: input.perMinute ?? 0,
      peakPerMinute: input.peakPerMinute ?? 0,
      peakMinute: null,
      arrivalsByHand: input.perMinute != null || input.peakPerMinute != null,
      duration: durationStats(durations),
      runs: null,
      attempts: null,
      wait: null,
    };
  }

  const perMinute = new Map<number, number>();
  const durations: number[] = [];
  const waits: number[] = [];
  const attempts = new Map<number, number>();
  const statuses = { ok: 0, failed: 0, dead: 0 };
  const priorities = { high: 0, normal: 0, low: 0 };
  let prioritySeen = false;
  let totalRuns = 0;
  let failedRuns = 0;
  for (const row of input.rows) {
    const minute = toMinute(row.enqueuedMs);
    perMinute.set(minute, (perMinute.get(minute) ?? 0) + 1);
    durations.push(row.finishedMs - row.startedMs);
    attempts.set(row.attempts, (attempts.get(row.attempts) ?? 0) + 1);
    statuses[row.status] += 1;
    totalRuns += row.attempts;
    failedRuns += row.attempts - (row.status === 'ok' ? 1 : 0);
    if (row.attempts === 1) waits.push(row.startedMs - row.enqueuedMs);
    if (row.priority) {
      priorities[row.priority] += 1;
      prioritySeen = true;
    }
  }
  const arrivals = [...perMinute.entries()].sort((a, b) => a[0] - b[0]);
  const first = arrivals[0][0];
  const last = arrivals[arrivals.length - 1][0];
  let peak = arrivals[0];
  for (const entry of arrivals) if (entry[1] > peak[1]) peak = entry;
  const sortedWaits = waits.sort((a, b) => a - b);

  return {
    name: input.name,
    source: 'jobs',
    file: input.file,
    jobs: input.rows.length,
    statuses,
    priorities: prioritySeen ? priorities : null,
    firstMinute: first,
    lastMinute: last,
    arrivals,
    avgPerMinute: input.rows.length / (last - first + 1),
    peakPerMinute: peak[1],
    peakMinute: peak[0],
    arrivalsByHand: false,
    duration: durationStats(durations),
    runs: { total: totalRuns, failed: failedRuns },
    attempts: [...attempts.entries()].sort((a, b) => a[0] - b[0]),
    wait: sortedWaits.length > 0 ? { count: sortedWaits.length, p50Ms: percentile(sortedWaits, 50), p95Ms: percentile(sortedWaits, 95) } : null,
  };
}

/** Failed runs divided by runs, or null when the file has no attempts. */
export function failedRunShare(history: QueueHistory): number | null {
  return history.runs && history.runs.total > 0 ? history.runs.failed / history.runs.total : null;
}

/** Share of jobs that ended dead, or null when the file has no statuses. */
export function deadShare(history: QueueHistory): number | null {
  return history.statuses && history.jobs > 0 ? history.statuses.dead / history.jobs : null;
}

/** Whole minutes from the first to the last enqueue, both included; 0 when the file has no enqueue times. */
export function spanMinutes(history: QueueHistory): number {
  return history.firstMinute === null || history.lastMinute === null ? 0 : history.lastMinute - history.firstMinute + 1;
}

/** Start minute of the window of `size` minutes that holds the most jobs (the earliest on a tie). */
export function busiestWindowStart(history: QueueHistory, size: number): number {
  const { arrivals } = history;
  if (arrivals.length === 0) return 0;
  let best = arrivals[0][0];
  let bestJobs = -1;
  let sum = 0;
  let tail = 0;
  for (let head = 0; head < arrivals.length; head += 1) {
    sum += arrivals[head][1];
    while (arrivals[head][0] - arrivals[tail][0] >= size) {
      sum -= arrivals[tail][1];
      tail += 1;
    }
    // The window that ends at this minute starts at the earliest minute that still fits.
    const start = arrivals[tail][0];
    if (sum > bestJobs) {
      bestJobs = sum;
      best = start;
    }
  }
  return best;
}

/** Jobs enqueued in each minute of [start, start + size), oldest first. */
export function arrivalsInWindow(history: QueueHistory, start: number, size: number): number[] {
  const out = new Array<number>(size).fill(0);
  for (const [minute, jobs] of history.arrivals) {
    if (minute >= start && minute < start + size) out[minute - start] = jobs;
  }
  return out;
}

/** Window choices the planner offers for an imported queue. A window of 0 minutes means the whole history. */
export function historyWindows(history: QueueHistory): { minutes: number; label: string }[] {
  if (history.source === 'durations') return [{ minutes: 0, label: 'Whole file' }];
  return [
    { minutes: 60, label: 'Busiest hour' },
    { minutes: 1440, label: 'Busiest day' },
    { minutes: 0, label: 'Whole history' },
  ];
}

/**
 * A planner profile for an imported queue. A busiest hour or day is the window
 * of that length with the most jobs, cut to the span of the file when the file
 * is shorter. Run time and failed runs always cover the whole file.
 */
export function historyProfile(history: QueueHistory, windowMinutes: number): QueueProfile {
  const stats = history.duration;
  const base = {
    queue_id: history.name,
    finished_runs: history.runs?.total ?? stats?.count ?? 0,
    failed_runs: history.runs?.failed ?? 0,
    failed_run_share: failedRunShare(history),
    avg_run_ms: stats ? Math.round(stats.meanMs) : null,
  };
  const span = spanMinutes(history);
  const hasArrivals = history.arrivals.length > 0;

  if (!hasArrivals || windowMinutes === 0) {
    return {
      ...base,
      window_minutes: span,
      measured_at: new Date(((history.lastMinute ?? -1) + 1) * 60_000).toISOString(),
      jobs_created: history.avgPerMinute > 0 ? history.jobs : 0,
      jobs_per_minute: Math.round(history.avgPerMinute * 10_000) / 10_000,
      busiest_minute_jobs: history.peakPerMinute,
      busiest_minute_start: history.peakMinute === null ? null : new Date(history.peakMinute * 60_000).toISOString(),
      arrivals_per_minute: [],
    };
  }

  const size = Math.max(1, Math.min(windowMinutes, span));
  const start = busiestWindowStart(history, size);
  const series = arrivalsInWindow(history, start, size);
  const jobs = series.reduce((sum, n) => sum + n, 0);
  // The earliest minute wins a tie.
  let busiest = -1;
  for (let i = 0; i < series.length; i += 1) if (series[i] > 0 && (busiest === -1 || series[i] > series[busiest])) busiest = i;
  const peakJobs = busiest === -1 ? 0 : series[busiest];
  return {
    ...base,
    window_minutes: size,
    measured_at: new Date((start + size) * 60_000).toISOString(),
    jobs_created: jobs,
    jobs_per_minute: Math.round((jobs / size) * 10_000) / 10_000,
    busiest_minute_jobs: peakJobs,
    busiest_minute_start: peakJobs > 0 ? new Date((start + busiest) * 60_000).toISOString() : null,
    arrivals_per_minute: series,
  };
}

/** The queue the planner is given for an imported queue: sample numbers for the settings a file cannot know. */
export function plannerQueue(history: QueueHistory): QueueWithStats {
  const attempts = history.attempts;
  const mostAttempts = attempts && attempts.length > 0 ? attempts[attempts.length - 1][0] : 0;
  return {
    id: history.name,
    name: history.name,
    concurrency: 5,
    // Three runs is the queue default; a file that shows more runs per job than that sets the limit.
    max_retries: Math.min(20, Math.max(3, mostAttempts)),
    backoff_base_sec: 2,
    is_paused: false,
    created_at: new Date(0).toISOString(),
    active_jobs: 0,
    queued_jobs: 0,
    dlq_jobs: 0,
  };
}

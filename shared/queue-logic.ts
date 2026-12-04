import type { Job, JobPriority, QueueMetrics, QueueProfile } from './types.js';
import { PRIORITY_WEIGHTS } from './types.js';

// Pure queue rules shared by the Express server and the in-browser demo.
// Nothing here touches a database, a clock or a random source: callers pass
// those in, which keeps both sides identical and easy to test.

export function priorityToWeight(priority: JobPriority): number {
  return PRIORITY_WEIGHTS[priority] ?? PRIORITY_WEIGHTS.normal;
}

export function weightToPriority(weight: number): JobPriority {
  if (weight === PRIORITY_WEIGHTS.high) return 'high';
  if (weight === PRIORITY_WEIGHTS.low) return 'low';
  return 'normal';
}

/**
 * Seconds to wait before the next try: base * 2^(attempt - 1) plus the jitter
 * the caller picked (the worker passes a whole number from 0 to 1).
 */
export function computeBackoffSeconds(baseSec: number, attemptNumber: number, jitterSec = 0): number {
  const base = baseSec > 0 ? baseSec : 2;
  return Math.floor(base * Math.pow(2, Math.max(attemptNumber, 1) - 1)) + jitterSec;
}

/**
 * `max_retries` is the total number of runs a job may use. After that many
 * failed runs it moves to the dead letters instead of being retried.
 */
export function shouldDeadLetter(attemptNumber: number, maxRetries: number): boolean {
  return attemptNumber >= maxRetries;
}

/**
 * Replaying a dead-lettered job grants exactly one more run. If that run
 * fails too, the job returns to the dead letters.
 */
export function maxAttemptsAfterReplay(attempts: number, maxRetries: number): number {
  return Math.max(maxRetries, attempts + 1);
}

/**
 * The built-in handlers fail on purpose when a payload asks for it or the job
 * name contains `simulate_fail`. Returns the error message, or null.
 */
export function simulatedFailureMessage(name: string, payload: Record<string, unknown>): string | null {
  if (payload.should_fail === true || payload.simulate_error === true || name.includes('simulate_fail')) {
    return typeof payload.error_message === 'string' && payload.error_message
      ? payload.error_message
      : `Task '${name}' encountered unrecoverable downstream error`;
  }
  return null;
}

export interface ClaimQueue {
  id: string;
  concurrency: number;
  is_paused: boolean;
}

export interface ClaimJob {
  id: string;
  queue_id: string;
  status: string;
  priority: JobPriority;
  run_at: string;
}

/**
 * Chooses which queued jobs a worker may reserve right now. Each queue offers
 * only `concurrency - processing` slots; the jobs inside a queue are ranked by
 * priority, due time and id, and the surviving candidates are ordered the same
 * way across queues before the batch limit is applied.
 */
export function selectClaimable(queues: ClaimQueue[], jobs: ClaimJob[], nowIso: string, limit: number): string[] {
  const queueById = new Map(queues.map((q) => [q.id, q]));
  const active = new Map<string, number>();
  for (const job of jobs) {
    if (job.status === 'processing') active.set(job.queue_id, (active.get(job.queue_id) ?? 0) + 1);
  }

  const order = (a: ClaimJob, b: ClaimJob) =>
    priorityToWeight(a.priority) - priorityToWeight(b.priority) ||
    (a.run_at < b.run_at ? -1 : a.run_at > b.run_at ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const perQueue = new Map<string, ClaimJob[]>();
  for (const job of jobs) {
    const queue = queueById.get(job.queue_id);
    if (!queue || queue.is_paused || job.status !== 'queued' || job.run_at > nowIso) continue;
    const list = perQueue.get(job.queue_id) ?? [];
    list.push(job);
    perQueue.set(job.queue_id, list);
  }

  const candidates: ClaimJob[] = [];
  for (const [queueId, list] of perQueue) {
    const slots = queueById.get(queueId)!.concurrency - (active.get(queueId) ?? 0);
    if (slots <= 0) continue;
    candidates.push(...list.sort(order).slice(0, slots));
  }

  return candidates
    .sort(order)
    .slice(0, Math.max(limit, 0))
    .map((job) => job.id);
}

export interface MetricsAttempt {
  status: string;
  duration_ms?: number | null;
}

/**
 * Dashboard numbers. "Today" means since 00:00 UTC of the day containing
 * `now`; throughput is jobs completed in the last ten minutes divided by ten.
 */
export function computeMetrics(
  jobs: Pick<Job, 'status' | 'updated_at'>[],
  attempts: (MetricsAttempt & { finished_at?: string | null; started_at: string })[],
  now: Date
): QueueMetrics {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000).toISOString();

  let queued = 0;
  let processing = 0;
  let completedToday = 0;
  let dlq = 0;
  let recentlyCompleted = 0;
  for (const job of jobs) {
    if (job.status === 'queued') queued += 1;
    if (job.status === 'processing') processing += 1;
    if (job.status === 'dlq') dlq += 1;
    if (job.status === 'completed') {
      if (job.updated_at >= dayStart) completedToday += 1;
      if (job.updated_at >= tenMinutesAgo) recentlyCompleted += 1;
    }
  }

  let failedToday = 0;
  let durationSum = 0;
  let durationCount = 0;
  for (const attempt of attempts) {
    if (attempt.status === 'failed' && (attempt.finished_at ?? attempt.started_at) >= dayStart) failedToday += 1;
    if (attempt.status === 'completed' && typeof attempt.duration_ms === 'number') {
      durationSum += attempt.duration_ms;
      durationCount += 1;
    }
  }

  return {
    total_enqueued: queued,
    active_processing: processing,
    completed_today: completedToday,
    failed_today: failedToday,
    dlq_count: dlq,
    avg_duration_ms: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
    throughput_per_minute: Math.round((recentlyCompleted / 10) * 10) / 10,
  };
}

export interface RetryStep {
  /** The run that failed, counted from 1. */
  failedRun: number;
  /** The run that follows, or null when this failure moves the job to the dead letters. */
  nextRun: number | null;
  /** Wait before the next run; the worker adds 0 or 1 second of jitter. */
  waitMinSec: number;
  waitMaxSec: number;
  /** Seconds from the first start until the next run starts (or the job is dead-lettered). */
  elapsedMinSec: number;
  elapsedMaxSec: number;
}

/**
 * The retry timeline of a job that fails every run, with the same backoff as
 * the worker. Each run is assumed to take `runSeconds` before it fails.
 */
export function planRetrySchedule(maxRuns: number, backoffBaseSec: number, runSeconds = 0): RetryStep[] {
  const steps: RetryStep[] = [];
  let elapsedMin = 0;
  let elapsedMax = 0;
  for (let run = 1; run <= maxRuns; run += 1) {
    elapsedMin += runSeconds;
    elapsedMax += runSeconds;
    if (shouldDeadLetter(run, maxRuns)) {
      steps.push({ failedRun: run, nextRun: null, waitMinSec: 0, waitMaxSec: 0, elapsedMinSec: elapsedMin, elapsedMaxSec: elapsedMax });
      break;
    }
    const waitMin = computeBackoffSeconds(backoffBaseSec, run, 0);
    const waitMax = computeBackoffSeconds(backoffBaseSec, run, 1);
    elapsedMin += waitMin;
    elapsedMax += waitMax;
    steps.push({ failedRun: run, nextRun: run + 1, waitMinSec: waitMin, waitMaxSec: waitMax, elapsedMinSec: elapsedMin, elapsedMaxSec: elapsedMax });
  }
  return steps;
}

export interface CapacityInput {
  arrivalsPerMinute: number;
  runSeconds: number;
  /** Chance that one run fails, from 0 to 1, assumed independent per run. */
  failureRate: number;
  maxRuns: number;
  concurrency: number;
  leaseSeconds: number;
  /** Worker poll interval and the most jobs one poll reserves across all queues. */
  pollMs: number;
  batchSize: number;
}

export interface CapacityPlan {
  expectedRunsPerJob: number;
  deadLetterShare: number;
  runsPerMinute: number;
  deadLettersPerHour: number;
  /** Average slots in use (arrival rate of runs times run length). */
  busySlots: number;
  utilization: number;
  /** Smallest capacity that keeps average use at or under 80%. */
  capacityFor80: number;
  /** Most runs the worker can start per minute with its poll settings. */
  pollStartsPerMinute: number;
  warnings: string[];
}

export const CAPACITY_LIMITS = {
  maxRuns: 20,
  maxConcurrency: 100,
  maxArrivalsPerMinute: 1_000_000,
  maxRunSeconds: 86_400,
};

function checkNumber(value: number, field: string, min: number, max: number, whole = false): void {
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    throw new RangeError(`${field} must be ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}.`);
  }
}

/**
 * Steady-state sizing for one queue. Averages only: bursts, slow starts and
 * retries that bunch together need headroom above these numbers.
 */
export function planCapacity(input: CapacityInput): CapacityPlan {
  checkNumber(input.arrivalsPerMinute, 'Jobs per minute', 0, CAPACITY_LIMITS.maxArrivalsPerMinute);
  checkNumber(input.runSeconds, 'Run time', 0.001, CAPACITY_LIMITS.maxRunSeconds);
  checkNumber(input.failureRate, 'Failure rate', 0, 1);
  checkNumber(input.maxRuns, 'Runs per job', 1, CAPACITY_LIMITS.maxRuns, true);
  checkNumber(input.concurrency, 'Capacity', 1, CAPACITY_LIMITS.maxConcurrency, true);
  checkNumber(input.leaseSeconds, 'Lease', 1, CAPACITY_LIMITS.maxRunSeconds);
  checkNumber(input.pollMs, 'Poll interval', 10, 3_600_000);
  checkNumber(input.batchSize, 'Batch size', 1, 10_000, true);

  const p = input.failureRate;
  const runs = input.maxRuns;
  const expectedRunsPerJob = p === 1 ? runs : (1 - Math.pow(p, runs)) / (1 - p);
  const deadLetterShare = Math.pow(p, runs);
  const runsPerMinute = input.arrivalsPerMinute * expectedRunsPerJob;
  const busySlots = (runsPerMinute * input.runSeconds) / 60;
  const utilization = busySlots / input.concurrency;
  const capacityFor80 = Math.max(1, Math.ceil(busySlots / 0.8 - 1e-9));
  const pollStartsPerMinute = (input.batchSize * 60_000) / input.pollMs;
  const deadLettersPerHour = input.arrivalsPerMinute * 60 * deadLetterShare;

  const warnings: string[] = [];
  if (utilization >= 1) {
    warnings.push('Runs arrive faster than this capacity can finish them, so the queue grows without limit.');
  } else if (utilization > 0.8) {
    warnings.push('Average use is above 80%, so short bursts will wait in the queue.');
  }
  if (capacityFor80 > CAPACITY_LIMITS.maxConcurrency) {
    warnings.push(`One queue allows at most ${CAPACITY_LIMITS.maxConcurrency} slots. Split the work across queues or shorten the runs.`);
  }
  if (input.runSeconds >= input.leaseSeconds) {
    warnings.push('Runs take as long as the lease or longer. A poll will take the job back while it runs and count a failed attempt.');
  }
  if (runsPerMinute > pollStartsPerMinute) {
    warnings.push('The worker cannot start runs this fast with its poll settings. Raise the batch size or poll more often.');
  }

  return {
    expectedRunsPerJob,
    deadLetterShare,
    runsPerMinute,
    deadLettersPerHour,
    busySlots,
    utilization,
    capacityFor80,
    pollStartsPerMinute,
    warnings,
  };
}

export const PROFILE_WINDOW = { defaultMinutes: 60, minMinutes: 5, maxMinutes: 1440 };

export interface ProfileAttempt {
  status: string;
  started_at: string;
  finished_at?: string | null;
  duration_ms?: number | null;
}

/**
 * What one queue did in the `windowMinutes` before `now`: arrivals by
 * created_at (in total and in the busiest minute), and finished runs (completed
 * or failed) by finished_at. Runs still processing are left out. Callers pass
 * only the queue's own jobs and attempts.
 */
export function computeQueueProfile(
  queueId: string,
  jobs: Pick<Job, 'created_at'>[],
  attempts: ProfileAttempt[],
  now: Date,
  windowMinutes: number = PROFILE_WINDOW.defaultMinutes
): QueueProfile {
  if (
    !Number.isInteger(windowMinutes) ||
    windowMinutes < PROFILE_WINDOW.minMinutes ||
    windowMinutes > PROFILE_WINDOW.maxMinutes
  ) {
    throw new RangeError(
      `window_minutes must be a whole number from ${PROFILE_WINDOW.minMinutes} to ${PROFILE_WINDOW.maxMinutes}`
    );
  }
  const since = new Date(now.getTime() - windowMinutes * 60 * 1000).toISOString();
  const until = now.toISOString();
  const inWindow = (at: string | null | undefined) => typeof at === 'string' && at >= since && at <= until;

  const nowMs = now.getTime();
  const perMinute = new Array<number>(windowMinutes).fill(0);
  let jobsCreated = 0;
  for (const job of jobs) {
    if (!inWindow(job.created_at)) continue;
    jobsCreated += 1;
    // Minute 0 is the last 60 seconds; a job exactly at the window start joins the oldest minute.
    const minute = Math.min(windowMinutes - 1, Math.floor((nowMs - Date.parse(job.created_at)) / 60_000));
    if (minute >= 0) perMinute[minute] += 1;
  }
  let busiest = -1;
  for (let minute = windowMinutes - 1; minute >= 0; minute -= 1) {
    if (perMinute[minute] > 0 && (busiest === -1 || perMinute[minute] > perMinute[busiest])) busiest = minute;
  }

  let finished = 0;
  let failed = 0;
  let durationSum = 0;
  let durationCount = 0;
  for (const attempt of attempts) {
    if (attempt.status !== 'completed' && attempt.status !== 'failed') continue;
    if (!inWindow(attempt.finished_at ?? attempt.started_at)) continue;
    finished += 1;
    if (attempt.status === 'failed') failed += 1;
    if (typeof attempt.duration_ms === 'number' && Number.isFinite(attempt.duration_ms) && attempt.duration_ms >= 0) {
      durationSum += attempt.duration_ms;
      durationCount += 1;
    }
  }

  return {
    queue_id: queueId,
    window_minutes: windowMinutes,
    measured_at: until,
    jobs_created: jobsCreated,
    // Four decimals, so a few jobs over a day (3 in 1440 minutes is 0.0021) do not round to zero.
    jobs_per_minute: Math.round((jobsCreated / windowMinutes) * 10_000) / 10_000,
    busiest_minute_jobs: busiest === -1 ? 0 : perMinute[busiest],
    busiest_minute_start: busiest === -1 ? null : new Date(nowMs - (busiest + 1) * 60_000).toISOString(),
    // perMinute counts back from now; the response reads forward in time.
    arrivals_per_minute: [...perMinute].reverse(),
    finished_runs: finished,
    failed_runs: failed,
    failed_run_share: finished > 0 ? Math.round((failed / finished) * 10000) / 10000 : null,
    avg_run_ms: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
  };
}

import { CAPACITY_LIMITS, planRetrySchedule } from '../../../shared/queue-logic.js';
import type { RetryStep } from '../../../shared/queue-logic.js';
import { arrivalsInWindow, busiestWindowStart, spanMinutes, type QueueHistory } from './historyStats.js';

// Sizing answers for one queue, from numbers an import measured. Everything here is
// a pure function of its arguments, so the same history and settings always give
// the same recommendation.

/** Share of jobs allowed to wait longer than the target. */
export const WAIT_QUANTILE = 0.95;

export interface WaitEstimate {
  /** Average share of slots busy. */
  utilization: number;
  /** Chance that a run finds every slot busy and has to wait (Erlang C). */
  waitProbability: number;
  meanWaitSec: number;
  /** Wait that 95% of runs stay under. */
  p95WaitSec: number;
}

/**
 * Chance that a run arrives to find all `servers` busy, with `offered` slots of
 * work arriving on average (runs per second times seconds per run). Needs
 * offered below servers. Built up from the Erlang B recursion, which stays
 * stable for large server counts.
 */
export function erlangC(servers: number, offered: number): number {
  if (offered <= 0) return 0;
  let blocking = 1;
  for (let k = 1; k <= servers; k += 1) blocking = (offered * blocking) / (k + offered * blocking);
  const utilization = offered / servers;
  return blocking / (1 - utilization * (1 - blocking));
}

/**
 * Waiting time of a queue with `servers` slots when `runsPerMinute` runs arrive
 * and each takes `meanRunSec` on average with a squared coefficient of variation
 * `cv2`. Erlang C for the chance of waiting, scaled by (1 + cv2) / 2 for the
 * spread of the run times (the Allen-Cunneen approximation). It is an estimate:
 * it assumes arrivals at random and a steady rate, so it is the right size of
 * answer, not an exact one. Returns null when the runs arrive faster than the
 * slots finish them, since the wait then has no limit.
 */
export function estimateWait(servers: number, runsPerMinute: number, meanRunSec: number, cv2: number): WaitEstimate | null {
  const offered = (runsPerMinute * meanRunSec) / 60;
  if (offered >= servers) return null;
  const spread = (1 + Math.max(0, cv2)) / 2;
  const probability = erlangC(servers, offered);
  const drain = servers / meanRunSec - runsPerMinute / 60;
  const meanWait = drain > 0 && probability > 0 ? (probability / drain) * spread : 0;
  const tail = probability > 1 - WAIT_QUANTILE && drain > 0 ? (Math.log(probability / (1 - WAIT_QUANTILE)) * spread) / drain : 0;
  return { utilization: offered / servers, waitProbability: probability, meanWaitSec: meanWait, p95WaitSec: tail };
}

/** Fewest slots for which the 95th percentile wait stays at or under the target; null above the per-queue limit. */
export function slotsForWait(
  runsPerMinute: number,
  meanRunSec: number,
  cv2: number,
  targetWaitSec: number,
  limit = CAPACITY_LIMITS.maxConcurrency
): { slots: number; estimate: WaitEstimate } | null {
  const offered = (runsPerMinute * meanRunSec) / 60;
  for (let slots = Math.max(1, Math.floor(offered) + 1); slots <= limit; slots += 1) {
    const estimate = estimateWait(slots, runsPerMinute, meanRunSec, cv2);
    if (estimate && estimate.p95WaitSec <= targetWaitSec) return { slots, estimate };
  }
  return null;
}

export interface BacklogCurve {
  /** Jobs waiting at the end of each minute. */
  backlog: number[];
  arrivals: number[];
  /** Jobs the slots can start per minute (all runs, retries included, take the mean run time). */
  jobsPerMinute: number;
  peakJobs: number;
  /** Index of the first minute with the peak backlog, or -1 when there is never a backlog. */
  peakMinute: number;
  /** Minutes that end with jobs waiting. */
  minutesWithBacklog: number;
  /** Seconds a job that arrives at the peak waits for its start: the backlog divided by the start rate. */
  peakWaitSec: number;
  endJobs: number;
}

/**
 * A backlog over a list of minutes: what is left from the minute before, plus the
 * jobs that arrived, less what the slots can start in a minute.
 */
export function backlogCurve(arrivals: number[], slots: number, runsPerJob: number, meanRunSec: number): BacklogCurve {
  const jobsPerMinute = (slots * 60) / meanRunSec / runsPerJob;
  const backlog: number[] = [];
  let waiting = 0;
  let peak = 0;
  let peakMinute = -1;
  let busy = 0;
  for (let minute = 0; minute < arrivals.length; minute += 1) {
    waiting = Math.max(0, waiting + arrivals[minute] - jobsPerMinute);
    backlog.push(waiting);
    if (waiting > 1e-9) busy += 1;
    if (waiting > peak + 1e-9) {
      peak = waiting;
      peakMinute = minute;
    }
  }
  return {
    backlog,
    arrivals,
    jobsPerMinute,
    peakJobs: peak,
    peakMinute,
    minutesWithBacklog: busy,
    peakWaitSec: (peak / jobsPerMinute) * 60,
    endJobs: waiting,
  };
}

/** The busiest 24 hours of a history, minute by minute. A durations file has no times, so it gets a flat day at `flatRate`. */
export function daySeries(history: QueueHistory, flatRate: number): { startMinute: number | null; arrivals: number[] } {
  if (history.arrivals.length === 0) return { startMinute: null, arrivals: new Array<number>(1440).fill(flatRate) };
  const size = Math.max(1, Math.min(1440, spanMinutes(history)));
  const start = busiestWindowStart(history, size);
  const series = arrivalsInWindow(history, start, size);
  while (series.length < 1440) series.push(0);
  return { startMinute: start, arrivals: series };
}

export interface DrainEstimate {
  burstJobs: number;
  jobsPerMinute: number;
  steadyPerMinute: number;
  /** Minutes until the burst is gone while steady traffic goes on; null when the slots never catch up. */
  drainMinutes: number | null;
}

/** Time for a burst of jobs arriving at once to clear, with the steady arrival rate going on behind it. */
export function drainTime(burstJobs: number, steadyPerMinute: number, slots: number, runsPerJob: number, meanRunSec: number): DrainEstimate {
  const jobsPerMinute = (slots * 60) / meanRunSec / runsPerJob;
  const net = jobsPerMinute - steadyPerMinute;
  return { burstJobs, jobsPerMinute, steadyPerMinute, drainMinutes: net > 1e-9 ? burstJobs / net : null };
}

export interface RetryTimeline {
  /** Which run time the row assumes. */
  basis: string;
  runSec: number;
  steps: RetryStep[];
  /** Seconds from the first start until a job that fails every run is dead-lettered. */
  deadLetterMinSec: number;
  deadLetterMaxSec: number;
}

export interface PlanInputs {
  /** Average jobs per minute and the jobs in the busiest minute (the same as the average when there is no burst). */
  arrivalsPerMinute: number;
  peakPerMinute: number;
  /** Mean run time, in seconds, used for sizing. */
  runSeconds: number;
  /** Chance that one run fails, from 0 to 1. */
  failureRate: number;
  maxRuns: number;
  backoffSec: number;
  /** The slots to test: the backlog and drain answers are for this many. */
  slots: number;
  targetWaitSec: number;
  burstJobs: number;
}

export interface Recommendations {
  inputs: PlanInputs;
  runsPerJob: number;
  /** Squared coefficient of variation of the run time measured in the file. */
  runTimeCv2: number;
  /** Slots for the 95th percentile wait to stay under the target at the busiest minute; null when more than the queue limit are needed. */
  slotsAtPeak: number | null;
  waitAtPeakWithSlotsAtPeak: WaitEstimate | null;
  /** The wait at the busiest minute with the slots being tested; null when they cannot keep up. */
  waitAtPeakWithTestedSlots: WaitEstimate | null;
  backlog: {
    startMinute: number | null;
    jobsPerMinute: number;
    peakJobs: number;
    peakMinuteOfDay: number | null;
    minutesWithBacklog: number;
    peakWaitSec: number;
    endJobs: number;
    /** Most jobs waiting in each hour of the day, rounded to one decimal. */
    hourlyPeak: number[];
  };
  drain: DrainEstimate;
  retry: RetryTimeline[];
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** Squared coefficient of variation of the measured run time (0 when there is nothing to vary). */
export function runTimeCv2(history: QueueHistory): number {
  const stats = history.duration;
  return stats && stats.meanMs > 0 ? (stats.stdMs / stats.meanMs) ** 2 : 0;
}

export function backlogFor(history: QueueHistory, inputs: PlanInputs, runsPerJob: number): { day: ReturnType<typeof daySeries>; curve: BacklogCurve } {
  const day = daySeries(history, inputs.arrivalsPerMinute);
  return { day, curve: backlogCurve(day.arrivals, inputs.slots, runsPerJob, inputs.runSeconds) };
}

export function retryTimelines(history: QueueHistory, inputs: PlanInputs): RetryTimeline[] {
  const stats = history.duration;
  const rows: { basis: string; runSec: number }[] = stats
    ? [
        { basis: 'median run', runSec: stats.p50Ms / 1000 },
        { basis: '95th percentile run', runSec: stats.p95Ms / 1000 },
      ]
    : [{ basis: 'run time set above', runSec: inputs.runSeconds }];
  return rows.map(({ basis, runSec }) => {
    // Rounded to the millisecond, so a sum such as 1.9 + 4 + 1.9 does not export as 7.800000000000001.
    const steps = planRetrySchedule(inputs.maxRuns, inputs.backoffSec, runSec).map((step) => ({
      ...step,
      elapsedMinSec: round3(step.elapsedMinSec),
      elapsedMaxSec: round3(step.elapsedMaxSec),
    }));
    const last = steps[steps.length - 1];
    return { basis, runSec: round3(runSec), steps, deadLetterMinSec: last.elapsedMinSec, deadLetterMaxSec: last.elapsedMaxSec };
  });
}

/**
 * Every answer the planner gives for an imported queue: slots for the wait target at
 * the busiest minute, the backlog over the busiest day, the drain time after a burst
 * and the time until a job that keeps failing is dead-lettered.
 */
export function computeRecommendations(history: QueueHistory, inputs: PlanInputs): Recommendations {
  const p = inputs.failureRate;
  const runsPerJob = p === 1 ? inputs.maxRuns : (1 - Math.pow(p, inputs.maxRuns)) / (1 - p);
  const cv2 = runTimeCv2(history);
  const peakRuns = Math.max(inputs.peakPerMinute, inputs.arrivalsPerMinute) * runsPerJob;
  const needed = slotsForWait(peakRuns, inputs.runSeconds, cv2, inputs.targetWaitSec);
  const { day, curve } = backlogFor(history, inputs, runsPerJob);

  const hourlyPeak: number[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    hourlyPeak.push(round1(Math.max(...curve.backlog.slice(hour * 60, hour * 60 + 60))));
  }
  return {
    inputs,
    runsPerJob,
    runTimeCv2: cv2,
    slotsAtPeak: needed ? needed.slots : null,
    waitAtPeakWithSlotsAtPeak: needed ? needed.estimate : null,
    waitAtPeakWithTestedSlots: estimateWait(inputs.slots, peakRuns, inputs.runSeconds, cv2),
    backlog: {
      startMinute: day.startMinute,
      jobsPerMinute: curve.jobsPerMinute,
      peakJobs: round1(curve.peakJobs),
      peakMinuteOfDay: curve.peakMinute === -1 ? null : curve.peakMinute,
      minutesWithBacklog: curve.minutesWithBacklog,
      peakWaitSec: curve.peakWaitSec,
      endJobs: round1(curve.endJobs),
      hourlyPeak,
    },
    drain: drainTime(inputs.burstJobs, inputs.arrivalsPerMinute, inputs.slots, runsPerJob, inputs.runSeconds),
    retry: retryTimelines(history, inputs),
  };
}

/** The backlog over the day as CSV: one row per minute, with the jobs that arrived and the jobs left waiting. */
export function backlogCsv(history: QueueHistory, inputs: PlanInputs, runsPerJob: number): string {
  const { day, curve } = backlogFor(history, inputs, runsPerJob);
  const lines = ['minute_of_day,start_time,jobs_arrived,jobs_waiting'];
  for (let minute = 0; minute < curve.backlog.length; minute += 1) {
    const time = day.startMinute === null ? '' : new Date((day.startMinute + minute) * 60_000).toISOString();
    lines.push([minute, time, curve.arrivals[minute], Math.round(curve.backlog[minute] * 100) / 100].join(','));
  }
  return `${lines.join('\n')}\n`;
}

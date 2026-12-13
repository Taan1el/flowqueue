import { describe, expect, it } from 'vitest';
import {
  backlogCsv,
  backlogCurve,
  computeRecommendations,
  daySeries,
  drainTime,
  erlangC,
  estimateWait,
  slotsForWait,
  type PlanInputs,
} from '../local/historyPlan.js';
import { buildQueueHistory } from '../local/historyStats.js';
import { MINUTE0, fixtureHistory } from './historyFixture.js';

describe('waiting estimates', () => {
  it('matches known Erlang C values', () => {
    expect(erlangC(1, 0.5)).toBeCloseTo(0.5, 12);
    expect(erlangC(2, 1)).toBeCloseTo(1 / 3, 12);
    expect(erlangC(10, 0)).toBe(0);
    // Textbook value for 10 slots and 8 erlangs of work.
    expect(erlangC(10, 8)).toBeCloseTo(0.409, 3);
  });

  it('estimates the wait for slots that keep up and refuses slots that do not', () => {
    // One slot, 30 runs a minute of 1 second: 50% busy, runs of one length (cv2 = 0).
    const estimate = estimateWait(1, 30, 1, 0)!;
    expect(estimate.utilization).toBeCloseTo(0.5, 12);
    expect(estimate.waitProbability).toBeCloseTo(0.5, 12);
    // M/D/1 mean wait is rho / (2 * mu * (1 - rho)) = 0.5 s.
    expect(estimate.meanWaitSec).toBeCloseTo(0.5, 12);
    expect(estimate.p95WaitSec).toBeCloseTo(Math.log(0.5 / 0.05) * 0.5 / 0.5, 12);
    expect(estimateWait(1, 60, 1, 0)).toBeNull();
    expect(estimateWait(2, 60, 1, 0)).not.toBeNull();
  });

  it('says almost no run waits when the chance of waiting is under 5%', () => {
    expect(estimateWait(10, 30, 1, 1)!.p95WaitSec).toBe(0);
  });

  it('finds the fewest slots for a target and the limit when none do', () => {
    // 8 runs a minute of 20 s is 2.67 slots of work.
    const found = slotsForWait(8, 20, 0.3, 10)!;
    expect(found.slots).toBe(5);
    expect(found.estimate.p95WaitSec).toBeLessThanOrEqual(10);
    expect(estimateWait(found.slots - 1, 8, 20, 0.3)!.p95WaitSec).toBeGreaterThan(10);
    expect(estimateWait(2, 8, 20, 0.3)).toBeNull();
    expect(slotsForWait(100, 600, 1, 1)).toBeNull();
    expect(slotsForWait(0, 1, 0, 0)!.slots).toBe(1);
  });
});

describe('backlog and drain', () => {
  it('carries the backlog from minute to minute and never goes below zero', () => {
    const curve = backlogCurve([10, 0, 0, 3], 4, 1, 60);
    // 4 slots of 60 s runs start 4 jobs a minute.
    expect(curve.jobsPerMinute).toBe(4);
    expect(curve.backlog).toEqual([6, 2, 0, 0]);
    expect(curve).toMatchObject({ peakJobs: 6, peakMinute: 0, minutesWithBacklog: 2, endJobs: 0, peakWaitSec: 90 });
    expect(backlogCurve([1, 1], 4, 1, 60)).toMatchObject({ peakJobs: 0, peakMinute: -1, minutesWithBacklog: 0 });
  });

  it('counts a retry as another run when it sets the start rate', () => {
    expect(backlogCurve([0], 6, 1.5, 30).jobsPerMinute).toBe(8);
  });

  it('drains a burst at the rate the slots outpace steady traffic, or never', () => {
    expect(drainTime(40, 1, 5, 1, 60).drainMinutes).toBe(10);
    expect(drainTime(40, 5, 5, 1, 60).drainMinutes).toBeNull();
    expect(drainTime(0, 1, 5, 1, 60).drainMinutes).toBe(0);
  });

  it('takes the busiest day from the history, or a flat day for a durations file', () => {
    const day = daySeries(fixtureHistory(), 99);
    expect(day.startMinute).toBe(MINUTE0);
    expect(day.arrivals).toHaveLength(1440);
    expect(day.arrivals.slice(0, 7)).toEqual([2, 5, 1, 0, 4, 8, 0]);
    const flat = daySeries(buildQueueHistory({ name: 'q', file: 'f', durations: [1] }), 3);
    expect(flat.startMinute).toBeNull();
    expect(new Set(flat.arrivals)).toEqual(new Set([3]));
  });
});

// Settings a person might type in: slow 20 s runs, so 8 jobs in the busiest minute need real capacity.
const INPUTS: PlanInputs = {
  arrivalsPerMinute: 20 / 6,
  peakPerMinute: 8,
  runSeconds: 20,
  failureRate: 12 / 29,
  maxRuns: 3,
  backoffSec: 2,
  slots: 2,
  targetWaitSec: 10,
  burstJobs: 40,
};

describe('recommendations for the synthetic fixture', () => {
  const rec = computeRecommendations(fixtureHistory(), INPUTS);

  it('sizes the slots for the wait target at the busiest minute', () => {
    expect(rec.runsPerJob).toBeCloseTo(1.585018, 6);
    expect(rec.runTimeCv2).toBeCloseTo(0.301587, 6);
    // 8 jobs a minute with retries is 12.7 runs a minute of 20 s: 4.23 slots of work.
    expect(rec.slotsAtPeak).toBe(7);
    expect(rec.waitAtPeakWithSlotsAtPeak!.waitProbability).toBeCloseTo(0.169342, 6);
    expect(rec.waitAtPeakWithSlotsAtPeak!.meanWaitSec).toBeCloseTo(0.794775, 5);
    expect(rec.waitAtPeakWithSlotsAtPeak!.p95WaitSec).toBeCloseTo(5.725358, 5);
    // Two slots cannot keep up with that minute.
    expect(rec.waitAtPeakWithTestedSlots).toBeNull();
  });

  it('replays the busiest day against the tested slots', () => {
    expect(rec.backlog.jobsPerMinute).toBeCloseTo(3.7854, 3);
    expect(rec.backlog).toMatchObject({ startMinute: MINUTE0, peakMinuteOfDay: 5, minutesWithBacklog: 4, endJobs: 0, peakJobs: 4.4 });
    expect(rec.backlog.peakWaitSec).toBeCloseTo(70.2, 0);
    expect(rec.backlog.hourlyPeak).toHaveLength(24);
    expect(rec.backlog.hourlyPeak[0]).toBe(4.4);
    expect(rec.backlog.hourlyPeak.slice(1).every((n) => n === 0)).toBe(true);
  });

  it('times a burst and the retry timeline', () => {
    expect(rec.drain.drainMinutes).toBeCloseTo(40 / (3.78544 - 20 / 6), 1);
    expect(rec.retry.map((r) => [r.basis, r.runSec, r.deadLetterMinSec, r.deadLetterMaxSec])).toEqual([
      ['median run', 1, 9, 11],
      ['95th percentile run', 1.9, 11.7, 13.7],
    ]);
    // Waits follow the repo's backoff: 2 s then 4 s, plus 0 or 1 s of jitter.
    expect(rec.retry[0].steps.map((s) => [s.waitMinSec, s.waitMaxSec])).toEqual([[2, 3], [4, 5], [0, 0]]);
  });

  it('is a pure function of its inputs', () => {
    expect(computeRecommendations(fixtureHistory(), INPUTS)).toEqual(rec);
  });

  it('gives the same answer in the exported CSV as in the recommendations', () => {
    const lines = backlogCsv(fixtureHistory(), INPUTS, rec.runsPerJob).trim().split('\n');
    expect(lines).toHaveLength(1441);
    expect(lines[0]).toBe('minute_of_day,start_time,jobs_arrived,jobs_waiting');
    expect(lines[6].split(',')).toEqual(['5', new Date((MINUTE0 + 5) * 60_000).toISOString(), '8', '4.43']);
  });
});

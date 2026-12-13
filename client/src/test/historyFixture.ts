import { JOB_HEADER, readJobHistory } from '../local/historyFile.js';
import type { QueueHistory } from '../local/historyStats.js';

/** Start of the synthetic history: a Monday morning in UTC. */
export const T0 = Date.UTC(2026, 2, 2, 10, 0, 0);
export const MINUTE0 = T0 / 60_000;

/**
 * Twenty jobs on one queue, made so the measured numbers can be worked out by hand.
 * Job i (1 to 20) takes 100 * i ms. Jobs 1 to 14 succeed on the first run after
 * waiting i seconds; jobs 15 to 17 succeed on the second run; job 18 failed after 3
 * runs; jobs 19 and 20 are dead after 3. Arrivals by minute from the start:
 * 2, 5, 1, 0, 4, 8, so the busiest minute is the sixth (8 jobs).
 */
export function fixtureRows(queue = 'orders'): string[] {
  const minuteOf = [0, 0, 1, 1, 1, 1, 1, 2, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5];
  const rows: string[] = [JOB_HEADER.join(',')];
  for (let i = 1; i <= 20; i += 1) {
    const enqueued = T0 + minuteOf[i - 1] * 60_000 + i * 1000;
    const attempts = i <= 14 ? 1 : i <= 17 ? 2 : 3;
    const status = i <= 17 ? 'ok' : i === 18 ? 'failed' : 'dead';
    const waited = i <= 14 ? i * 1000 : 60_000 + i * 1000;
    const started = enqueued + waited;
    rows.push([`job-${i}`, queue, new Date(enqueued).toISOString(), new Date(started).toISOString(), started + i * 100, status, attempts].map((v, k) => (k === 4 ? new Date(v as number).toISOString() : v)).join(','));
  }
  return rows;
}

export function fixtureHistory(queue = 'orders'): QueueHistory {
  const result = readJobHistory(fixtureRows(queue).join('\r\n'), 'jobs.csv');
  if (!result.ok) throw new Error(result.message);
  return result.queues[0];
}

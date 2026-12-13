import type { QueueProfile } from '../../../shared/types.js';
import { formatCount } from '../utils/pluralize.js';
import { failedRunShare, type QueueHistory } from './historyStats.js';

/** A number to at most `digits` decimals, without trailing zeros. */
export function trimNumber(value: number, digits: number): string {
  const text = value.toFixed(digits);
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

export const secondsText = (ms: number) => `${trimNumber(ms / 1000, ms < 1000 ? 3 : 2)} s`;

export const percentText = (share: number) => (share === 0 ? '0%' : share < 0.0001 ? '< 0.01%' : `${trimNumber(share * 100, 2)}%`);

function windowName(minutes: number, size: number): string {
  if (minutes === 0) return 'the whole history';
  const base = minutes === 60 ? 'the busiest hour' : minutes === 1440 ? 'the busiest day' : `the busiest ${formatCount(minutes, 'minute')}`;
  return size < minutes ? `${base} (all ${formatCount(size, 'minute')} of the file)` : base;
}

/** One sentence that says what an import measured, for the line above the planner's traffic fields. */
export function describeHistory(history: QueueHistory, profile: QueueProfile, windowMinutes: number): string {
  const stats = history.duration;
  const runs: string[] = [];
  if (stats) {
    runs.push(`median run ${secondsText(stats.p50Ms)}, 95th percentile ${secondsText(stats.p95Ms)}`);
    const failed = failedRunShare(history);
    if (failed !== null) runs.push(`${percentText(failed)} of runs failed`);
  }
  const tail = runs.length > 0 ? ` Run time and failed runs cover all ${formatCount(history.jobs, history.source === 'jobs' ? 'job' : 'duration')}: ${runs.join(', ')}.` : '';
  if (history.source === 'durations') {
    const rate = history.arrivalsByHand && history.avgPerMinute > 0
      ? `${trimNumber(history.avgPerMinute, 4)} jobs per minute as entered${history.peakPerMinute > history.avgPerMinute ? `, ${trimNumber(history.peakPerMinute, 4)} in the busiest minute` : ''}`
      : 'no jobs per minute were entered, so traffic below uses an example value';
    return `Read from ${history.file}: ${formatCount(history.jobs, 'duration')}; ${rate}.${tail}`;
  }
  const busiest = profile.busiest_minute_jobs > 0 ? `, busiest minute ${formatCount(profile.busiest_minute_jobs, 'job')}` : '';
  return `Measured from ${history.file} over ${windowName(windowMinutes, profile.window_minutes)}: ${formatCount(profile.jobs_created, 'job')} (${trimNumber(profile.jobs_per_minute, 4)} per minute${busiest}).${tail}`;
}


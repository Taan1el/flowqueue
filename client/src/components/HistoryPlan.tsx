import React, { useId } from 'react';
import { TriangleAlert } from 'lucide-react';
import { CAPACITY_LIMITS } from '../../../shared/queue-logic.js';
import { backlogFor, computeRecommendations, type PlanInputs, type Recommendations } from '../local/historyPlan.js';
import type { QueueHistory } from '../local/historyStats.js';
import { formatSeconds, formatSecondsRange } from '../utils/format.js';
import { formatCount } from '../utils/pluralize.js';
import { clock } from './ArrivalsChart.js';
import type { PlanContext } from './Planner.js';

/** Settings the sections add to the planner's own fields. */
export interface HistorySettings {
  targetWaitSec: string;
  burstJobs: string;
}

const trim = (value: number, digits: number) => {
  const text = value.toFixed(digits);
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
};

/** The inputs the sections need, or a message saying which setting cannot be used. */
export function historyInputs(context: PlanContext, settings: HistorySettings): PlanInputs | string {
  const target = Number(settings.targetWaitSec);
  if (settings.targetWaitSec.trim() === '' || !Number.isFinite(target) || target < 0 || target > 86_400) {
    return 'Wait target (s) must be a number from 0 to 86400.';
  }
  const burst = Number(settings.burstJobs);
  if (settings.burstJobs.trim() === '' || !Number.isFinite(burst) || burst < 0 || burst > 1_000_000) {
    return 'Burst size (jobs) must be a number from 0 to 1000000.';
  }
  return {
    arrivalsPerMinute: context.arrivalsPerMinute,
    peakPerMinute: Math.max(context.arrivalsPerMinute, context.burst ?? 0),
    runSeconds: context.runSeconds,
    failureRate: context.failureRate,
    maxRuns: context.maxRuns,
    backoffSec: context.backoffSec,
    slots: context.slots,
    targetWaitSec: target,
    burstJobs: burst,
  };
}

/** The recommendations for the planner's fields as typed, or the message for a setting that cannot be used. */
export function historyRecommendations(history: QueueHistory, context: PlanContext, settings: HistorySettings): Recommendations | string {
  const inputs = historyInputs(context, settings);
  return typeof inputs === 'string' ? inputs : computeRecommendations(history, inputs);
}

function waitText(estimate: Recommendations['waitAtPeakWithTestedSlots'], target: number): string {
  if (!estimate) return 'Runs arrive faster than these slots finish them, so the wait keeps growing';
  const p95 = estimate.p95WaitSec;
  const spoken = p95 <= 0 ? 'almost no run waits' : `95% of runs wait under ${formatSeconds(p95)}`;
  return `${spoken}, average ${formatSeconds(estimate.meanWaitSec)}, ${p95 <= target ? 'within' : 'over'} the ${formatSeconds(target)} target`;
}

/** The backlog over the busiest day as a line, with the same numbers listed by hour under it. */
export const BacklogChart: React.FC<{ history: QueueHistory; inputs: PlanInputs; runsPerJob: number; rec: Recommendations }> = ({
  history,
  inputs,
  runsPerJob,
  rec,
}) => {
  const id = useId();
  const { day, curve } = backlogFor(history, inputs, runsPerJob);
  const width = 720;
  const height = 150;
  const top = 8;
  const max = Math.max(1, curve.peakJobs);
  const points = curve.backlog.map((jobs, minute) => `${((minute / (curve.backlog.length - 1)) * width).toFixed(1)},${(top + (height - top) * (1 - jobs / max)).toFixed(1)}`);
  const startMs = day.startMinute === null ? null : day.startMinute * 60_000;
  const summary =
    rec.backlog.peakJobs === 0
      ? 'No backlog builds over the day at this capacity.'
      : `Backlog peaks at ${formatCount(Math.round(rec.backlog.peakJobs), 'job')}${
          startMs === null || rec.backlog.peakMinuteOfDay === null ? '' : ` at ${clock(startMs + rec.backlog.peakMinuteOfDay * 60_000)}`
        }.`;
  return (
    <div className="backlog">
      <svg className="backlog-svg" viewBox={`0 0 ${width} ${height + 18}`} role="img" aria-labelledby={`${id}-title`} preserveAspectRatio="none">
        <title id={`${id}-title`}>{`Jobs waiting over 24 hours with ${formatCount(inputs.slots, 'slot')}. ${summary}`}</title>
        <line className="backlog-base" x1="0" x2={width} y1={height} y2={height} />
        <polyline className="backlog-line" points={points.join(' ')} fill="none" />
        {[0, 6, 12, 18, 24].map((hour) => (
          <text key={hour} className="backlog-tick" x={Math.min(width - 2, Math.max(2, (hour / 24) * width))} y={height + 14} textAnchor={hour === 0 ? 'start' : hour === 24 ? 'end' : 'middle'}>
            {startMs === null ? `+${hour} h` : clock(startMs + hour * 3_600_000)}
          </text>
        ))}
      </svg>
      <p className="backlog-scale">{`Scale: 0 to ${formatCount(Math.ceil(max), 'job')} waiting`}</p>
      <details className="arrivals-details">
        <summary>Most jobs waiting in each hour</summary>
        <div className="table-wrapper" role="region" tabIndex={0} aria-label="Backlog by hour">
          <table className="data-table planner-table">
            <thead>
              <tr>
                <th scope="col">Hour</th>
                <th scope="col">Most jobs waiting</th>
              </tr>
            </thead>
            <tbody>
              {rec.backlog.hourlyPeak.map((jobs, hour) => (
                <tr key={hour}>
                  <td>{startMs === null ? `+${hour} h` : clock(startMs + hour * 3_600_000)}</td>
                  <td className="num">{trim(jobs, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
};

interface SectionsProps {
  history: QueueHistory;
  context: PlanContext;
  settings: HistorySettings;
  onSettings: (next: HistorySettings) => void;
}

/** What an imported history adds to the planner: slots for a wait target, the day's backlog, the burst drain and the retry timeline. */
export const HistoryPlanSections: React.FC<SectionsProps> = ({ history, context, settings, onSettings }) => {
  const rec = historyRecommendations(history, context, settings);
  const attempts = history.attempts;
  const multi = attempts && history.jobs > 0 ? attempts.filter(([n]) => n > 1).reduce((sum, [, jobs]) => sum + jobs, 0) / history.jobs : null;
  const inputs = typeof rec === 'string' ? null : rec.inputs;
  const burstHint = context.burst !== null ? Math.round(context.burst) : null;

  return (
    <div className="history-plan">
      <h4 className="planner-subheading">Wait target, backlog and bursts</h4>
      <p className="section-note">
        Slots come from the busiest minute and the run times in your file, counting retries as extra runs. The backlog replays the
        busiest 24 hours of your history (all of it when the file is shorter) against the Capacity field above.
      </p>
      <div className="planner-grid history-plan-fields">
        <div className="field">
          <label className="field-label" htmlFor="plan-target-wait">Wait target (s)</label>
          <input
            id="plan-target-wait"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={settings.targetWaitSec}
            onChange={(e) => onSettings({ ...settings, targetWaitSec: e.target.value })}
          />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="plan-burst-jobs">Burst size (jobs)</label>
          <input
            id="plan-burst-jobs"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={settings.burstJobs}
            onChange={(e) => onSettings({ ...settings, burstJobs: e.target.value })}
          />
        </div>
      </div>
      {typeof rec === 'string' && <output className="form-feedback is-error">{rec}</output>}
      {typeof rec !== 'string' && inputs && (
        <>
          <dl className="planner-facts">
            <div>
              <dt>{`Slots to keep waits under ${formatSeconds(inputs.targetWaitSec)} at the busiest minute`}</dt>
              <dd>
                {rec.slotsAtPeak === null
                  ? `More than ${CAPACITY_LIMITS.maxConcurrency} slots`
                  : `${formatCount(rec.slotsAtPeak, 'slot')} (${waitText(rec.waitAtPeakWithSlotsAtPeak, inputs.targetWaitSec)})`}
              </dd>
            </div>
            <div>
              <dt>{`Wait at the busiest minute with ${formatCount(inputs.slots, 'slot')}`}</dt>
              <dd>{waitText(rec.waitAtPeakWithTestedSlots, inputs.targetWaitSec)}</dd>
            </div>
            <div>
              <dt>{`Most jobs waiting over the day with ${formatCount(inputs.slots, 'slot')}`}</dt>
              <dd>
                {rec.backlog.peakJobs === 0
                  ? 'None, the slots keep up all day'
                  : `${formatCount(Math.round(rec.backlog.peakJobs), 'job')}, a wait of ${formatSeconds(rec.backlog.peakWaitSec)} for the last of them`}
              </dd>
            </div>
            <div>
              <dt>Minutes with a backlog</dt>
              <dd>{`${formatCount(rec.backlog.minutesWithBacklog, 'minute')} of 1440`}</dd>
            </div>
            <div>
              <dt>{`A burst of ${formatCount(inputs.burstJobs, 'job')} clears in`}</dt>
              <dd>
                {rec.drain.drainMinutes === null
                  ? 'Never, steady traffic alone fills these slots'
                  : formatSeconds(rec.drain.drainMinutes * 60)}
              </dd>
            </div>
            <div>
              <dt>Jobs the slots start per minute</dt>
              <dd>{trim(rec.backlog.jobsPerMinute, 1)}</dd>
            </div>
          </dl>
          {burstHint !== null && burstHint !== inputs.burstJobs && (
            <p className="section-note">{`The busiest measured minute held ${formatCount(burstHint, 'job')}.`}</p>
          )}
          {(rec.slotsAtPeak === null || rec.backlog.endJobs > 0) && (
            <ul className="planner-warnings">
              {rec.slotsAtPeak === null && (
                <li>
                  <TriangleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>{`One queue allows at most ${CAPACITY_LIMITS.maxConcurrency} slots. Split the work across queues or shorten the runs.`}</span>
                </li>
              )}
              {rec.backlog.endJobs > 0 && (
                <li>
                  <TriangleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>{`${formatCount(Math.round(rec.backlog.endJobs), 'job')} would still be waiting after the 24 hours.`}</span>
                </li>
              )}
            </ul>
          )}

          <h4 className="planner-subheading">Backlog over the busiest day</h4>
          <BacklogChart history={history} inputs={inputs} runsPerJob={rec.runsPerJob} rec={rec} />

          <h4 className="planner-subheading">Time until a job that keeps failing is dead-lettered</h4>
          <div className="table-wrapper" role="region" tabIndex={0} aria-label="Dead letter timing">
            <table className="data-table planner-table">
              <thead>
                <tr>
                  <th scope="col">Run time</th>
                  <th scope="col">Per run</th>
                  <th scope="col">Dead-lettered after</th>
                </tr>
              </thead>
              <tbody>
                {rec.retry.map((row) => (
                  <tr key={row.basis}>
                    <td>{row.basis}</td>
                    <td className="num">{formatSeconds(row.runSec)}</td>
                    <td className="num">{formatSecondsRange(row.deadLetterMinSec, row.deadLetterMaxSec)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="section-note planner-footnote">
            {`Each wait follows the worker's backoff of ${formatSeconds(inputs.backoffSec)} doubled after every run, with 0 or 1 second of jitter, over ${formatCount(inputs.maxRuns, 'run')}.`}
            {multi !== null && ` In your file ${trim(multi * 100, 1)}% of jobs needed more than one attempt.`}
          </p>
        </>
      )}
    </div>
  );
};

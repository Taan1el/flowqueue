import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download, TriangleAlert } from 'lucide-react';
import { api } from '../services/index.js';
import type { QueueWithStats } from '../services/index.js';
import { planCapacity, planRetrySchedule } from '../../../shared/queue-logic.js';
import type { CapacityPlan, RetryStep } from '../../../shared/queue-logic.js';
import type { QueueProfile } from '../../../shared/types.js';
import { formatSeconds, formatSecondsRange } from '../utils/format.js';
import { formatCount } from '../utils/pluralize.js';
import { downloadFile } from '../utils/download.js';
import { ArrivalsChart } from './ArrivalsChart.js';

/** Where the measured numbers come from when it is not a live queue: an imported job history. */
export interface PlannerSource {
  windows: { minutes: number; label: string }[];
  defaultWindow: number;
  loadProfile: (windowMinutes: number) => Promise<QueueProfile>;
  /** One sentence that says what was measured. */
  describe: (profile: QueueProfile, windowMinutes: number) => string;
  /** Shown while the profile loads. */
  loading: (windowMinutes: number) => string;
}

/** What the planner resolved from its fields, handed to the extra sections of a source. */
export interface PlanContext {
  /** The planner's own result for the fields as typed. */
  plan: CapacityPlan;
  steps: RetryStep[];
  /** Jobs per minute and the busiest measured minute above it, when there is one. */
  arrivalsPerMinute: number;
  burst: number | null;
  runSeconds: number;
  failureRate: number;
  maxRuns: number;
  backoffSec: number;
  slots: number;
  profile: QueueProfile | null;
}

/** Sections a source adds under the planner's own, and what it adds to the exported plan. */
export interface PlannerExtra {
  render: (context: PlanContext) => React.ReactNode;
  exportBody: (context: PlanContext) => Record<string, unknown>;
  /** Extra downloads offered next to the planner's own. */
  downloads?: (context: PlanContext) => { label: string; fileName: string; text: string; type: string }[];
}

interface PlannerProps {
  queue: QueueWithStats | undefined;
  onApplied: () => void;
  /** Take the measured numbers from here instead of the live queue. The plan then cannot be saved to a queue. */
  source?: PlannerSource;
  /** Fields typed in earlier, restored as if they had just been typed. */
  initialValues?: Partial<Record<FieldId, string>>;
  /** Called with every field typed in, whenever one changes. */
  onValuesChange?: (changed: Partial<Record<FieldId, string>>) => void;
  extra?: PlannerExtra;
}

export type FieldId =
  | 'concurrency'
  | 'maxRuns'
  | 'backoff'
  | 'arrivals'
  | 'runSeconds'
  | 'failurePercent'
  | 'lease'
  | 'pollMs'
  | 'batchSize';

const FIELDS: { id: FieldId; label: string; step: string }[] = [
  { id: 'concurrency', label: 'Capacity (slots)', step: '1' },
  { id: 'maxRuns', label: 'Runs per job', step: '1' },
  { id: 'backoff', label: 'Backoff base (s)', step: '1' },
  { id: 'arrivals', label: 'Jobs per minute', step: 'any' },
  { id: 'runSeconds', label: 'Run time (s)', step: 'any' },
  { id: 'failurePercent', label: 'Failed runs (%)', step: 'any' },
  { id: 'lease', label: 'Lease (s)', step: 'any' },
  { id: 'pollMs', label: 'Poll interval (ms)', step: 'any' },
  { id: 'batchSize', label: 'Batch size per poll', step: '1' },
];

const round = (value: number, digits: number) => {
  const text = value.toFixed(digits);
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
};

/** Like round(), but a value too small to show at `digits` reads "< 0.01" instead of 0. */
export const roundSmall = (value: number, digits: number) => {
  const text = round(value, digits);
  return value > 0 && Number(text) === 0 ? `< ${(10 ** -digits).toFixed(digits)}` : text;
};

const percent = (share: number) => {
  if (share === 0) return '0%';
  const value = share * 100;
  return value < 0.01 ? '< 0.01%' : `${round(value, 2)}%`;
};

const perHour = (count: number) => {
  if (count === 0) return 'none per hour';
  return count < 0.1 ? 'fewer than 0.1 per hour' : `about ${round(count, 1)} per hour`;
};

type TrafficField = 'arrivals' | 'runSeconds' | 'failurePercent';

/** Traffic used when the queue has no measurement for a field. */
const EXAMPLE_TRAFFIC: Record<TrafficField, string> = { arrivals: '30', runSeconds: '2', failurePercent: '10' };
const TRAFFIC_FIELDS = Object.keys(EXAMPLE_TRAFFIC) as TrafficField[];

/** Measurement windows offered in the planner, in minutes. */
export const PROFILE_WINDOWS: { minutes: number; label: string }[] = [
  { minutes: 15, label: '15 min' },
  { minutes: 60, label: '1 hour' },
  { minutes: 1440, label: '24 hours' },
];

/** Planner values taken from a measured profile; fields without data are left out. */
export function measuredValues(profile: QueueProfile): Partial<Record<TrafficField, string>> {
  const out: Partial<Record<TrafficField, string>> = {};
  if (profile.jobs_created > 0) out.arrivals = round(profile.jobs_per_minute, 4);
  if (profile.avg_run_ms !== null && profile.avg_run_ms > 0) out.runSeconds = round(profile.avg_run_ms / 1000, 3);
  if (profile.failed_run_share !== null) out.failurePercent = round(profile.failed_run_share * 100, 1);
  return out;
}

export const windowText = (minutes: number) => {
  if (minutes === 60) return 'the last hour';
  if (minutes % 60 === 0) return `the last ${formatCount(minutes / 60, 'hour')}`;
  return `the last ${formatCount(minutes, 'minute')}`;
};

export function profileSummary(profile: QueueProfile, queueName: string): string {
  const when = windowText(profile.window_minutes);
  if (profile.jobs_created === 0 && profile.finished_runs === 0) {
    return `Nothing ran on ${queueName} in ${when}, so traffic below uses example values.`;
  }
  const parts = [
    `${formatCount(profile.jobs_created, 'job')} created (${round(profile.jobs_per_minute, 4)} per minute${
      profile.jobs_created > 0 ? `, busiest minute ${formatCount(profile.busiest_minute_jobs, 'job')}` : ''
    })`,
  ];
  if (profile.finished_runs > 0) {
    parts.push(
      `${formatCount(profile.finished_runs, 'finished run')}, ${profile.failed_runs} failed (${round((profile.failed_run_share ?? 0) * 100, 1)}%)`
    );
    if (profile.avg_run_ms !== null) parts.push(`${round(profile.avg_run_ms / 1000, 3)} s average run`);
  } else {
    parts.push('no finished runs');
  }
  return `Measured on ${queueName} over ${when}: ${parts.join(', ')}.`;
}

/** Jobs in the busiest measured minute, when it is above the average rate; otherwise null. */
export function burstRate(profile: QueueProfile): number | null {
  return profile.busiest_minute_jobs > profile.jobs_per_minute ? profile.busiest_minute_jobs : null;
}

/** A queue name made safe for a file name: letters, digits, dots, dashes and underscores. */
export const fileStem = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'queue';

export function scheduleCsv(steps: RetryStep[]): string {
  const header = 'failed_run,next_run,wait_min_s,wait_max_s,elapsed_min_s,elapsed_max_s';
  const rows = steps.map((s) =>
    [s.failedRun, s.nextRun ?? 'dead letter', s.waitMinSec, s.waitMaxSec, s.elapsedMinSec, s.elapsedMaxSec].join(',')
  );
  return `${[header, ...rows].join('\n')}\n`;
}

export const Planner: React.FC<PlannerProps> = ({ queue, onApplied, source, initialValues, onValuesChange, extra }) => {
  const [values, setValues] = useState<Record<FieldId, string>>(() => ({
    concurrency: String(queue?.concurrency ?? 5),
    maxRuns: String(queue?.max_retries ?? 3),
    backoff: String(queue?.backoff_base_sec ?? 2),
    ...EXAMPLE_TRAFFIC,
    lease: '60',
    pollMs: '1000',
    batchSize: '5',
    ...initialValues,
  }));
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [profile, setProfile] = useState<
    { state: 'loading' } | { state: 'ready'; data: QueueProfile } | { state: 'error'; message: string }
  >({ state: 'loading' });
  const [windowMinutes, setWindowMinutes] = useState(source?.defaultWindow ?? 60);
  const queueId = queue?.id;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const windows = source?.windows ?? PROFILE_WINDOWS;
  // Fields the person has typed in; a profile that arrives later leaves them alone.
  const edited = useRef(new Set<FieldId>(Object.keys(initialValues ?? {}) as FieldId[]));
  const lastReported = useRef(JSON.stringify(initialValues ?? {}));
  const onValuesChangeRef = useRef(onValuesChange);
  onValuesChangeRef.current = onValuesChange;

  useEffect(() => {
    const changed: Partial<Record<FieldId, string>> = {};
    for (const id of edited.current) changed[id] = values[id];
    const text = JSON.stringify(changed);
    if (text === lastReported.current) return;
    lastReported.current = text;
    onValuesChangeRef.current?.(changed);
  }, [values]);

  useEffect(() => {
    if (!queueId) return;
    let live = true;
    (async () => {
      try {
        const data = await (sourceRef.current ? sourceRef.current.loadProfile(windowMinutes) : api.getQueueProfile(queueId, windowMinutes));
        if (!live) return;
        setProfile({ state: 'ready', data });
        // Prefill traffic from what the queue did, except fields already typed in. A field the
        // window has no data for goes back to its example value, so a shorter window never
        // leaves numbers from the previous one behind.
        const found = measuredValues(data);
        const fill = TRAFFIC_FIELDS.filter((id) => !edited.current.has(id)).map((id) => [id, found[id] ?? EXAMPLE_TRAFFIC[id]]);
        if (fill.length > 0) setValues((prev) => ({ ...prev, ...Object.fromEntries(fill) }));
      } catch (err) {
        if (live) setProfile({ state: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => {
      live = false;
    };
  }, [queueId, windowMinutes]);

  const burst = profile.state === 'ready' ? burstRate(profile.data) : null;

  const result = useMemo((): { plan: CapacityPlan; peak: CapacityPlan | null; steps: RetryStep[] } | { error: string } => {
    const empty = FIELDS.find((f) => values[f.id].trim() === '');
    if (empty) return { error: `Enter a value for ${empty.label.toLowerCase()}.` };
    const n = (id: FieldId) => Number(values[id]);
    const backoff = n('backoff');
    if (!Number.isInteger(backoff) || backoff < 1 || backoff > 3600) {
      return { error: 'Backoff base (s) must be a whole number from 1 to 3600.' };
    }
    const failurePercent = n('failurePercent');
    if (!Number.isFinite(failurePercent) || failurePercent < 0 || failurePercent > 100) {
      return { error: 'Failed runs (%) must be a number from 0 to 100.' };
    }
    try {
      const input = {
        arrivalsPerMinute: n('arrivals'),
        runSeconds: n('runSeconds'),
        failureRate: failurePercent / 100,
        maxRuns: n('maxRuns'),
        concurrency: n('concurrency'),
        leaseSeconds: n('lease'),
        pollMs: n('pollMs'),
        batchSize: n('batchSize'),
      };
      const plan = planCapacity(input);
      // Only worth showing when the busiest minute is above the rate being planned for.
      const peak = burst !== null && burst > input.arrivalsPerMinute ? planCapacity({ ...input, arrivalsPerMinute: burst }) : null;
      return { plan, peak, steps: planRetrySchedule(n('maxRuns'), backoff, n('runSeconds')) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [values, burst]);

  if (!queue) {
    return <p className="list-empty">No queues to plan for yet.</p>;
  }

  const ok = 'plan' in result;
  const profileData = profile.state === 'ready' ? profile.data : null;
  const context: PlanContext | null = ok
    ? {
        plan: result.plan,
        steps: result.steps,
        arrivalsPerMinute: Number(values.arrivals),
        burst,
        runSeconds: Number(values.runSeconds),
        failureRate: Number(values.failurePercent) / 100,
        maxRuns: Number(values.maxRuns),
        backoffSec: Number(values.backoff),
        slots: Number(values.concurrency),
        profile: profileData,
      }
    : null;
  const measured = profile.state === 'ready' ? measuredValues(profile.data) : {};
  const measuredEntries = Object.entries(measured) as [TrafficField, string][];
  const usingMeasured = measuredEntries.every(([id, v]) => Number(values[id]) === Number(v));
  const concurrency = Number(values.concurrency);
  const maxRuns = Number(values.maxRuns);
  const unchanged = concurrency === queue.concurrency && maxRuns === queue.max_retries;

  const setField = (id: FieldId, value: string) => {
    edited.current.add(id);
    setFeedback(null);
    setValues((prev) => ({ ...prev, [id]: value }));
  };

  const chooseWindow = (minutes: number) => {
    if (minutes === windowMinutes) return;
    setFeedback(null);
    setProfile({ state: 'loading' });
    setWindowMinutes(minutes);
  };

  const apply = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      await api.updateQueue(queue.id, { concurrency, max_retries: maxRuns });
      setFeedback({
        ok: true,
        text: `Saved to ${queue.name}: capacity ${formatCount(concurrency, 'slot')}, ${formatCount(maxRuns, 'run')} per job.`,
      });
      onApplied();
    } catch (err: any) {
      setFeedback({ ok: false, text: `Could not save the plan: ${err.message}` });
    } finally {
      setSaving(false);
    }
  };

  const exportJson = () => {
    if (!ok) return;
    const n = (id: FieldId) => Number(values[id]);
    const body = {
      version: 1,
      queue: { name: queue.name, concurrency: n('concurrency'), max_retries: n('maxRuns'), backoff_base_sec: n('backoff') },
      traffic: { jobs_per_minute: n('arrivals'), run_seconds: n('runSeconds'), failed_run_share: n('failurePercent') / 100 },
      worker: { lease_seconds: n('lease'), poll_ms: n('pollMs'), batch_size: n('batchSize') },
      result: {
        runs_per_job: result.plan.expectedRunsPerJob,
        runs_per_minute: result.plan.runsPerMinute,
        busy_slots: result.plan.busySlots,
        utilization: result.plan.utilization,
        capacity_for_80_percent: result.plan.capacityFor80,
        dead_letter_share: result.plan.deadLetterShare,
        dead_letters_per_hour: result.plan.deadLettersPerHour,
        warnings: result.plan.warnings,
        ...(result.peak && burst !== null
          ? {
              busiest_minute: {
                jobs_per_minute: burst,
                busy_slots: result.peak.busySlots,
                utilization: result.peak.utilization,
                capacity_for_80_percent: result.peak.capacityFor80,
              },
            }
          : {}),
      },
      retry_schedule: result.steps,
      ...(profile.state === 'ready' ? { measured: profile.data } : {}),
      ...(extra && context ? extra.exportBody(context) : {}),
    };
    downloadFile(`${fileStem(queue.name)}-plan.json`, `${JSON.stringify(body, null, 2)}\n`, 'application/json');
  };

  const last = ok ? result.steps[result.steps.length - 1] : undefined;
  const warnings = ok ? [...result.plan.warnings] : [];
  if (ok && result.peak && result.plan.utilization < 1) {
    if (result.peak.utilization >= 1) {
      warnings.push(
        'In the busiest measured minute, runs arrived faster than this capacity finishes them, so a backlog builds during bursts like it.'
      );
    } else if (result.peak.utilization > 0.8 && result.plan.utilization <= 0.8) {
      warnings.push('The busiest measured minute uses more than 80% of the slots, so jobs in bursts like it may wait.');
    }
  }

  return (
    <div className="planner">
      <h3 className="panel-heading" id="planner-heading">
        {`Plan retries and capacity for ${queue.name}`}
      </h3>
      <p className="section-note">
        {source
          ? 'Steady-traffic averages, with each run failing on its own at the rate you enter. The sections after the retry schedule use the busiest minute, the busiest day and the run times of your file.'
          : 'Steady-traffic averages, with each run failing on its own at the rate you enter. Nothing changes on the queue until you save.'}
      </p>

      <fieldset className="planner-window">
        <legend className="field-label">Measure traffic over</legend>
        <div className="segmented">
          {windows.map((w) => (
            <button key={w.minutes} type="button" aria-pressed={windowMinutes === w.minutes} onClick={() => chooseWindow(w.minutes)}>
              {w.label}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="planner-measured">
        <p className="section-note" role="status">
          {profile.state === 'loading' &&
            (source ? source.loading(windowMinutes) : `Loading what ${queue.name} did in ${windowText(windowMinutes)}.`)}
          {profile.state === 'error' &&
            `Could not load measured traffic (${profile.message}), so traffic below uses example values.`}
          {profile.state === 'ready' &&
            (source ? source.describe(profile.data, windowMinutes) : profileSummary(profile.data, queue.name))}
        </p>
        {(measuredEntries.length > 0 || burst !== null) && (
          <div className="planner-measured-actions">
            {measuredEntries.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={usingMeasured}
                onClick={() => {
                  setFeedback(null);
                  // Back on measured values, so a different window may refill these fields.
                  for (const [id] of measuredEntries) edited.current.delete(id);
                  setValues((prev) => ({ ...prev, ...measured }));
                }}
              >
                Use measured values
              </button>
            )}
            {burst !== null && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={Number(values.arrivals) === burst}
                onClick={() => {
                  setFeedback(null);
                  setValues((prev) => ({ ...prev, arrivals: String(burst) }));
                }}
              >
                Size for the busiest minute
              </button>
            )}
          </div>
        )}
      </div>

      {profile.state === 'ready' && profile.data.jobs_created > 0 && Array.isArray(profile.data.arrivals_per_minute) && profile.data.arrivals_per_minute.length > 0 && (
        <ArrivalsChart profile={profile.data} />
      )}

      <div className="planner-grid">
        {FIELDS.map((f) => (
          <div className="field" key={f.id}>
            <label className="field-label" htmlFor={`plan-${f.id}`}>
              {f.label}
            </label>
            <input
              id={`plan-${f.id}`}
              type="number"
              inputMode="decimal"
              min="0"
              step={f.step}
              value={values[f.id]}
              onChange={(e) => setField(f.id, e.target.value)}
            />
          </div>
        ))}
      </div>

      {!ok && <output className="form-feedback is-error">{result.error}</output>}

      {ok && (
        <>
          <dl className="planner-facts">
            <div>
              <dt>Slots in use on average</dt>
              <dd>
                {`${roundSmall(result.plan.busySlots, 2)} of ${concurrency} (${roundSmall(result.plan.utilization * 100, 1)}%)`}
                <span className="meter" aria-hidden="true">
                  <span
                    className={`meter-fill${result.plan.utilization > 0.8 ? ' is-hot' : ''}`}
                    style={{ width: `${Math.min(100, result.plan.utilization * 100)}%` }}
                  />
                </span>
              </dd>
            </div>
            <div>
              <dt>Capacity for 80% use</dt>
              <dd>{formatCount(result.plan.capacityFor80, 'slot')}</dd>
            </div>
            {result.peak && burst !== null && (
              <div>
                <dt>{`In the busiest measured minute (${formatCount(burst, 'job')})`}</dt>
                <dd>
                  {`${roundSmall(result.peak.busySlots, 2)} of ${concurrency} slots in use (${roundSmall(
                    result.peak.utilization * 100,
                    1
                  )}%), ${formatCount(result.peak.capacityFor80, 'slot')} for 80% use`}
                </dd>
              </div>
            )}
            <div>
              <dt>Runs per job on average</dt>
              <dd>{round(result.plan.expectedRunsPerJob, 3)}</dd>
            </div>
            <div>
              <dt>Runs per minute</dt>
              <dd>{roundSmall(result.plan.runsPerMinute, 1)}</dd>
            </div>
            <div>
              <dt>Jobs that reach the dead letters</dt>
              <dd>{`${percent(result.plan.deadLetterShare)}, ${perHour(result.plan.deadLettersPerHour)}`}</dd>
            </div>
            <div>
              <dt>Worker start limit, all queues</dt>
              <dd>{`${round(result.plan.pollStartsPerMinute, 1)} runs per minute`}</dd>
            </div>
            {last && (
              <div>
                <dt>Dead-lettered after, if every run fails</dt>
                <dd>{formatSecondsRange(last.elapsedMinSec, last.elapsedMaxSec)}</dd>
              </div>
            )}
          </dl>

          {warnings.length > 0 && (
            <ul className="planner-warnings">
              {warnings.map((w) => (
                <li key={w}>
                  <TriangleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          )}

          <h4 className="planner-subheading">Retry schedule when every run fails</h4>
          <div className="table-wrapper" role="region" tabIndex={0} aria-label="Retry schedule">
            <table className="data-table planner-table">
              <thead>
                <tr>
                  <th scope="col">Failed run</th>
                  <th scope="col">Then</th>
                  <th scope="col">Wait</th>
                  <th scope="col">Since first start</th>
                </tr>
              </thead>
              <tbody>
                {result.steps.map((s) => (
                  <tr key={s.failedRun}>
                    <td className="num">{s.failedRun}</td>
                    <td>{s.nextRun === null ? 'Dead letters' : `Run ${s.nextRun}`}</td>
                    <td className="num">{s.nextRun === null ? '-' : formatSecondsRange(s.waitMinSec, s.waitMaxSec)}</td>
                    <td className="num">{formatSecondsRange(s.elapsedMinSec, s.elapsedMaxSec)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="section-note planner-footnote">
            {`The worker adds 0 or 1 second of jitter to each wait. A run lost to an expired lease waits ${formatSeconds(
              Number(values.lease)
            )} before a poll takes it back, then follows the same schedule without jitter.`}
          </p>
          {extra && context && extra.render(context)}
        </>
      )}

      <div className="planner-actions">
        {!source && (
          <button type="button" className="btn btn-primary" disabled={!ok || unchanged || saving} onClick={apply}>
            {saving ? 'Saving' : `Save capacity and runs to ${queue.name}`}
          </button>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!ok}
          onClick={() => ok && downloadFile(`${fileStem(queue.name)}-retry-schedule.csv`, scheduleCsv(result.steps), 'text/csv')}
        >
          <Download size={16} strokeWidth={1.75} aria-hidden="true" />
          Export schedule CSV
        </button>
        <button type="button" className="btn btn-secondary" disabled={!ok} onClick={exportJson}>
          <Download size={16} strokeWidth={1.75} aria-hidden="true" />
          Export plan JSON
        </button>
        {extra && context && extra.downloads?.(context).map((d) => (
          <button
            key={d.fileName}
            type="button"
            className="btn btn-secondary"
            onClick={() => downloadFile(d.fileName, d.text, d.type)}
          >
            <Download size={16} strokeWidth={1.75} aria-hidden="true" />
            {d.label}
          </button>
        ))}
      </div>
      {!source && <p className="section-note">Backoff base is set when a queue is created, so saving keeps the current one.</p>}
      {feedback && <output className={`form-feedback${feedback.ok ? '' : ' is-error'}`}>{feedback.text}</output>}
    </div>
  );
};

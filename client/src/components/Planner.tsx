import React, { useMemo, useState } from 'react';
import { Download, TriangleAlert } from 'lucide-react';
import { api } from '../services/index.js';
import type { QueueWithStats } from '../services/index.js';
import { planCapacity, planRetrySchedule } from '../../../shared/queue-logic.js';
import type { CapacityPlan, RetryStep } from '../../../shared/queue-logic.js';
import { formatSeconds, formatSecondsRange } from '../utils/format.js';
import { formatCount } from '../utils/pluralize.js';
import { downloadFile } from '../utils/download.js';

interface PlannerProps {
  queue: QueueWithStats | undefined;
  onApplied: () => void;
}

type FieldId =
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

const percent = (share: number) => {
  if (share === 0) return '0%';
  const value = share * 100;
  return value < 0.01 ? '< 0.01%' : `${round(value, 2)}%`;
};

const perHour = (count: number) => {
  if (count === 0) return 'none per hour';
  return count < 0.1 ? 'fewer than 0.1 per hour' : `about ${round(count, 1)} per hour`;
};

export function scheduleCsv(steps: RetryStep[]): string {
  const header = 'failed_run,next_run,wait_min_s,wait_max_s,elapsed_min_s,elapsed_max_s';
  const rows = steps.map((s) =>
    [s.failedRun, s.nextRun ?? 'dead letter', s.waitMinSec, s.waitMaxSec, s.elapsedMinSec, s.elapsedMaxSec].join(',')
  );
  return `${[header, ...rows].join('\n')}\n`;
}

export const Planner: React.FC<PlannerProps> = ({ queue, onApplied }) => {
  const [values, setValues] = useState<Record<FieldId, string>>(() => ({
    concurrency: String(queue?.concurrency ?? 5),
    maxRuns: String(queue?.max_retries ?? 3),
    backoff: String(queue?.backoff_base_sec ?? 2),
    arrivals: '30',
    runSeconds: '2',
    failurePercent: '10',
    lease: '60',
    pollMs: '1000',
    batchSize: '5',
  }));
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const result = useMemo((): { plan: CapacityPlan; steps: RetryStep[] } | { error: string } => {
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
      const plan = planCapacity({
        arrivalsPerMinute: n('arrivals'),
        runSeconds: n('runSeconds'),
        failureRate: failurePercent / 100,
        maxRuns: n('maxRuns'),
        concurrency: n('concurrency'),
        leaseSeconds: n('lease'),
        pollMs: n('pollMs'),
        batchSize: n('batchSize'),
      });
      return { plan, steps: planRetrySchedule(n('maxRuns'), backoff, n('runSeconds')) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [values]);

  if (!queue) {
    return <p className="list-empty">No queues to plan for yet.</p>;
  }

  const ok = 'plan' in result;
  const concurrency = Number(values.concurrency);
  const maxRuns = Number(values.maxRuns);
  const unchanged = concurrency === queue.concurrency && maxRuns === queue.max_retries;

  const setField = (id: FieldId, value: string) => {
    setFeedback(null);
    setValues((prev) => ({ ...prev, [id]: value }));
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
      },
      retry_schedule: result.steps,
    };
    downloadFile(`${queue.name}-plan.json`, `${JSON.stringify(body, null, 2)}\n`, 'application/json');
  };

  const last = ok ? result.steps[result.steps.length - 1] : undefined;

  return (
    <div className="planner">
      <h3 className="panel-heading" id="planner-heading">
        {`Plan retries and capacity for ${queue.name}`}
      </h3>
      <p className="section-note">
        Steady-traffic averages, with each run failing on its own at the rate you enter. Nothing changes on the queue until you
        save.
      </p>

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
                {`${round(result.plan.busySlots, 2)} of ${concurrency} (${round(result.plan.utilization * 100, 1)}%)`}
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
            <div>
              <dt>Runs per job on average</dt>
              <dd>{round(result.plan.expectedRunsPerJob, 3)}</dd>
            </div>
            <div>
              <dt>Runs per minute</dt>
              <dd>{round(result.plan.runsPerMinute, 1)}</dd>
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

          {result.plan.warnings.length > 0 && (
            <ul className="planner-warnings">
              {result.plan.warnings.map((w) => (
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
        </>
      )}

      <div className="planner-actions">
        <button type="button" className="btn btn-primary" disabled={!ok || unchanged || saving} onClick={apply}>
          {saving ? 'Saving' : `Save capacity and runs to ${queue.name}`}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!ok}
          onClick={() => ok && downloadFile(`${queue.name}-retry-schedule.csv`, scheduleCsv(result.steps), 'text/csv')}
        >
          <Download size={16} strokeWidth={1.75} aria-hidden="true" />
          Export schedule CSV
        </button>
        <button type="button" className="btn btn-secondary" disabled={!ok} onClick={exportJson}>
          <Download size={16} strokeWidth={1.75} aria-hidden="true" />
          Export plan JSON
        </button>
      </div>
      <p className="section-note">Backoff base is set when a queue is created, so saving keeps the current one.</p>
      {feedback && <output className={`form-feedback${feedback.ok ? '' : ' is-error'}`}>{feedback.text}</output>}
    </div>
  );
};

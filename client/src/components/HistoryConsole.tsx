import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { Planner, type FieldId, type PlannerExtra, type PlannerSource } from './Planner.js';
import { HistoryPlanSections, historyRecommendations, type HistorySettings } from './HistoryPlan.js';
import { backlogCsv } from '../local/historyPlan.js';
import {
  deadShare,
  failedRunShare,
  historyProfile,
  historyWindows,
  plannerQueue,
  spanMinutes,
  type QueueHistory,
} from '../local/historyStats.js';
import { describeHistory, percentText, secondsText, trimNumber } from '../local/historyText.js';
import { saveSettings, type ImportRecord, type WorkspaceData } from '../local/historyWorkspace.js';
import { formatTime } from '../utils/format.js';
import { formatCount } from '../utils/pluralize.js';

export type ImportKind = 'jobs' | 'durations' | 'workspace';

const SAVE_DELAY_MS = 600;

/** Planner settings a queue starts with: a half minute wait target, and the busiest measured minute as the burst. */
export function defaultHistorySettings(history: QueueHistory): HistorySettings {
  return { targetWaitSec: '30', burstJobs: String(history.peakPerMinute) };
}

const MINUTES_PER_DAY = 1440;

function spanText(history: QueueHistory): string {
  const minutes = spanMinutes(history);
  if (minutes === 0) return 'No enqueue times';
  if (minutes < 90) return formatCount(minutes, 'minute');
  if (minutes < MINUTES_PER_DAY * 2) return `${trimNumber(minutes / 60, 1)} hours`;
  return `${trimNumber(minutes / MINUTES_PER_DAY, 1)} days`;
}

const fullDate = (minute: number) => new Date(minute * 60_000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

export const MeasuredStats: React.FC<{ history: QueueHistory }> = ({ history }) => {
  const { duration: d, statuses, runs } = history;
  const failed = failedRunShare(history);
  const dead = deadShare(history);
  const attempts = history.attempts;
  const rows: [string, string][] = [
    ['Jobs read', formatCount(history.jobs, history.source === 'jobs' ? 'job' : 'duration')],
  ];
  if (history.source === 'jobs') {
    rows.push(['Span', `${spanText(history)}, from ${fullDate(history.firstMinute ?? 0)}`]);
  }
  if (history.avgPerMinute > 0) {
    rows.push([`Arrivals per minute${history.arrivalsByHand ? ' (entered)' : ''}`, `${trimNumber(history.avgPerMinute, 4)} on average`]);
  }
  if (history.peakPerMinute > 0) {
    rows.push([
      `Busiest minute${history.arrivalsByHand ? ' (entered)' : ''}`,
      `${formatCount(history.peakPerMinute, 'job')}${history.peakMinute === null ? '' : `, at ${fullDate(history.peakMinute)}`}`,
    ]);
  }
  if (d) {
    rows.push(['Run time, median (p50)', secondsText(d.p50Ms)]);
    rows.push(['Run time, p95', secondsText(d.p95Ms)]);
    rows.push(['Run time, p99', secondsText(d.p99Ms)]);
    rows.push(['Run time, mean and longest', `${secondsText(d.meanMs)} and ${secondsText(d.maxMs)}`]);
  }
  if (runs && failed !== null) rows.push(['Runs that failed', `${percentText(failed)} (${runs.failed.toLocaleString('en-US')} of ${runs.total.toLocaleString('en-US')})`]);
  if (statuses && dead !== null) rows.push(['Jobs that ended dead', `${percentText(dead)} (${statuses.dead.toLocaleString('en-US')})`]);
  if (history.wait) {
    rows.push(['Wait of jobs that ran once', `median ${secondsText(history.wait.p50Ms)}, p95 ${secondsText(history.wait.p95Ms)}`]);
  }
  if (history.priorities) {
    const p = history.priorities;
    rows.push(['Priorities', `${p.high.toLocaleString('en-US')} high, ${p.normal.toLocaleString('en-US')} normal, ${p.low.toLocaleString('en-US')} low`]);
  }
  return (
    <>
      <dl className="planner-facts">
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {attempts && attempts.length > 0 && (
        <>
          <h3 className="planner-subheading">Attempts per job</h3>
          <div className="table-wrapper attempts-table" role="region" tabIndex={0} aria-label="Attempts per job">
            <table className="data-table planner-table">
              <thead>
                <tr>
                  <th scope="col">Attempts</th>
                  <th scope="col">Jobs</th>
                  <th scope="col">Share of jobs</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map(([count, jobs]) => (
                  <tr key={count}>
                    <td className="num">{count}</td>
                    <td className="num">{jobs.toLocaleString('en-US')}</td>
                    <td className="num">{percentText(jobs / history.jobs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
};

interface QueuePlannerProps {
  history: QueueHistory;
  data: WorkspaceData;
}

/** The planner for one imported queue. Its settings are saved a moment after the last change. */
const QueuePlanner: React.FC<QueuePlannerProps> = ({ history, data }) => {
  const saved = useMemo(() => data.settings[history.name], [history.name]);
  const [settings, setSettings] = useState<HistorySettings>(() => ({
    ...defaultHistorySettings(history),
    ...(saved?.targetWaitSec !== undefined ? { targetWaitSec: saved.targetWaitSec } : {}),
    ...(saved?.burstJobs !== undefined ? { burstJobs: saved.burstJobs } : {}),
  }));
  const [problem, setProblem] = useState('');
  const fields = useRef<Partial<Record<FieldId, string>>>(saved?.values ?? {});
  const latest = useRef(settings);
  latest.current = settings;
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initial = useRef(JSON.stringify(settings));

  const save = () => {
    pending.current = null;
    saveSettings(history.name, { values: { ...fields.current }, targetWaitSec: latest.current.targetWaitSec, burstJobs: latest.current.burstJobs })
      .then(() => setProblem(''))
      .catch((error: unknown) => setProblem(error instanceof Error ? error.message : 'The planner settings could not be saved.'));
  };
  const schedule = () => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = setTimeout(save, SAVE_DELAY_MS);
  };
  // A change that is still waiting is saved when the person moves to another queue.
  useEffect(
    () => () => {
      if (pending.current) {
        clearTimeout(pending.current);
        save();
      }
    },
    []
  );
  useEffect(() => {
    if (JSON.stringify(settings) !== initial.current) schedule();
  }, [settings]);

  const source = useMemo<PlannerSource>(
    () => ({
      windows: historyWindows(history),
      defaultWindow: history.source === 'durations' ? 0 : 1440,
      loadProfile: async (minutes) => historyProfile(history, minutes),
      describe: (profile, minutes) => describeHistory(history, profile, minutes),
      loading: () => `Reading ${history.name} from your file.`,
    }),
    [history]
  );

  const extra = useMemo<PlannerExtra>(
    () => ({
      render: (context) => <HistoryPlanSections history={history} context={context} settings={settings} onSettings={setSettings} />,
      exportBody: (context) => {
        const rec = historyRecommendations(history, context, settings);
        const { arrivals, ...measured } = history;
        return {
          history: { ...measured, arrival_minutes: arrivals.length },
          ...(typeof rec === 'string' ? {} : { recommendations: rec }),
        };
      },
      downloads: (context) => {
        const rec = historyRecommendations(history, context, settings);
        if (typeof rec === 'string') return [];
        return [{
          label: 'Export backlog CSV',
          fileName: `${history.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'queue'}-backlog.csv`,
          text: backlogCsv(history, rec.inputs, rec.runsPerJob),
          type: 'text/csv',
        }];
      },
    }),
    [history, settings]
  );

  return (
    <>
      <Planner
        queue={plannerQueue(history)}
        onApplied={() => undefined}
        source={source}
        initialValues={saved?.values as Partial<Record<FieldId, string>> | undefined}
        onValuesChange={(changed) => {
          fields.current = changed;
          schedule();
        }}
        extra={extra}
      />
      {problem && <output className="form-feedback is-error">{`Planner settings were not saved: ${problem}`}</output>}
    </>
  );
};

const ImportLog: React.FC<{ imports: ImportRecord[] }> = ({ imports }) => (
  <ol className="event-log" tabIndex={0} aria-label="Import log, newest first">
    {imports.length === 0 && <li className="list-empty">No imports yet.</li>}
    {imports.map((record) => (
      <li key={`${record.at}-${record.file}`} className={`event${record.rowsSkipped > 0 ? ' is-bad' : ''}`}>
        <time dateTime={record.at}>{formatTime(record.at)}</time>
        <span className="event-kind">{record.format === 'jobs' ? 'history' : 'durations'}</span>
        <span className="event-text">
          {`${record.file}: ${formatCount(record.rowsRead, 'row')} read, ${record.rowsSkipped} skipped. ${record.queues.join(', ')}`}
        </span>
        {record.problems.length > 0 && (
          <ul className="log-problems">
            {record.problems.map((problem) => (
              <li key={`${problem.line}-${problem.message}`}>{`Line ${problem.line}: ${problem.message}`}</li>
            ))}
            {record.problemsHidden > 0 && <li>{`${formatCount(record.problemsHidden, 'more problem')} not listed.`}</li>}
          </ul>
        )}
      </li>
    ))}
  </ol>
);

interface HistoryConsoleProps {
  data: WorkspaceData | null;
  onImport: (kind: ImportKind) => void;
}

/** The workspace view: imported queues on the left, what was measured and the planner in the middle, the import log on the right. */
export const HistoryConsole: React.FC<HistoryConsoleProps> = ({ data, onImport }) => {
  const [selected, setSelected] = useState<string | null>(null);
  const queue = data?.queues.find((q) => q.name === selected) ?? data?.queues[0];

  if (!data || !queue) {
    return (
      <main className="console">
        <section className="empty-workspace" aria-labelledby="empty-heading">
          <h2 className="rule-title" id="empty-heading">Your workspace is empty</h2>
          <p className="section-note">
            Import the job history of a queue to size and tune it. A history file is a CSV with one row per finished job, with the columns{' '}
            <code>job_id,queue,enqueued_at,started_at,finished_at,status,attempts</code> and optionally <code>priority</code>. If you only
            have run times, import a durations file with one <code>duration_ms</code> per line and enter the jobs per minute by hand.
          </p>
          <div className="planner-actions">
            <button type="button" className="btn btn-primary" onClick={() => onImport('jobs')}>
              <FileUp size={16} strokeWidth={1.75} aria-hidden="true" />
              Import job history
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => onImport('durations')}>
              <FileUp size={16} strokeWidth={1.75} aria-hidden="true" />
              Import durations
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="console">
      <section className="rail" aria-labelledby="history-queues-heading">
        <h2 className="rule-title" id="history-queues-heading">Queues</h2>
        <p className="section-note">Queues found in your files. Importing a queue again replaces it.</p>
        <ul className="queue-tabs">
          {data.queues.map((q) => (
            <li key={q.name} className={`queue-tab${q.name === queue.name ? ' is-selected' : ''}`}>
              <button type="button" className="queue-tab-main" aria-pressed={q.name === queue.name} onClick={() => setSelected(q.name)}>
                <span className="queue-tab-name">{q.name}</span>
                <span className="queue-tab-line">
                  <span>{formatCount(q.jobs, q.source === 'jobs' ? 'job' : 'duration')}</span>
                  <span>{q.peakPerMinute > 0 ? `peak ${trimNumber(q.peakPerMinute, 2)} per min` : 'no arrival data'}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <div className="work">
        <section aria-labelledby="measured-heading">
          <h2 className="rule-title" id="measured-heading">{`Measured on ${queue.name}`}</h2>
          <p className="section-note">
            {`From ${queue.file}. Times are read as UTC when a file gives no zone. Nothing here is a forecast: it is what your file recorded.`}
          </p>
          <MeasuredStats history={queue} />
        </section>
        <section aria-labelledby="history-planner-heading">
          <h2 className="rule-title" id="history-planner-heading">Planner</h2>
          <QueuePlanner key={`${queue.name}|${queue.file}|${queue.jobs}`} history={queue} data={data} />
        </section>
      </div>

      <aside className="log" aria-labelledby="import-log-heading">
        <h2 className="rule-title" id="import-log-heading">Import log</h2>
        <ImportLog imports={data.imports} />
      </aside>
    </main>
  );
};

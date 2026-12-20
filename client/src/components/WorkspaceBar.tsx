import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Download, Trash2, Upload } from 'lucide-react';
import { downloadFile } from '../utils/download.js';
import { formatCount } from '../utils/pluralize.js';
import { HISTORY_LIMITS, JOB_HEADER, type ImportResult } from '../local/historyFile.js';
import { importFile } from '../local/historyImport.js';
import type { QueueHistory } from '../local/historyStats.js';
import {
  addImport,
  chooseWorkspaceMode,
  dismissNotice,
  formatIssue,
  initializeWorkspace,
  markBackedUp,
  parseWorkspaceText,
  removeWorkspace,
  replaceWorkspace,
  replacedBy,
  serializeWorkspace,
  subscribeWorkspace,
  workspaceState,
  type Persistence,
  type WorkspaceData,
  type WorkspaceIssue,
  type WorkspaceMode,
} from '../local/historyWorkspace.js';
import { ConfirmDialog, Dialog } from './Dialog.js';
import type { ImportKind } from './HistoryConsole.js';

const totalJobs = (data: WorkspaceData) => data.queues.reduce((sum, queue) => sum + queue.jobs, 0);
const describeWorkspace = (data: WorkspaceData) => `${formatCount(data.queues.length, 'queue')} and ${formatCount(totalJobs(data), 'job')}`;
const queueLine = (queue: QueueHistory) => `${queue.name} (${formatCount(queue.jobs, queue.source === 'jobs' ? 'job' : 'duration')})`;

const KIND_TEXT: Record<ImportKind, { label: string; accept: string }> = {
  jobs: { label: 'Job history CSV', accept: '.csv,text/csv' },
  durations: { label: 'Durations file', accept: '.csv,.txt,text/csv,text/plain' },
  workspace: { label: 'Workspace file', accept: '.json,application/json' },
};

type Prepared =
  | { state: 'idle' }
  | { state: 'reading' }
  | { state: 'jobs'; result: Extract<ImportResult, { ok: true }> }
  | { state: 'failed'; message: string; problems: { line: number; message: string }[] }
  | { state: 'workspace'; data: WorkspaceData }
  | { state: 'workspace-failed'; fileName: string; issues: WorkspaceIssue[] };

interface ImportDialogProps {
  initialKind: ImportKind;
  onClose: () => void;
  onImported: (message: string) => void;
}

/** Reads a chosen file, says what it holds and what it would replace, and saves only after a confirmation. */
const ImportDialog: React.FC<ImportDialogProps> = ({ initialKind, onClose, onImported }) => {
  const state = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const [kind, setKind] = useState<ImportKind>(initialKind);
  const [file, setFile] = useState<File | null>(null);
  const [queueName, setQueueName] = useState('');
  const [perMinute, setPerMinute] = useState('');
  const [peak, setPeak] = useState('');
  const [prepared, setPrepared] = useState<Prepared>({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // Read the file again whenever the file, the kind or a durations setting changes.
  useEffect(() => {
    if (!file) {
      setPrepared({ state: 'idle' });
      return;
    }
    let live = true;
    setPrepared({ state: 'reading' });
    // Typing a rate reads the file again, so wait for a pause in typing before starting a large read.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = kind === 'durations' ? new Promise<void>((resolve) => { timer = setTimeout(resolve, 250); }) : Promise.resolve();
    (async () => {
      await wait;
      if (!live) return;
      if (kind === 'workspace') {
        if (file.size > HISTORY_LIMITS.fileBytes) {
          setPrepared({ state: 'workspace-failed', fileName: file.name, issues: [{ path: file.name, message: `expected a file of at most ${HISTORY_LIMITS.fileBytes / (1024 * 1024)} MB, got ${(file.size / (1024 * 1024)).toFixed(1)} MB` }] });
          return;
        }
        const text = typeof file.text === 'function' ? await file.text() : await new Promise<string>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(file); });
        const parsed = parseWorkspaceText(text, file.name);
        if (live) setPrepared(parsed.ok ? { state: 'workspace', data: parsed.data } : { state: 'workspace-failed', fileName: file.name, issues: parsed.issues });
        return;
      }
      const number = (text: string) => (text.trim() === '' ? null : Number(text));
      const result = await importFile(
        file,
        kind === 'jobs'
          ? { kind: 'jobs' }
          : { kind: 'durations', options: { queue: queueName, perMinute: number(perMinute), peakPerMinute: number(peak) } }
      );
      if (live) setPrepared(result.ok ? { state: 'jobs', result } : { state: 'failed', message: result.message, problems: result.problems });
    })().catch((reason: unknown) => {
      if (live) setPrepared({ state: 'failed', message: reason instanceof Error ? reason.message : `${file.name} could not be read.`, problems: [] });
    });
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [file, kind, queueName, perMinute, peak]);

  const choose = (next: File | undefined) => {
    setError('');
    setFile(next ?? null);
    if (next && kind === 'durations' && queueName === '') setQueueName(next.name.replace(/\.[^.]*$/, '').slice(0, 64));
  };
  const chooseKind = (next: ImportKind) => {
    if (next === kind) return;
    setKind(next);
    setFile(null);
    setError('');
    if (fileRef.current) fileRef.current.value = '';
  };

  const replaced = prepared.state === 'jobs' ? replacedBy(state.data, prepared.result.queues) : [];
  const ready = prepared.state === 'jobs' || prepared.state === 'workspace';
  const confirmLabel = prepared.state === 'workspace'
    ? (state.data ? 'Replace workspace' : 'Import workspace')
    : replaced.length > 0 ? 'Replace and import' : 'Import into workspace';

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      if (prepared.state === 'workspace') {
        await replaceWorkspace(prepared.data);
        onImported(`Loaded ${describeWorkspace(prepared.data)} from ${file?.name ?? 'the file'}.`);
      } else if (prepared.state === 'jobs') {
        const { report, queues } = prepared.result;
        await addImport(queues, {
          at: new Date().toISOString(),
          file: report.fileName,
          format: report.format,
          queues: queues.map((queue) => queue.name),
          rowsRead: report.rowsRead,
          rowsSkipped: report.rowsSkipped,
          problems: report.problems,
          problemsHidden: report.problemsHidden,
        });
        onImported(`Imported ${formatCount(queues.length, 'queue')} from ${report.fileName}.`);
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The workspace could not be saved. Your current workspace was kept.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Import into workspace"
      onClose={onClose}
      initialFocusRef={fileRef}
      wide
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => void confirm()} disabled={!ready || busy}>
            {busy ? 'Saving' : confirmLabel}
          </button>
        </>
      }
    >
      <fieldset className="planner-window">
        <legend className="field-label">What to import</legend>
        <div className="segmented">
          {(Object.keys(KIND_TEXT) as ImportKind[]).map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => chooseKind(k)}>{KIND_TEXT[k].label}</button>
          ))}
        </div>
      </fieldset>

      {kind === 'jobs' && (
        <p className="section-note">
          {'A CSV with one row per finished job and the header '}
          <code>{JOB_HEADER.join(',')}</code>
          {', and optionally '}
          <code>priority</code>
          {'. Status is ok, failed or dead. Times are ISO 8601 or epoch milliseconds, and a time with no zone is read as UTC. '}
          {`Up to ${HISTORY_LIMITS.fileBytes / (1024 * 1024)} MB. A few bad rows are skipped and listed with their line numbers.`}
        </p>
      )}
      {kind === 'durations' && (
        <p className="section-note">
          {`A text file with one run time in milliseconds per line, and optionally a first line of duration_ms. Up to ${HISTORY_LIMITS.fileBytes / (1024 * 1024)} MB. A durations file has no arrival times, so enter the jobs per minute if you know them.`}
        </p>
      )}
      {kind === 'workspace' && (
        <p className="section-note">
          A workspace file exported from this page. Importing it replaces everything saved in this browser, including planner settings.
        </p>
      )}

      <div className="field">
        <label className="field-label" htmlFor="import-file">{KIND_TEXT[kind].label}</label>
        <input id="import-file" ref={fileRef} type="file" accept={KIND_TEXT[kind].accept} disabled={busy} onChange={(e) => choose(e.target.files?.[0])} />
      </div>

      {kind === 'durations' && (
        <div className="planner-grid import-fields">
          <div className="field">
            <label className="field-label" htmlFor="import-queue">Queue name</label>
            <input id="import-queue" type="text" maxLength={64} value={queueName} onChange={(e) => setQueueName(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="import-rate">Jobs per minute (optional)</label>
            <input id="import-rate" type="number" inputMode="decimal" min="0" step="any" value={perMinute} onChange={(e) => setPerMinute(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="import-peak">Jobs in the busiest minute (optional)</label>
            <input id="import-peak" type="number" inputMode="decimal" min="0" step="any" value={peak} onChange={(e) => setPeak(e.target.value)} />
          </div>
        </div>
      )}

      <div role="status" className="import-status">
        {prepared.state === 'reading' && <p>{`Reading ${file?.name ?? 'the file'}.`}</p>}
        {prepared.state === 'jobs' && (
          <>
            <p>
              <strong>{prepared.result.report.fileName}</strong>
              {`: ${formatCount(prepared.result.report.rowsRead - prepared.result.report.rowsSkipped, 'row')} read for ${formatCount(prepared.result.queues.length, 'queue')} (${prepared.result.queues.map(queueLine).join(', ')})`}
              {prepared.result.report.rowsSkipped > 0 ? `, ${formatCount(prepared.result.report.rowsSkipped, 'row')} skipped.` : '.'}
            </p>
            <p>
              {replaced.length > 0
                ? `Importing replaces ${formatCount(replaced.length, 'saved queue')}: ${replaced.map(queueLine).join(', ')}. Planner settings for them are kept.`
                : state.problem
                  ? 'Importing replaces the saved workspace that cannot be read.'
                  : state.data
                    ? `Importing adds to your workspace (${describeWorkspace(state.data)} now).`
                    : 'Importing creates your workspace from it.'}
            </p>
          </>
        )}
        {prepared.state === 'workspace' && (
          <p>
            {`The file holds ${describeWorkspace(prepared.data)}. `}
            {state.data
              ? `Importing replaces your saved workspace (${describeWorkspace(state.data)}) with these. Export a backup first if you need the old one.`
              : 'Importing creates your workspace from it.'}
          </p>
        )}
      </div>

      {prepared.state === 'jobs' && prepared.result.report.problems.length > 0 && (
        <div className="problem-box">
          <p>
            <strong>{`${formatCount(prepared.result.report.rowsSkipped, 'row')} skipped.`}</strong>
            {' They are not part of the numbers.'}
          </p>
          <ul className="problem-list" tabIndex={0} aria-label="Skipped rows">
            {prepared.result.report.problems.map((problem) => (
              <li key={`${problem.line}-${problem.message}`}>{`Line ${problem.line}: ${problem.message}`}</li>
            ))}
          </ul>
          {prepared.result.report.problemsHidden > 0 && <p className="section-note">{`${formatCount(prepared.result.report.problemsHidden, 'more row')} skipped for other lines.`}</p>}
        </div>
      )}
      {prepared.state === 'failed' && (
        <div role="alert" className="problem-box is-bad">
          <p><strong>Nothing was imported.</strong>{` ${prepared.message}`}</p>
          {prepared.problems.length > 0 && (
            <ul className="problem-list" tabIndex={0} aria-label="Problems found">
              {prepared.problems.map((problem) => <li key={`${problem.line}-${problem.message}`}>{`Line ${problem.line}: ${problem.message}`}</li>)}
            </ul>
          )}
        </div>
      )}
      {prepared.state === 'workspace-failed' && (
        <div role="alert" className="problem-box is-bad">
          <p><strong>{`${prepared.fileName} is not a usable workspace file.`}</strong> Nothing was changed.</p>
          <ul className="problem-list" tabIndex={0} aria-label="Problems found">
            {prepared.issues.map((issue) => <li key={formatIssue(issue)}>{formatIssue(issue)}</li>)}
          </ul>
        </div>
      )}
      {error && <p role="alert" className="is-bad">{error}</p>}
    </Dialog>
  );
};

interface WorkspaceBarProps {
  importing: ImportKind | null;
  onImporting: (kind: ImportKind | null) => void;
}

const PERSISTENCE_TEXT: Record<Persistence, string> = {
  unknown: '',
  persistent: 'Storage is persistent: the browser will not clear this workspace when space runs low.',
  'best-effort': 'Storage is not persistent: the browser may clear this workspace when space runs low. Export a backup file now and then.',
  unsupported: 'This browser cannot promise to keep the workspace when space runs low. Export a backup file to keep it.',
};

/** Switch between sample data and your own workspace, import files, export a backup and clear the workspace. */
export const WorkspaceBar: React.FC<WorkspaceBarProps> = ({ importing, onImporting }) => {
  const state = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  // Clearing the workspace removes the button that opened its dialog; focus goes here instead of the page body.
  const importButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    void initializeWorkspace().catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : 'Browser storage is unavailable. Check storage permissions and keep exported backups.');
    });
  }, []);

  const run = async (action: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The operation failed. Your data was kept.');
    } finally {
      setBusy(false);
    }
  };

  const exportWorkspace = () =>
    run(async () => {
      if (!state.data) throw new Error('There is nothing to export yet. Import a job history file first.');
      downloadFile('flowqueue-workspace.json', serializeWorkspace(state.data), 'application/json');
      await markBackedUp();
      setFlash(`Exported ${describeWorkspace(state.data)} to flowqueue-workspace.json.`);
    });

  return (
    <section className="workspace-bar" aria-label="Workspace">
      <div className="workspace-controls">
        <div className="field workspace-mode">
          <label className="field-label" htmlFor="workspace-data-source">Data source</label>
          <select
            id="workspace-data-source"
            value={state.mode}
            disabled={busy}
            onChange={(e) => void run(() => chooseWorkspaceMode(e.target.value as WorkspaceMode))}
          >
            <option value="sample">Sample data</option>
            <option value="workspace">Your workspace</option>
          </select>
        </div>
        <button ref={importButtonRef} type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setFlash(''); onImporting('jobs'); }}>
          <Upload size={16} strokeWidth={1.75} aria-hidden="true" />
          Import job history
        </button>
        {state.data && (
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void exportWorkspace()}>
            <Download size={16} strokeWidth={1.75} aria-hidden="true" />
            Export workspace
          </button>
        )}
        {(state.data || state.problem) && (
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setClearing(true)}>
            <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
            Clear workspace
          </button>
        )}
      </div>

      <p className="workspace-note">
        Your data stays in this browser: nothing is uploaded. This page plans from files you import. It does not sit in front of live
        queues, and webhooks cannot be delivered from the browser.
      </p>
      <div role="status" className="workspace-status">
        {flash && <p className="workspace-note">{flash}</p>}
        {state.data && state.unbacked && (
          <p className="workspace-note">
            Changes are saved in this browser only.{' '}
            <button type="button" className="link-btn" disabled={busy} onClick={() => void exportWorkspace()}>Export a backup file</button>
          </p>
        )}
        {state.data && PERSISTENCE_TEXT[state.persistence] && <p className="workspace-note">{PERSISTENCE_TEXT[state.persistence]}</p>}
        {state.notice && (
          <p className="workspace-note">
            {state.notice}{' '}
            <button type="button" className="link-btn" onClick={dismissNotice}>Dismiss</button>
          </p>
        )}
      </div>
      {state.problem && <p role="alert" className="is-bad workspace-note">{state.problem}</p>}
      {error && !importing && <p role="alert" className="is-bad workspace-note">{error}</p>}

      {importing && (
        <ImportDialog
          key={importing}
          initialKind={importing}
          onClose={() => onImporting(null)}
          onImported={setFlash}
        />
      )}
      {clearing && (
        <ConfirmDialog
          title="Clear workspace"
          confirmLabel="Clear workspace"
          busy={busy}
          fallbackFocusRef={importButtonRef}
          onClose={() => setClearing(false)}
          onConfirm={() => {
            void run(async () => {
              await removeWorkspace();
              setClearing(false);
              setFlash('Workspace cleared.');
            });
          }}
        >
          <p>
            {state.data
              ? `This removes ${describeWorkspace(state.data)} and their planner settings from this browser. It cannot be undone.${state.unbacked ? ' You have changes that were not exported.' : ''}`
              : 'This removes the saved workspace that cannot be read. It cannot be undone.'}
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
};

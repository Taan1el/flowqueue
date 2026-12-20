import { HISTORY_LIMITS, type ImportProblem } from './historyFile.js';
import type { QueueHistory } from './historyStats.js';
import {
  clearWorkspace,
  loadMode,
  loadWorkspace,
  saveMode,
  saveWorkspace,
  SavedWorkspaceError,
  subscribeToOtherTabs,
  WorkspaceConflictError,
  type WorkspaceMode,
} from './workspace.js';

export type { WorkspaceMode } from './workspace.js';

/** Planner values kept per queue: the fields typed in, and the two sizing settings. */
export interface PlannerSettings {
  /** Planner fields the person changed, by field id. A field that was never changed is not stored. */
  values: Record<string, string>;
  targetWaitSec?: string;
  burstJobs?: string;
}

/** One import, as listed in the log. */
export interface ImportRecord {
  /** ISO time of the import. */
  at: string;
  file: string;
  format: 'jobs' | 'durations';
  queues: string[];
  rowsRead: number;
  rowsSkipped: number;
  problems: ImportProblem[];
  problemsHidden: number;
}

export interface WorkspaceData {
  queues: QueueHistory[];
  /** Newest first. */
  imports: ImportRecord[];
  settings: Record<string, PlannerSettings>;
}

export const WORKSPACE_FORMAT = 'flowqueue-workspace';
export const MAX_IMPORT_RECORDS = 30;
const SETTING_FIELDS = ['concurrency', 'maxRuns', 'backoff', 'arrivals', 'runSeconds', 'failurePercent', 'lease', 'pollMs', 'batchSize'];

export interface WorkspaceIssue {
  path: string;
  message: string;
}

export const formatIssue = (issue: WorkspaceIssue) => `${issue.path}: ${issue.message}`;

// ---- validation --------------------------------------------------------------

type Obj = Record<string, unknown>;

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'string') return `"${value.length > 30 ? `${value.slice(0, 30)}...` : value}"`;
  return typeof value === 'object' ? 'an object' : String(value);
}

class Check {
  issues: WorkspaceIssue[] = [];

  add(path: string, message: string): void {
    if (this.issues.length < 20) this.issues.push({ path, message });
  }

  obj(value: unknown, path: string): Obj | null {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Obj;
    this.add(path, `expected an object, got ${describe(value)}`);
    return null;
  }

  list(value: unknown, path: string, max: number): unknown[] | null {
    if (!Array.isArray(value)) {
      this.add(path, `expected a list, got ${describe(value)}`);
      return null;
    }
    if (value.length > max) {
      this.add(path, `expected at most ${max.toLocaleString('en-US')} entries, got ${value.length.toLocaleString('en-US')}`);
      return null;
    }
    return value;
  }

  num(value: unknown, path: string, min: number, max: number, whole = false): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value))) return value;
    this.add(path, `expected ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}, got ${describe(value)}`);
    return min;
  }

  str(value: unknown, path: string, max: number, allowEmpty = false): string {
    if (typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0)) return value;
    this.add(path, `expected ${allowEmpty ? 'text' : 'non-empty text'} of at most ${max} characters, got ${describe(value)}`);
    return '';
  }
}

const MINUTE_MAX = Math.floor(Date.UTC(2100, 0, 1) / 60_000);
const COUNT_MAX = HISTORY_LIMITS.rows;

function checkDuration(check: Check, value: unknown, path: string): QueueHistory['duration'] {
  if (value === null) return null;
  const o = check.obj(value, path);
  if (!o) return null;
  const big = HISTORY_LIMITS.runMs;
  return {
    count: check.num(o.count, `${path}.count`, 1, COUNT_MAX, true),
    meanMs: check.num(o.meanMs, `${path}.meanMs`, 0, big),
    stdMs: check.num(o.stdMs, `${path}.stdMs`, 0, big),
    minMs: check.num(o.minMs, `${path}.minMs`, 0, big),
    maxMs: check.num(o.maxMs, `${path}.maxMs`, 0, big),
    p50Ms: check.num(o.p50Ms, `${path}.p50Ms`, 0, big),
    p95Ms: check.num(o.p95Ms, `${path}.p95Ms`, 0, big),
    p99Ms: check.num(o.p99Ms, `${path}.p99Ms`, 0, big),
  };
}

function pairs(check: Check, value: unknown, path: string, firstMax: number, secondMax: number): [number, number][] {
  const list = check.list(value, path, COUNT_MAX);
  if (!list) return [];
  const out: [number, number][] = [];
  let previous = -Infinity;
  list.forEach((entry, index) => {
    const where = `${path}[${index}]`;
    if (!Array.isArray(entry) || entry.length !== 2) {
      check.add(where, `expected a pair of numbers, got ${describe(entry)}`);
      return;
    }
    const a = check.num(entry[0], `${where}[0]`, 0, firstMax, true);
    const b = check.num(entry[1], `${where}[1]`, 1, secondMax, true);
    if (a <= previous) check.add(where, 'expected entries in increasing order with no repeats');
    previous = a;
    out.push([a, b]);
  });
  return out;
}

function checkQueue(check: Check, value: unknown, path: string): QueueHistory | null {
  const o = check.obj(value, path);
  if (!o) return null;
  const source = o.source === 'jobs' || o.source === 'durations' ? o.source : null;
  if (!source) check.add(`${path}.source`, `expected "jobs" or "durations", got ${describe(o.source)}`);
  const jobsList = source === 'jobs';
  const statuses = o.statuses === null ? null : (() => {
    const s = check.obj(o.statuses, `${path}.statuses`);
    return s && { ok: check.num(s.ok, `${path}.statuses.ok`, 0, COUNT_MAX, true), failed: check.num(s.failed, `${path}.statuses.failed`, 0, COUNT_MAX, true), dead: check.num(s.dead, `${path}.statuses.dead`, 0, COUNT_MAX, true) };
  })();
  const priorities = o.priorities === null ? null : (() => {
    const s = check.obj(o.priorities, `${path}.priorities`);
    return s && { high: check.num(s.high, `${path}.priorities.high`, 0, COUNT_MAX, true), normal: check.num(s.normal, `${path}.priorities.normal`, 0, COUNT_MAX, true), low: check.num(s.low, `${path}.priorities.low`, 0, COUNT_MAX, true) };
  })();
  const minuteOrNull = (field: 'firstMinute' | 'lastMinute' | 'peakMinute') =>
    o[field] === null ? null : check.num(o[field], `${path}.${field}`, 0, MINUTE_MAX, true);
  const runsRaw = o.runs === null ? null : check.obj(o.runs, `${path}.runs`);
  const waitRaw = o.wait === null ? null : check.obj(o.wait, `${path}.wait`);
  const attempts = o.attempts === null ? null : pairs(check, o.attempts, `${path}.attempts`, HISTORY_LIMITS.attempts, COUNT_MAX);
  const queue: QueueHistory = {
    name: check.str(o.name, `${path}.name`, 64),
    source: source ?? 'jobs',
    file: check.str(o.file, `${path}.file`, 255, true),
    jobs: check.num(o.jobs, `${path}.jobs`, 0, COUNT_MAX, true),
    statuses: statuses ?? null,
    priorities: priorities ?? null,
    firstMinute: minuteOrNull('firstMinute'),
    lastMinute: minuteOrNull('lastMinute'),
    arrivals: pairs(check, o.arrivals, `${path}.arrivals`, MINUTE_MAX, COUNT_MAX),
    avgPerMinute: check.num(o.avgPerMinute, `${path}.avgPerMinute`, 0, 1_000_000),
    peakPerMinute: check.num(o.peakPerMinute, `${path}.peakPerMinute`, 0, 1_000_000),
    peakMinute: minuteOrNull('peakMinute'),
    arrivalsByHand: typeof o.arrivalsByHand === 'boolean' ? o.arrivalsByHand : (check.add(`${path}.arrivalsByHand`, `expected true or false, got ${describe(o.arrivalsByHand)}`), false),
    duration: checkDuration(check, o.duration, `${path}.duration`),
    runs: runsRaw && { total: check.num(runsRaw.total, `${path}.runs.total`, 0, COUNT_MAX * HISTORY_LIMITS.attempts, true), failed: check.num(runsRaw.failed, `${path}.runs.failed`, 0, COUNT_MAX * HISTORY_LIMITS.attempts, true) },
    attempts,
    wait: waitRaw && { count: check.num(waitRaw.count, `${path}.wait.count`, 1, COUNT_MAX, true), p50Ms: check.num(waitRaw.p50Ms, `${path}.wait.p50Ms`, 0, 4e12), p95Ms: check.num(waitRaw.p95Ms, `${path}.wait.p95Ms`, 0, 4e12) },
  };
  if (jobsList && queue.arrivals.length === 0 && queue.jobs > 0) check.add(`${path}.arrivals`, 'expected the arrival minutes of a job history, got an empty list');
  if (queue.runs && queue.runs.failed > queue.runs.total) check.add(`${path}.runs.failed`, `expected at most runs.total (${queue.runs.total}), got ${queue.runs.failed}`);
  return queue;
}

function checkSettings(check: Check, value: unknown, path: string): PlannerSettings | null {
  const o = check.obj(value, path);
  if (!o) return null;
  const values: Record<string, string> = {};
  const raw = check.obj(o.values, `${path}.values`);
  if (raw) {
    for (const [key, entry] of Object.entries(raw)) {
      if (!SETTING_FIELDS.includes(key)) check.add(`${path}.values.${key}`, `expected one of ${SETTING_FIELDS.join(', ')}`);
      else values[key] = check.str(entry, `${path}.values.${key}`, 24);
    }
  }
  const settings: PlannerSettings = { values };
  if (o.targetWaitSec !== undefined) settings.targetWaitSec = check.str(o.targetWaitSec, `${path}.targetWaitSec`, 24);
  if (o.burstJobs !== undefined) settings.burstJobs = check.str(o.burstJobs, `${path}.burstJobs`, 24);
  return settings;
}

function checkImport(check: Check, value: unknown, path: string): ImportRecord | null {
  const o = check.obj(value, path);
  if (!o) return null;
  const problems = check.list(o.problems, `${path}.problems`, HISTORY_LIMITS.problemsKept) ?? [];
  const names = check.list(o.queues, `${path}.queues`, HISTORY_LIMITS.queues) ?? [];
  return {
    at: check.str(o.at, `${path}.at`, 40),
    file: check.str(o.file, `${path}.file`, 255, true),
    format: o.format === 'durations' ? 'durations' : o.format === 'jobs' ? 'jobs' : (check.add(`${path}.format`, `expected "jobs" or "durations", got ${describe(o.format)}`), 'jobs'),
    queues: names.map((name, index) => check.str(name, `${path}.queues[${index}]`, 64)),
    rowsRead: check.num(o.rowsRead, `${path}.rowsRead`, 0, COUNT_MAX, true),
    rowsSkipped: check.num(o.rowsSkipped, `${path}.rowsSkipped`, 0, COUNT_MAX, true),
    problems: problems.map((entry, index) => {
      const p = check.obj(entry, `${path}.problems[${index}]`);
      return { line: p ? check.num(p.line, `${path}.problems[${index}].line`, 1, COUNT_MAX + 1, true) : 1, message: p ? check.str(p.message, `${path}.problems[${index}].message`, 400, true) : '' };
    }),
    problemsHidden: check.num(o.problemsHidden, `${path}.problemsHidden`, 0, COUNT_MAX, true),
  };
}

export type WorkspaceParse = { ok: true; data: WorkspaceData } | { ok: false; issues: WorkspaceIssue[] };

/** Checks the data of a workspace, from storage or from a file, and names every problem with its path. */
export function parseWorkspaceData(value: unknown, root = 'workspace'): WorkspaceParse {
  const check = new Check();
  const o = check.obj(value, root);
  if (!o) return { ok: false, issues: check.issues };
  const queueList = check.list(o.queues, `${root}.queues`, HISTORY_LIMITS.queues) ?? [];
  const importList = check.list(o.imports, `${root}.imports`, MAX_IMPORT_RECORDS) ?? [];
  const queues = queueList.map((entry, index) => checkQueue(check, entry, `${root}.queues[${index}]`)).filter((q): q is QueueHistory => q !== null);
  const names = new Set<string>();
  queues.forEach((queue, index) => {
    if (names.has(queue.name)) check.add(`${root}.queues[${index}].name`, `expected a queue name used once, "${queue.name}" appears twice`);
    names.add(queue.name);
  });
  const imports = importList.map((entry, index) => checkImport(check, entry, `${root}.imports[${index}]`)).filter((r): r is ImportRecord => r !== null);
  const settings: Record<string, PlannerSettings> = {};
  const rawSettings = o.settings === undefined ? {} : check.obj(o.settings, `${root}.settings`) ?? {};
  for (const [name, entry] of Object.entries(rawSettings)) {
    const checked = checkSettings(check, entry, `${root}.settings.${name}`);
    if (checked && names.has(name)) settings[name] = checked;
  }
  return check.issues.length > 0 ? { ok: false, issues: check.issues } : { ok: true, data: { queues, imports, settings } };
}

/** The text of a workspace file. Identical data always gives identical text. */
export function serializeWorkspace(data: WorkspaceData): string {
  return `${JSON.stringify({ format: WORKSPACE_FORMAT, version: 1, ...data }, null, 2)}\n`;
}

/** Reads a workspace file, with a message that names the file and the path of whatever is wrong. */
export function parseWorkspaceText(text: string, fileName: string): WorkspaceParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, issues: [{ path: fileName, message: `expected JSON from a FlowQueue workspace export (${error instanceof Error ? error.message : 'invalid text'})` }] };
  }
  const o = value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
  if (!o || o.format !== WORKSPACE_FORMAT) {
    return { ok: false, issues: [{ path: `${fileName} format`, message: `expected "${WORKSPACE_FORMAT}", got ${describe(o?.format)}. This is not a workspace exported from FlowQueue` }] };
  }
  if (o.version !== 1) return { ok: false, issues: [{ path: `${fileName} version`, message: `expected 1, got ${describe(o.version)}` }] };
  return parseWorkspaceData(o, fileName);
}

// ---- state -------------------------------------------------------------------

/** What is stored under the workspace key. `backedUp` is false after any change and true once the workspace was exported or read from a file. */
interface StoredWorkspace {
  version: 1;
  data: unknown;
  backedUp: boolean;
}

export interface WorkspaceState {
  ready: boolean;
  mode: WorkspaceMode;
  /** Null until the person imports a file. */
  data: WorkspaceData | null;
  /** True while the workspace holds changes that no exported file has. */
  unbacked: boolean;
  /** Set when another tab saved the workspace and this tab picked up the change. */
  notice: string;
  /** Set when a workspace is saved in this browser but cannot be read. Clearing it, or importing a file, replaces it. */
  problem: string;
  /** Whether the browser promises to keep the saved workspace when space runs low. */
  persistence: Persistence;
}

export type Persistence = 'unknown' | 'persistent' | 'best-effort' | 'unsupported';

let state: WorkspaceState = { ready: false, mode: 'sample', data: null, unbacked: false, notice: '', problem: '', persistence: 'unknown' };
let persistenceAsked = false;
let revision = 0;
let ready: Promise<void> | undefined;
let stopListening: (() => void) | undefined;
const listeners = new Set<() => void>();

export function subscribeWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A new object whenever anything changes, so it can be used with useSyncExternalStore. */
export function workspaceState(): WorkspaceState { return state; }

function publish(patch: Partial<WorkspaceState>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

/**
 * Reads whether storage is persistent and, when `ask` is set, asks the browser to make it so.
 * The ask happens once, after the first successful save, because browsers decide on the basis
 * of use and some show a prompt.
 */
async function checkPersistence(ask: boolean): Promise<void> {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (!storage || typeof storage.persist !== 'function') {
    publish({ persistence: 'unsupported' });
    return;
  }
  try {
    let persistent = typeof storage.persisted === 'function' ? await storage.persisted() : false;
    if (!persistent && ask) persistent = await storage.persist();
    publish({ persistence: persistent ? 'persistent' : 'best-effort' });
  } catch {
    publish({ persistence: 'best-effort' });
  }
}

function restore(saved: StoredWorkspace): { data: WorkspaceData; backedUp: boolean } {
  if (!saved || saved.version !== 1 || typeof saved.backedUp !== 'boolean') {
    throw new SavedWorkspaceError('The saved workspace in this browser has an unsupported format. Clear it to start again, or import a job history file to replace it.');
  }
  const parsed = parseWorkspaceData(saved.data, 'saved workspace');
  if (!parsed.ok) {
    throw new SavedWorkspaceError(`The saved workspace in this browser cannot be read (${formatIssue(parsed.issues[0])}). Clear it to start again, or import a job history file to replace it.`);
  }
  return { data: parsed.data, backedUp: saved.backedUp };
}

async function readAll(): Promise<void> {
  const mode = await loadMode();
  let saved: { data: StoredWorkspace; revision: number } | null;
  try {
    saved = await loadWorkspace<StoredWorkspace>();
  } catch (error) {
    if (!(error instanceof SavedWorkspaceError)) throw error;
    // The record exists but is not usable: report it, and let Clear workspace or an import replace it.
    publish({ ready: true, mode, data: null, unbacked: false, problem: error.message });
    return;
  }
  if (!saved) {
    revision = 0;
    publish({ ready: true, mode, data: null, unbacked: false, problem: '' });
    return;
  }
  try {
    const restored = restore(saved.data);
    revision = saved.revision;
    publish({ ready: true, mode, data: restored.data, unbacked: !restored.backedUp, problem: '' });
    if (!persistenceAsked) void checkPersistence(false);
  } catch (error) {
    if (!(error instanceof SavedWorkspaceError)) throw error;
    revision = saved.revision;
    publish({ ready: true, mode, data: null, unbacked: false, problem: error.message });
  }
}

/** Another tab saved the workspace: take its version. Edits made here are already saved, so none are lost. */
async function followOtherTab(): Promise<void> {
  try {
    const before = revision;
    await readAll();
    if (revision !== before) publish({ notice: 'Another tab changed this workspace. This tab now shows the latest saved version.' });
  } catch {
    // The next explicit read reports the problem.
  }
}

export function initializeWorkspace(): Promise<void> {
  ready ??= (async () => {
    await readAll();
    stopListening ??= subscribeToOtherTabs(() => { void followOtherTab(); });
  })().catch((error: unknown) => { ready = undefined; throw error; });
  return ready;
}

export function dismissNotice(): void {
  if (state.notice) publish({ notice: '' });
}

export async function chooseWorkspaceMode(next: WorkspaceMode): Promise<void> {
  await initializeWorkspace();
  await saveMode(next);
  publish({ mode: next, notice: '' });
}

async function conflictFallback(error: unknown): Promise<never> {
  if (error instanceof WorkspaceConflictError) {
    try { await readAll(); } catch { /* the error below is the one to show */ }
  }
  throw error;
}

/** Writes the data as the next revision. `backedUp` is true only for data that also exists as a file. */
async function persist(data: WorkspaceData, backedUp: boolean, options: { mode?: WorkspaceMode; strict: boolean }): Promise<void> {
  const stored: StoredWorkspace = { version: 1, data, backedUp };
  try {
    revision = await saveWorkspace(stored, { mode: options.mode, expectedRevision: options.strict ? revision : undefined });
  } catch (error) {
    return conflictFallback(error);
  }
  publish({ ...(options.mode ? { mode: options.mode } : {}), data, unbacked: !backedUp, notice: '', problem: '' });
  if (!persistenceAsked) {
    persistenceAsked = true;
    void checkPersistence(true);
  }
}

const emptyData = (): WorkspaceData => ({ queues: [], imports: [], settings: {} });

/** Queue names an import would replace, with what each holds now. */
export function replacedBy(data: WorkspaceData | null, incoming: QueueHistory[]): QueueHistory[] {
  if (!data) return [];
  const names = new Set(incoming.map((queue) => queue.name));
  return data.queues.filter((queue) => names.has(queue.name));
}

/**
 * Adds the queues of one import to the workspace. A queue with the same name is
 * replaced and keeps its planner settings.
 */
export async function addImport(queues: QueueHistory[], record: ImportRecord): Promise<void> {
  await initializeWorkspace().catch(() => undefined);
  const current = state.data ?? emptyData();
  const names = new Set(queues.map((queue) => queue.name));
  const kept = current.queues.filter((queue) => !names.has(queue.name));
  const total = kept.length + queues.length;
  if (total > HISTORY_LIMITS.queues) {
    throw new Error(`The workspace would hold ${total} queues, and the limit is ${HISTORY_LIMITS.queues}. Clear the workspace or import fewer queues.`);
  }
  const next: WorkspaceData = {
    queues: [...kept, ...queues].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    imports: [record, ...current.imports].slice(0, MAX_IMPORT_RECORDS),
    settings: current.settings,
  };
  await persist(next, false, { mode: 'workspace', strict: state.data !== null });
}

/** Replaces the whole workspace with the data of a workspace file. The file is the backup, so nothing is left unbacked. */
export async function replaceWorkspace(data: WorkspaceData): Promise<void> {
  // An explicit import can replace an unreadable saved workspace.
  await initializeWorkspace().catch(() => undefined);
  await persist(data, true, { mode: 'workspace', strict: false });
}

/** Saves the planner settings of one queue. The save is refused if another tab saved first. */
export async function saveSettings(queueName: string, settings: PlannerSettings): Promise<void> {
  await initializeWorkspace();
  const current = state.data;
  if (!current || !current.queues.some((queue) => queue.name === queueName)) return;
  await persist({ ...current, settings: { ...current.settings, [queueName]: settings } }, false, { strict: true });
}

/** Records that the workspace was written to a file, so the backup reminder goes away. */
export async function markBackedUp(): Promise<void> {
  await initializeWorkspace();
  if (!state.data) return;
  await persist(state.data, true, { strict: true });
}

export async function removeWorkspace(): Promise<void> {
  // A workspace that cannot be read must still be possible to clear.
  await initializeWorkspace().catch(() => undefined);
  revision = await clearWorkspace();
  ready = Promise.resolve();
  publish({ ready: true, data: null, unbacked: false, notice: '', problem: '' });
}

/** Test helper: stops listening to other tabs. */
export function stopWorkspaceListening(): void {
  stopListening?.();
  stopListening = undefined;
}

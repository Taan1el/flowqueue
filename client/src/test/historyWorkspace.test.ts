// @vitest-environment node
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportRecord, WorkspaceData } from '../local/historyWorkspace.js';
import { fixtureHistory } from './historyFixture.js';

const record = (file = 'jobs.csv', queues = ['orders']): ImportRecord => ({
  at: '2026-03-02T10:30:00.000Z', file, format: 'jobs', queues, rowsRead: 20, rowsSkipped: 1,
  problems: [{ line: 7, message: 'status "x" must be ok, failed or dead' }], problemsHidden: 0,
});

async function load() {
  return import('../local/historyWorkspace.js');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
});

describe('workspace state', () => {
  it('starts empty in sample mode, and an import starts the workspace and switches to it', async () => {
    const workspace = await load();
    await workspace.initializeWorkspace();
    expect(workspace.workspaceState()).toMatchObject({ ready: true, mode: 'sample', data: null, unbacked: false, problem: '' });
    await workspace.addImport([fixtureHistory()], record());
    const state = workspace.workspaceState();
    expect(state.mode).toBe('workspace');
    expect(state.data?.queues.map((q) => q.name)).toEqual(['orders']);
    expect(state.data?.imports).toHaveLength(1);
    expect(state.unbacked).toBe(true);
  });

  it('keeps the workspace across a reload of the page', async () => {
    let workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await workspace.saveSettings('orders', { values: { concurrency: '9' }, targetWaitSec: '12' });
    vi.resetModules();
    workspace = await load();
    await workspace.initializeWorkspace();
    const state = workspace.workspaceState();
    expect(state.mode).toBe('workspace');
    expect(state.data?.queues[0]).toEqual(fixtureHistory());
    expect(state.data?.settings.orders).toEqual({ values: { concurrency: '9' }, targetWaitSec: '12' });
    expect(state.unbacked).toBe(true);
  });

  it('replaces a queue of the same name, keeps its settings and keeps the other queues', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory('orders'), fixtureHistory('mail')], record('a.csv', ['mail', 'orders']));
    await workspace.saveSettings('orders', { values: { backoff: '5' } });
    const again = { ...fixtureHistory('orders'), jobs: 21 };
    expect(workspace.replacedBy(workspace.workspaceState().data, [again]).map((q) => q.name)).toEqual(['orders']);
    await workspace.addImport([again], record('b.csv'));
    const data = workspace.workspaceState().data!;
    expect(data.queues.map((q) => [q.name, q.jobs])).toEqual([['mail', 20], ['orders', 21]]);
    expect(data.settings.orders).toEqual({ values: { backoff: '5' } });
    expect(data.imports.map((i) => i.file)).toEqual(['b.csv', 'a.csv']);
  });

  it('refuses an import that would pass the queue limit and keeps the workspace', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory('a')], record());
    const many = Array.from({ length: 100 }, (_, i) => fixtureHistory(`q${i}`));
    await expect(workspace.addImport(many, record())).rejects.toThrow('The workspace would hold 101 queues, and the limit is 100.');
    expect(workspace.workspaceState().data?.queues).toHaveLength(1);
  });

  it('tracks the backup reminder: set by changes, cleared by an export, set again by a settings change', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    expect(workspace.workspaceState().unbacked).toBe(true);
    await workspace.markBackedUp();
    expect(workspace.workspaceState().unbacked).toBe(false);
    await workspace.saveSettings('orders', { values: {} });
    expect(workspace.workspaceState().unbacked).toBe(true);
  });

  it('clears the workspace and leaves the mode alone', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await workspace.removeWorkspace();
    expect(workspace.workspaceState()).toMatchObject({ data: null, unbacked: false, mode: 'workspace' });
    vi.resetModules();
    const fresh = await load();
    await fresh.initializeWorkspace();
    expect(fresh.workspaceState().data).toBeNull();
  });

  it('is not overwritten when the mode goes back to sample data', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await workspace.chooseWorkspaceMode('sample');
    expect(workspace.workspaceState()).toMatchObject({ mode: 'sample' });
    expect(workspace.workspaceState().data?.queues).toHaveLength(1);
    await workspace.chooseWorkspaceMode('workspace');
    expect(workspace.workspaceState().data?.queues[0].name).toBe('orders');
  });

  it('shows the latest version when another tab saved first, and refuses the stale change', async () => {
    const workspace = await load();
    const storage = await import('../local/workspace.js');
    await workspace.addImport([fixtureHistory()], record());
    // Another tab saves a newer version of the same record.
    const stored = (await storage.loadWorkspace<{ version: 1; data: WorkspaceData; backedUp: boolean }>())!;
    await storage.saveWorkspace({ ...stored.data, data: { ...stored.data.data, settings: { orders: { values: { backoff: '9' } } } } }, { expectedRevision: stored.revision });
    await expect(workspace.saveSettings('orders', { values: { backoff: '1' } })).rejects.toBeInstanceOf(storage.WorkspaceConflictError);
    expect(workspace.workspaceState().data?.settings.orders).toEqual({ values: { backoff: '9' } });
  });

  it('reports a saved workspace it cannot read, and a clear or an import replaces it', async () => {
    const workspace = await load();
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ version: 1, backedUp: false, data: { queues: [{ name: 'orders', source: 'jobs' }], imports: [], settings: {} } });
    await workspace.initializeWorkspace();
    const state = workspace.workspaceState();
    expect(state.data).toBeNull();
    expect(state.problem).toMatch(/^The saved workspace in this browser cannot be read \(saved workspace\.queues\[0\]\./);
    expect(state.problem).toMatch(/Clear it to start again/);

    await workspace.removeWorkspace();
    expect(workspace.workspaceState().problem).toBe('');

    await storage.saveWorkspace({ version: 7, whatever: true });
    vi.resetModules();
    const again = await load();
    await again.initializeWorkspace();
    expect(again.workspaceState().problem).toMatch(/unsupported format/);
    await again.addImport([fixtureHistory()], record());
    expect(again.workspaceState()).toMatchObject({ problem: '', mode: 'workspace' });
    expect(again.workspaceState().data?.queues).toHaveLength(1);
  });
});

describe('workspace file', () => {
  const data = (): WorkspaceData => ({
    queues: [fixtureHistory('mail'), fixtureHistory('orders')],
    imports: [record('jobs.csv', ['mail', 'orders'])],
    settings: { orders: { values: { concurrency: '4', arrivals: '2.5' }, targetWaitSec: '20', burstJobs: '30' } },
  });

  it('exports and reads back the same workspace, and the same text again', async () => {
    const workspace = await load();
    const text = workspace.serializeWorkspace(data());
    const back = workspace.parseWorkspaceText(text, 'flowqueue-workspace.json');
    expect(back).toEqual({ ok: true, data: data() });
    expect(workspace.serializeWorkspace((back as { data: WorkspaceData }).data)).toBe(text);
  });

  it('names the file, the path and the expected value for each problem', async () => {
    const workspace = await load();
    const check = (change: (o: Record<string, any>) => void) => {
      const value = JSON.parse(workspace.serializeWorkspace(data()));
      change(value);
      const result = workspace.parseWorkspaceText(JSON.stringify(value), 'backup.json');
      return result.ok ? [] : result.issues.map(workspace.formatIssue);
    };
    expect(workspace.parseWorkspaceText('not json', 'backup.json')).toMatchObject({ ok: false, issues: [{ path: 'backup.json' }] });
    expect(check((o) => { o.format = 'other'; })).toEqual(['backup.json format: expected "flowqueue-workspace", got "other". This is not a workspace exported from FlowQueue']);
    expect(check((o) => { o.version = 2; })).toEqual(['backup.json version: expected 1, got 2']);
    expect(check((o) => { o.queues[1].duration.p95Ms = 'slow'; })).toEqual(['backup.json.queues[1].duration.p95Ms: expected a number from 0 to 86400000, got "slow"']);
    expect(check((o) => { o.queues[0].source = 'api'; })).toContain('backup.json.queues[0].source: expected "jobs" or "durations", got "api"');
    expect(check((o) => { o.queues[1].name = 'mail'; })).toEqual(['backup.json.queues[1].name: expected a queue name used once, "mail" appears twice']);
    expect(check((o) => { o.queues[0].arrivals[1][1] = 0; })).toEqual(['backup.json.queues[0].arrivals[1][1]: expected a whole number from 1 to 400000, got 0']);
    expect(check((o) => { o.settings.orders.values.cpu = '4'; })).toEqual(['backup.json.settings.orders.values.cpu: expected one of concurrency, maxRuns, backoff, arrivals, runSeconds, failurePercent, lease, pollMs, batchSize']);
    expect(check((o) => { delete o.queues; })).toEqual(['backup.json.queues: expected a list, got undefined']);
  });

  it('replaces the whole workspace from a file, and the file counts as a backup', async () => {
    const workspace = await load();
    await workspace.addImport([fixtureHistory('old')], record());
    await workspace.replaceWorkspace(data());
    const state = workspace.workspaceState();
    expect(state.data?.queues.map((q) => q.name)).toEqual(['mail', 'orders']);
    expect(state.unbacked).toBe(false);
  });
});

describe('keeping the workspace', () => {
  const storageStub = (persisted: boolean, grant: boolean) => {
    const persist = vi.fn(async () => grant);
    vi.stubGlobal('navigator', { storage: { persist, persisted: vi.fn(async () => persisted) } });
    return persist;
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('asks the browser for persistent storage once, after the first successful save', async () => {
    const persist = storageStub(false, true);
    const workspace = await load();
    await workspace.initializeWorkspace();
    expect(persist).not.toHaveBeenCalled();
    expect(workspace.workspaceState().persistence).toBe('unknown');
    await workspace.addImport([fixtureHistory()], record());
    await settled();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(workspace.workspaceState().persistence).toBe('persistent');
    await workspace.saveSettings('orders', { values: { backoff: '5' } });
    await settled();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('reports a refusal plainly as not persistent', async () => {
    storageStub(false, false);
    const workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await settled();
    expect(workspace.workspaceState().persistence).toBe('best-effort');
  });

  it('reads the current state when a saved workspace is loaded, without asking again', async () => {
    let persist = storageStub(false, true);
    let workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await settled();
    vi.resetModules();
    persist = storageStub(true, true);
    workspace = await load();
    await workspace.initializeWorkspace();
    await settled();
    expect(persist).not.toHaveBeenCalled();
    expect(workspace.workspaceState().persistence).toBe('persistent');
  });

  it('says so when the browser has no persistence call', async () => {
    vi.stubGlobal('navigator', {});
    const workspace = await load();
    await workspace.addImport([fixtureHistory()], record());
    await settled();
    expect(workspace.workspaceState().persistence).toBe('unsupported');
  });

  it('keeps what is on screen and says what to do when the browser is full', async () => {
    const persist = storageStub(false, true);
    const workspace = await load();
    await workspace.addImport([fixtureHistory('orders')], record());
    await settled();
    persist.mockClear();
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    const failure = await workspace.addImport([fixtureHistory('mail')], record('b.csv', ['mail'])).catch((error: unknown) => error);
    expect((failure as Error).message).toMatch(/no room left.*Export a backup file/);
    // The workspace shown is still the last one that was saved, and nothing asked for persistence again.
    expect(workspace.workspaceState().data?.queues.map((q) => q.name)).toEqual(['orders']);
    expect(persist).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    await workspace.addImport([fixtureHistory('mail')], record('b.csv', ['mail']));
    expect(workspace.workspaceState().data?.queues.map((q) => q.name)).toEqual(['mail', 'orders']);
  });
});

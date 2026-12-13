import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import { axe } from './axe.js';
import { fixtureHistory, fixtureRows } from './historyFixture.js';

// The Pages build runs the dashboard on the in-browser demo and offers a workspace; tests do the same.
async function openApp() {
  vi.stubEnv('VITE_DEMO_MODE', 'true');
  const { App } = await import('../App.js');
  const demo = await import('../services/demoApi.js');
  const view = render(<App />);
  await screen.findByRole('button', { name: 'Show jobs of billing-webhooks' });
  return { ...view, stop: demo.stopDemoWorker };
}

const csv = (rows = fixtureRows()) => new File([rows.join('\r\n')], 'jobs.csv', { type: 'text/csv' });
const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

async function chooseFile(user: ReturnType<typeof userEvent.setup>, file: File) {
  const dialog = screen.getByRole('dialog');
  await user.upload(within(dialog).getByLabelText(/Job history CSV|Durations file|Workspace file/), file);
  return dialog;
}

/** Imports the fixture into a fresh workspace and waits for the workspace view. */
async function importFixture(user: ReturnType<typeof userEvent.setup>, file = csv()) {
  await user.click(screen.getByRole('button', { name: 'Import job history' }));
  const dialog = await chooseFile(user, file);
  await within(dialog).findByText(/20 rows read for 1 queue/);
  await user.click(within(dialog).getByRole('button', { name: 'Import into workspace' }));
  await screen.findByRole('heading', { name: 'Measured on orders' });
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('workspace bar', () => {
  it('shows the sample dashboard by default, with the local data line and what the page is not', async () => {
    const { container, stop } = await openApp();
    expect(screen.getByText(/Your data stays in this browser: nothing is uploaded\./)).toBeInTheDocument();
    expect(screen.getByText(/It does not sit in front of live queues, and webhooks cannot be delivered from the browser\./)).toBeInTheDocument();
    expect(screen.getByText('Demo: everything runs in your browser with sample data.')).toBeInTheDocument();
    expect(screen.getByLabelText('Data source')).toHaveValue('sample');
    expect(screen.queryByRole('button', { name: 'Export workspace' })).not.toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    stop();
  });

  it('switches to an empty workspace and offers both imports', async () => {
    const user = userEvent.setup();
    const { container, stop } = await openApp();
    await user.selectOptions(screen.getByLabelText('Data source'), 'workspace');
    expect(await screen.findByRole('heading', { name: 'Your workspace is empty' })).toBeInTheDocument();
    expect(screen.queryByText('Demo: everything runs in your browser with sample data.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import durations' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    await user.selectOptions(screen.getByLabelText('Data source'), 'sample');
    expect(await screen.findByText('Demo: everything runs in your browser with sample data.')).toBeInTheDocument();
    stop();
  });
});

describe('importing a job history', () => {
  it('reads the file, reports skipped rows with their line numbers and asks nothing before the first import', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    const rows = fixtureRows();
    rows.splice(5, 0, 'job-bad,orders,not a time,x,y,ok,1');
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    const dialog = await chooseFile(user, csv(rows));
    expect(await within(dialog).findByText(/20 rows read for 1 queue \(orders \(20 jobs\)\), 1 row skipped\./)).toBeInTheDocument();
    expect(within(dialog).getByText('Importing creates your workspace from it.')).toBeInTheDocument();
    expect(within(dialog).getByText(/Line 6: enqueued_at "not a time" is neither an ISO 8601 time nor epoch milliseconds/)).toBeInTheDocument();
    // The list scrolls inside the dialog, so the keyboard has to be able to reach it.
    expect(within(dialog).getByRole('list', { name: 'Skipped rows' })).toHaveAttribute('tabindex', '0');
    expect(await axe(dialog)).toHaveNoViolations();
    stop();
  });

  it('refuses a file that is mostly bad and names the first problem', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    const dialog = await chooseFile(user, csv(['job_id,queue,enqueued_at,started_at,finished_at,status,attempts', 'a,q,x,x,x,ok,1', 'b,q,x,x,x,ok,1']));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Nothing was imported. 2 of 2 rows in jobs.csv could not be read');
    expect(within(dialog).getByRole('button', { name: 'Import into workspace' })).toBeDisabled();
    expect(await axe(dialog)).toHaveNoViolations();
    stop();
  });

  it('says what a second import replaces before it changes anything', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await importFixture(user);
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    const dialog = await chooseFile(user, csv());
    expect(await within(dialog).findByText('Importing replaces 1 saved queue: orders (20 jobs). Planner settings for them are kept.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Replace and import' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Imported 1 queue from jobs.csv.')).toBeInTheDocument();
    stop();
  });

  it('gives focus to the file field and back to the opener, and closes on Escape', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    const opener = screen.getByRole('button', { name: 'Import job history' });
    await user.click(opener);
    expect(within(screen.getByRole('dialog')).getByLabelText('Job history CSV')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    stop();
  });

  it('reads a durations file with the jobs per minute typed in', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    await user.click(screen.getByRole('button', { name: 'Durations file' }));
    const dialog = await chooseFile(user, new File(['duration_ms\r\n200\r\n400\r\n600\r\n800\r\n'], 'mail-runs.txt', { type: 'text/plain' }));
    expect(within(dialog).getByLabelText('Queue name')).toHaveValue('mail-runs');
    await user.type(within(dialog).getByLabelText('Jobs per minute (optional)'), '12');
    await user.type(within(dialog).getByLabelText('Jobs in the busiest minute (optional)'), '45');
    expect(await within(dialog).findByText(/4 rows read for 1 queue \(mail-runs \(4 durations\)\)\./)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Import into workspace' }));
    expect(await screen.findByRole('heading', { name: 'Measured on mail-runs' })).toBeInTheDocument();
    expect(screen.getByText('12 on average').closest('div')).toHaveTextContent('Arrivals per minute (entered)');
    expect(screen.getByText(/Read from mail-runs.txt: 4 durations; 12 jobs per minute as entered, 45 in the busiest minute\./)).toBeInTheDocument();
    stop();
  });
});

describe('the workspace view', () => {
  it('shows what the import measured and answers the planner questions', async () => {
    const user = userEvent.setup();
    const { container, stop } = await openApp();
    await importFixture(user);

    const facts = screen.getByRole('heading', { name: 'Measured on orders' }).closest('section')!;
    expect(within(facts).getByText('Run time, median (p50)').nextSibling).toHaveTextContent('1 s');
    expect(within(facts).getByText('Run time, p95').nextSibling).toHaveTextContent('1.9 s');
    expect(within(facts).getByText('Run time, p99').nextSibling).toHaveTextContent('2 s');
    expect(within(facts).getByText('Runs that failed').nextSibling).toHaveTextContent('41.38% (12 of 29)');
    expect(within(facts).getByText('Busiest minute').nextSibling).toHaveTextContent('8 jobs');
    const attempts = within(facts).getByRole('region', { name: 'Attempts per job' });
    expect(within(attempts).getAllByRole('row').map((r) => r.textContent)).toEqual(['AttemptsJobsShare of jobs', '11470%', '2315%', '3315%']);

    // The planner is fed by the file: traffic comes from the busiest day of it.
    const planner = screen.getByRole('heading', { name: 'Plan retries and capacity for orders' }).closest('.planner') as HTMLElement;
    expect(within(planner).getByLabelText('Jobs per minute')).toHaveValue(3.3333);
    expect(within(planner).getByLabelText('Run time (s)')).toHaveValue(1.05);
    expect(within(planner).getByLabelText('Failed runs (%)')).toHaveValue(41.4);
    expect(within(planner).getByText(/Measured from jobs.csv over the busiest day \(all 6 minutes of the file\): 20 jobs \(3.3333 per minute, busiest minute 8 jobs\)\./)).toBeInTheDocument();
    expect(within(planner).queryByRole('button', { name: /Save capacity and runs/ })).not.toBeInTheDocument();
    expect(within(planner).getByRole('button', { name: 'Size for the busiest minute' })).toBeInTheDocument();

    expect(within(planner).getByText('Slots to keep waits under 30 s at the busiest minute').nextSibling).toHaveTextContent('1 slot');
    expect(within(planner).getByText('A burst of 8 jobs clears in').nextSibling).toHaveTextContent('2.7 s');
    expect(within(planner).getByRole('region', { name: 'Dead letter timing' })).toHaveTextContent('median run1 s9 to 11 s');
    expect(within(planner).getByRole('img', { name: /Jobs waiting over 24 hours with 5 slots/ })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    stop();
  });

  it('answers again when the capacity, the wait target or the burst change', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await importFixture(user);
    const planner = screen.getByRole('heading', { name: 'Plan retries and capacity for orders' }).closest('.planner') as HTMLElement;
    fireEvent.change(within(planner).getByLabelText('Run time (s)'), { target: { value: '20' } });
    fireEvent.change(within(planner).getByLabelText('Capacity (slots)'), { target: { value: '2' } });
    fireEvent.change(within(planner).getByLabelText('Wait target (s)'), { target: { value: '10' } });
    fireEvent.change(within(planner).getByLabelText('Burst size (jobs)'), { target: { value: '40' } });
    expect(within(planner).getByText('Slots to keep waits under 10 s at the busiest minute').nextSibling).toHaveTextContent('7 slots');
    expect(within(planner).getByText('Wait at the busiest minute with 2 slots').nextSibling).toHaveTextContent('Runs arrive faster than these slots finish them');
    expect(within(planner).getByText('A burst of 40 jobs clears in').nextSibling).toHaveTextContent('88.6 min');
    expect(within(planner).getByText('Most jobs waiting over the day with 2 slots').nextSibling).toHaveTextContent('4 jobs, a wait of 70.2 s for the last of them');
    fireEvent.change(within(planner).getByLabelText('Wait target (s)'), { target: { value: '' } });
    expect(within(planner).getByText('Wait target (s) must be a number from 0 to 86400.')).toBeInTheDocument();
    stop();
  });

  it('keeps planner settings in the workspace across a reload', async () => {
    const user = userEvent.setup();
    const first = await openApp();
    await importFixture(user);
    const planner = () => screen.getByRole('heading', { name: 'Plan retries and capacity for orders' }).closest('.planner') as HTMLElement;
    fireEvent.change(within(planner()).getByLabelText('Capacity (slots)'), { target: { value: '8' } });
    fireEvent.change(within(planner()).getByLabelText('Wait target (s)'), { target: { value: '12' } });
    // Settings are saved a moment after the last change.
    const { loadWorkspace } = await import('../local/workspace.js');
    await waitFor(async () => {
      const saved = await loadWorkspace<{ data: { settings: Record<string, unknown> } }>();
      expect(saved?.data.data.settings.orders).toEqual({ values: { concurrency: '8' }, targetWaitSec: '12', burstJobs: '8' });
    }, { timeout: 3000 });
    first.stop();
    cleanup();
    vi.resetModules();

    const second = await openApp();
    expect(await screen.findByRole('heading', { name: 'Measured on orders' })).toBeInTheDocument();
    expect(within(planner()).getByLabelText('Capacity (slots)')).toHaveValue(8);
    expect(within(planner()).getByLabelText('Wait target (s)')).toHaveValue(12);
    expect(screen.getByLabelText('Data source')).toHaveValue('workspace');
    second.stop();
  });

  it('exports the plan with inputs, measurements and recommendations, and the schedules as CSV', async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:x'; }), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { stop } = await openApp();
    await importFixture(user);
    const planner = screen.getByRole('heading', { name: 'Plan retries and capacity for orders' }).closest('.planner') as HTMLElement;
    fireEvent.change(within(planner).getByLabelText('Run time (s)'), { target: { value: '20' } });
    fireEvent.change(within(planner).getByLabelText('Capacity (slots)'), { target: { value: '2' } });
    fireEvent.change(within(planner).getByLabelText('Wait target (s)'), { target: { value: '10' } });
    fireEvent.change(within(planner).getByLabelText('Burst size (jobs)'), { target: { value: '40' } });
    await user.click(within(planner).getByRole('button', { name: /Export plan JSON/ }));
    await user.click(within(planner).getByRole('button', { name: /Export schedule CSV/ }));
    await user.click(within(planner).getByRole('button', { name: /Export backlog CSV/ }));

    const body = JSON.parse(await readBlob(blobs[0]));
    expect(body.queue).toMatchObject({ name: 'orders', concurrency: 2, max_retries: 3, backoff_base_sec: 2 });
    expect(body.traffic.run_seconds).toBe(20);
    expect(body.measured).toMatchObject({ jobs_created: 20, busiest_minute_jobs: 8 });
    expect(body.history).toMatchObject({ name: 'orders', jobs: 20, arrival_minutes: 5, duration: { p50Ms: 1000, p95Ms: 1900, p99Ms: 2000 } });
    expect(body.history.arrivals).toBeUndefined();
    expect(body.recommendations.slotsAtPeak).toBe(7);
    expect(body.recommendations.inputs).toMatchObject({ slots: 2, targetWaitSec: 10, burstJobs: 40, peakPerMinute: 8 });

    // The recommendations in the file are what the planner computes from the inputs in the same file.
    const { computeRecommendations } = await import('../local/historyPlan.js');
    expect(JSON.parse(JSON.stringify(computeRecommendations(fixtureHistory(), body.recommendations.inputs)))).toEqual(body.recommendations);

    const schedule = await readBlob(blobs[1]);
    expect(schedule.split('\n')[0]).toBe('failed_run,next_run,wait_min_s,wait_max_s,elapsed_min_s,elapsed_max_s');
    expect(schedule.trim().split('\n')).toHaveLength(4);
    const backlog = await readBlob(blobs[2]);
    expect(backlog.trim().split('\n')).toHaveLength(1441);
    stop();
  });
});

describe('backup and clearing', () => {
  it('reminds about a backup after changes and stops once the workspace is exported, and the file loads back', async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:x'; }), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { stop } = await openApp();
    await importFixture(user);
    expect(screen.getByText(/Changes are saved in this browser only\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export workspace' }));
    expect(await screen.findByText('Exported 1 queue and 20 jobs to flowqueue-workspace.json.')).toBeInTheDocument();
    expect(screen.queryByText(/Changes are saved in this browser only\./)).not.toBeInTheDocument();

    // Reading the exported file back replaces the saved workspace, after saying what it replaces.
    const text = await readBlob(blobs[0]);
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    await user.click(screen.getByRole('button', { name: 'Workspace file' }));
    const dialog = await chooseFile(user, new File([text], 'flowqueue-workspace.json', { type: 'application/json' }));
    expect(await within(dialog).findByText(/The file holds 1 queue and 20 jobs\. Importing replaces your saved workspace \(1 queue and 20 jobs\) with these\./)).toBeInTheDocument();
    expect(await axe(dialog)).toHaveNoViolations();
    await user.click(within(dialog).getByRole('button', { name: 'Replace workspace' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Loaded 1 queue and 20 jobs from flowqueue-workspace.json.')).toBeInTheDocument();
    stop();
  });

  it('rejects a workspace file with the path and the expected value', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    await user.click(screen.getByRole('button', { name: 'Workspace file' }));
    const dialog = await chooseFile(user, new File([JSON.stringify({ format: 'flowqueue-workspace', version: 1, queues: [{ name: 'a' }], imports: [] })], 'old.json'));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('old.json is not a usable workspace file.');
    expect(alert).toHaveTextContent('old.json.queues[0].source: expected "jobs" or "durations", got undefined');
    expect(within(dialog).getByRole('button', { name: 'Import into workspace' })).toBeDisabled();
    stop();
  });

  it('asks before clearing and says what it removes', async () => {
    const user = userEvent.setup();
    const { stop } = await openApp();
    await importFixture(user);
    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear workspace' });
    expect(dialog).toHaveTextContent('This removes 1 queue and 20 jobs and their planner settings from this browser. It cannot be undone. You have changes that were not exported.');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('heading', { name: 'Measured on orders' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear workspace' }));
    expect(await screen.findByRole('heading', { name: 'Your workspace is empty' })).toBeInTheDocument();
    stop();
  });

  it('shows a saved workspace it cannot read and clears it', async () => {
    const user = userEvent.setup();
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ version: 1, backedUp: false, data: { queues: 'broken' } }, { mode: 'workspace' });
    const { stop } = await openApp();
    const alert = await screen.findByText(/The saved workspace in this browser cannot be read \(saved workspace\.queues: expected a list, got "broken"\)\./);
    expect(alert).toHaveAttribute('role', 'alert');
    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear workspace' }));
    await waitFor(() => expect(screen.queryByText(/cannot be read/)).not.toBeInTheDocument());
    expect(await screen.findByRole('heading', { name: 'Your workspace is empty' })).toBeInTheDocument();
    stop();
  });
});

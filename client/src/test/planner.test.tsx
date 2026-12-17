import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { App } from '../App.js';
import { api } from '../services/api.js';
import { burstRate, measuredValues, profileSummary, roundSmall, scheduleCsv, windowText } from '../components/Planner.js';
import type { QueueProfile } from '../../../shared/types.js';
import { planRetrySchedule } from '../../../shared/queue-logic.js';
import { formatSeconds, formatSecondsRange } from '../utils/format.js';
import { ArrivalsChart, arrivalBars, barText, clock, clockFrom } from '../components/ArrivalsChart.js';

vi.mock('../services/api.js', () => ({
  api: {
    getMetrics: vi.fn(),
    getQueues: vi.fn(),
    listJobs: vi.fn(),
    getJob: vi.fn(),
    enqueueJob: vi.fn(),
    getQueueProfile: vi.fn(),
    updateQueue: vi.fn(),
    retryJob: vi.fn(),
    getWebhookSubscriptions: vi.fn(),
    getWebhookDeliveries: vi.fn(),
    triggerTestWebhook: vi.fn(),
  },
}));

const iso = '2026-10-01T12:00:00.000Z';
const queues = [
  { id: 'q-1', name: 'notifications', concurrency: 5, max_retries: 3, backoff_base_sec: 2, is_paused: false, created_at: iso, active_jobs: 1, queued_jobs: 2, dlq_jobs: 0 },
  { id: 'q-2', name: 'data-sync', concurrency: 3, max_retries: 4, backoff_base_sec: 5, is_paused: false, created_at: iso, active_jobs: 0, queued_jobs: 0, dlq_jobs: 1 },
];

async function openPlanner() {
  render(<App />);
  await screen.findByRole('button', { name: 'Show jobs of notifications' });
  fireEvent.click(screen.getByRole('tab', { name: 'Planner' }));
  return screen.getByRole('tabpanel');
}

// jsdom's Blob has no text(), so read it the way a browser page would.
const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

const quiet: QueueProfile = {
  queue_id: 'q-1',
  window_minutes: 60,
  measured_at: '2026-11-29T11:00:00.000Z',
  jobs_created: 0,
  jobs_per_minute: 0,
  busiest_minute_jobs: 0,
  busiest_minute_start: null,
  arrivals_per_minute: new Array(60).fill(0),
  finished_runs: 0,
  failed_runs: 0,
  failed_run_share: null,
  avg_run_ms: null,
};
const busy: QueueProfile = {
  ...quiet,
  jobs_created: 12,
  jobs_per_minute: 0.2,
  busiest_minute_jobs: 4,
  busiest_minute_start: '2026-11-29T10:41:00.000Z',
  // 4 jobs in the minute from 10:41, one each in eight other minutes: 12 in the hour.
  arrivals_per_minute: Array.from({ length: 60 }, (_, i) => (i === 41 ? 4 : [10, 20, 30, 50, 55, 57, 58, 59].includes(i) ? 1 : 0)),
  finished_runs: 10,
  failed_runs: 2,
  failed_run_share: 0.2,
  avg_run_ms: 1400,
};

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

describe('retry and capacity planner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getMetrics).mockResolvedValue({
      total_enqueued: 0,
      active_processing: 0,
      completed_today: 0,
      failed_today: 0,
      dlq_count: 0,
      avg_duration_ms: 0,
      throughput_per_minute: 0,
    });
    vi.mocked(api.getQueues).mockResolvedValue(queues);
    vi.mocked(api.listJobs).mockResolvedValue({ jobs: [], total: 0, offset: 0, nextCursor: null });
    vi.mocked(api.getWebhookSubscriptions).mockResolvedValue([]);
    vi.mocked(api.getWebhookDeliveries).mockResolvedValue([]);
    vi.mocked(api.getQueueProfile).mockResolvedValue(quiet);
  });

  it('starts from the first queue and its settings', async () => {
    const panel = await openPlanner();
    expect(within(panel).getByRole('heading', { name: 'Plan retries and capacity for notifications' })).toBeInTheDocument();
    expect(field('Capacity (slots)').value).toBe('5');
    expect(field('Runs per job').value).toBe('3');
    expect(field('Backoff base (s)').value).toBe('2');
    // 30 jobs a minute, 2 s runs, 10% failed runs: 1.11 runs per job and 1.11 busy slots.
    expect(within(panel).getByText('1.11')).toBeInTheDocument();
    expect(within(panel).getByText('1.11 of 5 (22.2%)')).toBeInTheDocument();
    expect(within(panel).getByText('2 slots')).toBeInTheDocument();
    expect(within(panel).getByText('0.1%, about 1.8 per hour')).toBeInTheDocument();
    fireEvent.change(field('Runs per job'), { target: { value: '6' } });
    expect(within(panel).getByText('< 0.01%, fewer than 0.1 per hour')).toBeInTheDocument();
    fireEvent.change(field('Failed runs (%)'), { target: { value: '0' } });
    expect(within(panel).getByText('0%, none per hour')).toBeInTheDocument();
  });

  it('plans for the selected queue', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show jobs of data-sync' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Planner' }));
    expect(screen.getByRole('heading', { name: 'Plan retries and capacity for data-sync' })).toBeInTheDocument();
    const rows = within(screen.getByRole('region', { name: 'Retry schedule' })).getAllByRole('row');
    expect(rows).toHaveLength(5);
    expect(within(rows[1]).getByText('5 to 6 s')).toBeInTheDocument();
    expect(within(rows[4]).getByText('Dead letters')).toBeInTheDocument();
  });

  it('recalculates and warns when the queue cannot keep up', async () => {
    const panel = await openPlanner();
    fireEvent.change(field('Jobs per minute'), { target: { value: '300' } });
    expect(within(panel).getByText(/grows without limit/)).toBeInTheDocument();
    fireEvent.change(field('Run time (s)'), { target: { value: '90' } });
    expect(within(panel).getByText(/take the job back while it runs/)).toBeInTheDocument();
  });

  it('explains a value it cannot use and disables saving and export', async () => {
    const panel = await openPlanner();
    fireEvent.change(field('Failed runs (%)'), { target: { value: '120' } });
    expect(within(panel).getByText('Failed runs (%) must be a number from 0 to 100.')).toBeInTheDocument();
    fireEvent.change(field('Failed runs (%)'), { target: { value: '5' } });
    fireEvent.change(field('Runs per job'), { target: { value: '' } });
    expect(within(panel).getByText('Enter a value for runs per job.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: /Export schedule CSV/ })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: /Save capacity/ })).toBeDisabled();
  });

  it('saves capacity and runs to the queue and reloads', async () => {
    vi.mocked(api.updateQueue).mockResolvedValue({ ...queues[0], concurrency: 8, max_retries: 5 });
    const panel = await openPlanner();
    const save = within(panel).getByRole('button', { name: 'Save capacity and runs to notifications' });
    expect(save).toBeDisabled();
    fireEvent.change(field('Capacity (slots)'), { target: { value: '8' } });
    fireEvent.change(field('Runs per job'), { target: { value: '5' } });
    const loads = vi.mocked(api.getQueues).mock.calls.length;
    fireEvent.click(save);
    expect(await within(panel).findByText('Saved to notifications: capacity 8 slots, 5 runs per job.')).toBeInTheDocument();
    expect(api.updateQueue).toHaveBeenCalledWith('q-1', { concurrency: 8, max_retries: 5 });
    await waitFor(() => expect(vi.mocked(api.getQueues).mock.calls.length).toBeGreaterThan(loads));
  });

  it('shows the error when saving fails', async () => {
    vi.mocked(api.updateQueue).mockRejectedValue(new Error('concurrency must be a whole number from 1 to 100'));
    const panel = await openPlanner();
    fireEvent.change(field('Capacity (slots)'), { target: { value: '9' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Save capacity and runs to notifications' }));
    expect(await within(panel).findByText(/Could not save the plan: concurrency must be/)).toBeInTheDocument();
  });

  it('exports the schedule as CSV and the plan as JSON', async () => {
    const blobs: Blob[] = [];
    const create = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return 'blob:plan';
    });
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const panel = await openPlanner();
    fireEvent.click(within(panel).getByRole('button', { name: /Export schedule CSV/ }));
    fireEvent.click(within(panel).getByRole('button', { name: /Export plan JSON/ }));
    expect(click).toHaveBeenCalledTimes(2);
    expect(await readBlob(blobs[0])).toBe(scheduleCsv(planRetrySchedule(3, 2, 2)));
    const json = JSON.parse(await readBlob(blobs[1]));
    expect(json.queue).toEqual({ name: 'notifications', concurrency: 5, max_retries: 3, backoff_base_sec: 2 });
    expect(json.traffic.failed_run_share).toBe(0.1);
    expect(json.result.capacity_for_80_percent).toBe(2);
    expect(json.retry_schedule).toHaveLength(3);
    click.mockRestore();
  });
});

describe('planner traffic from the measured profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getMetrics).mockResolvedValue({
      total_enqueued: 0,
      active_processing: 0,
      completed_today: 0,
      failed_today: 0,
      dlq_count: 0,
      avg_duration_ms: 0,
      throughput_per_minute: 0,
    });
    vi.mocked(api.getQueues).mockResolvedValue(queues);
    vi.mocked(api.listJobs).mockResolvedValue({ jobs: [], total: 0, offset: 0, nextCursor: null });
    vi.mocked(api.getWebhookSubscriptions).mockResolvedValue([]);
    vi.mocked(api.getWebhookDeliveries).mockResolvedValue([]);
    vi.mocked(api.getQueueProfile).mockResolvedValue(quiet);
  });

  it('prefills traffic from the last hour and can restore it after edits', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue(busy);
    const panel = await openPlanner();
    expect(
      await within(panel).findByText(
        'Measured on notifications over the last hour: 12 jobs created (0.2 per minute, busiest minute 4 jobs), 10 finished runs, 2 failed (20%), 1.4 s average run.'
      )
    ).toBeInTheDocument();
    expect(api.getQueueProfile).toHaveBeenCalledWith('q-1', 60);
    expect(within(panel).getByRole('button', { name: '1 hour' })).toHaveAttribute('aria-pressed', 'true');
    expect(field('Jobs per minute').value).toBe('0.2');
    expect(field('Run time (s)').value).toBe('1.4');
    expect(field('Failed runs (%)').value).toBe('20');
    const restore = within(panel).getByRole('button', { name: 'Use measured values' });
    expect(restore).toBeDisabled();
    fireEvent.change(field('Run time (s)'), { target: { value: '30' } });
    expect(restore).toBeEnabled();
    fireEvent.click(restore);
    expect(field('Run time (s)').value).toBe('1.4');
    expect(restore).toBeDisabled();
  });

  it('keeps a value typed before the profile arrives', async () => {
    let resolve: (p: QueueProfile) => void = () => {};
    vi.mocked(api.getQueueProfile).mockReturnValue(new Promise((r) => (resolve = r)));
    const panel = await openPlanner();
    expect(within(panel).getByText('Loading what notifications did in the last hour.')).toBeInTheDocument();
    fireEvent.change(field('Run time (s)'), { target: { value: '7' } });
    resolve(busy);
    await within(panel).findByText(/Measured on notifications/);
    expect(field('Run time (s)').value).toBe('7');
    expect(field('Jobs per minute').value).toBe('0.2');
  });

  it('keeps the example values when nothing ran', async () => {
    const panel = await openPlanner();
    expect(
      await within(panel).findByText('Nothing ran on notifications in the last hour, so traffic below uses example values.')
    ).toBeInTheDocument();
    expect(field('Jobs per minute').value).toBe('30');
    expect(within(panel).queryByRole('button', { name: 'Use measured values' })).not.toBeInTheDocument();
  });

  it('says so when the profile cannot be loaded', async () => {
    vi.mocked(api.getQueueProfile).mockRejectedValue(new Error('Queue not found'));
    const panel = await openPlanner();
    expect(
      await within(panel).findByText('Could not load measured traffic (Queue not found), so traffic below uses example values.')
    ).toBeInTheDocument();
    expect(field('Run time (s)').value).toBe('2');
  });

  it('adds the measured profile to the exported plan', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue(busy);
    const blobs: Blob[] = [];
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => {
        blobs.push(blob);
        return 'blob:plan';
      }),
      revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const panel = await openPlanner();
    await within(panel).findByText(/Measured on notifications/);
    fireEvent.click(within(panel).getByRole('button', { name: /Export plan JSON/ }));
    const json = JSON.parse(await readBlob(blobs[0]));
    expect(json.measured).toEqual(busy);
    expect(json.traffic).toEqual({ jobs_per_minute: 0.2, run_seconds: 1.4, failed_run_share: 0.2 });
    expect(json.result.busiest_minute).toMatchObject({ jobs_per_minute: 4, capacity_for_80_percent: 1 });
    expect(json.result.busiest_minute.busy_slots).toBeCloseTo(0.1157, 4);
    click.mockRestore();
  });

  it('shows light measured traffic as a small value instead of zero', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue({ ...busy, jobs_created: 3, jobs_per_minute: 0.05, busiest_minute_jobs: 1, avg_run_ms: 674, failed_run_share: 0 });
    const panel = await openPlanner();
    expect(await within(panel).findByText('< 0.01 of 5 (< 0.1%)')).toBeInTheDocument();
    expect(roundSmall(0, 2)).toBe('0');
    expect(roundSmall(0.004, 2)).toBe('< 0.01');
    expect(roundSmall(0.006, 2)).toBe('0.01');
    expect(roundSmall(0.04, 1)).toBe('< 0.1');
  });

  it('shows the busiest minute against the capacity and can size for it', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue(busy);
    const panel = await openPlanner();
    await within(panel).findByText(/Measured on notifications/);
    // 4 jobs in a minute, 1.24 runs per job, 1.4 s runs: 0.12 slots busy.
    expect(within(panel).getByText('In the busiest measured minute (4 jobs)')).toBeInTheDocument();
    expect(within(panel).getByText('0.12 of 5 slots in use (2.3%), 1 slot for 80% use')).toBeInTheDocument();
    const size = within(panel).getByRole('button', { name: 'Size for the busiest minute' });
    const restore = within(panel).getByRole('button', { name: 'Use measured values' });
    fireEvent.click(size);
    expect(field('Jobs per minute').value).toBe('4');
    expect(size).toBeDisabled();
    expect(within(panel).queryByText(/In the busiest measured minute/)).not.toBeInTheDocument();
    fireEvent.click(restore);
    expect(field('Jobs per minute').value).toBe('0.2');
    expect(size).toBeEnabled();
  });

  it('warns when the busiest minute outruns a capacity the average fits in', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue({ ...busy, busiest_minute_jobs: 300 });
    const panel = await openPlanner();
    expect(await within(panel).findByText('8.68 of 5 slots in use (173.6%), 11 slots for 80% use')).toBeInTheDocument();
    expect(within(panel).getByText(/a backlog builds during bursts like it/)).toBeInTheDocument();
    expect(within(panel).queryByText(/grows without limit/)).not.toBeInTheDocument();
    fireEvent.change(field('Capacity (slots)'), { target: { value: '9' } });
    expect(within(panel).getByText(/busiest measured minute uses more than 80% of the slots/)).toBeInTheDocument();
    fireEvent.change(field('Capacity (slots)'), { target: { value: '11' } });
    expect(within(panel).queryByText(/busiest measured minute uses more than 80%/)).not.toBeInTheDocument();
  });

  it('leaves out the busiest minute when it is not above the average', async () => {
    expect(burstRate(quiet)).toBeNull();
    expect(burstRate({ ...busy, jobs_per_minute: 1, busiest_minute_jobs: 1 })).toBeNull();
    expect(burstRate(busy)).toBe(4);
    vi.mocked(api.getQueueProfile).mockResolvedValue({ ...busy, jobs_per_minute: 1, busiest_minute_jobs: 1 });
    const panel = await openPlanner();
    await within(panel).findByText(/Measured on notifications/);
    expect(within(panel).queryByRole('button', { name: 'Size for the busiest minute' })).not.toBeInTheDocument();
    expect(within(panel).queryByText(/In the busiest measured minute/)).not.toBeInTheDocument();
  });

  it('measures over the window the person picks', async () => {
    const day: QueueProfile = { ...busy, window_minutes: 1440, jobs_created: 2880, jobs_per_minute: 2, busiest_minute_jobs: 9, avg_run_ms: 800, failed_run_share: 0.05 };
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) => (minutes === 1440 ? day : busy));
    const panel = await openPlanner();
    await within(panel).findByText(/over the last hour/);
    fireEvent.click(within(panel).getByRole('button', { name: '24 hours' }));
    expect(within(panel).getByRole('button', { name: '24 hours' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(panel).getByRole('button', { name: '1 hour' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(panel).getByText('Loading what notifications did in the last 24 hours.')).toBeInTheDocument();
    expect(
      await within(panel).findByText(
        'Measured on notifications over the last 24 hours: 2880 jobs created (2 per minute, busiest minute 9 jobs), 10 finished runs, 2 failed (5%), 0.8 s average run.'
      )
    ).toBeInTheDocument();
    expect(api.getQueueProfile).toHaveBeenLastCalledWith('q-1', 1440);
    expect(field('Jobs per minute').value).toBe('2');
    expect(field('Run time (s)').value).toBe('0.8');
    expect(field('Failed runs (%)').value).toBe('5');
    expect(within(panel).getByText('In the busiest measured minute (9 jobs)')).toBeInTheDocument();
  });

  it('ignores a slow answer for a window that is no longer selected', async () => {
    let resolveHour: (p: QueueProfile) => void = () => {};
    const quarter: QueueProfile = { ...busy, window_minutes: 15, jobs_created: 30, jobs_per_minute: 2, busiest_minute_jobs: 5 };
    vi.mocked(api.getQueueProfile).mockImplementation((_id, minutes) =>
      minutes === 15 ? Promise.resolve(quarter) : new Promise((r) => (resolveHour = r))
    );
    const panel = await openPlanner();
    fireEvent.click(within(panel).getByRole('button', { name: '15 min' }));
    await within(panel).findByText(/over the last 15 minutes/);
    resolveHour(busy);
    await waitFor(() => expect(field('Jobs per minute').value).toBe('2'));
    expect(within(panel).queryByText(/over the last hour/)).not.toBeInTheDocument();
  });

  it('goes back to example traffic for untouched fields when a window has no data', async () => {
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) =>
      minutes === 15 ? { ...quiet, window_minutes: 15 } : busy
    );
    const panel = await openPlanner();
    await within(panel).findByText(/over the last hour/);
    fireEvent.change(field('Run time (s)'), { target: { value: '7' } });
    fireEvent.click(within(panel).getByRole('button', { name: '15 min' }));
    expect(
      await within(panel).findByText('Nothing ran on notifications in the last 15 minutes, so traffic below uses example values.')
    ).toBeInTheDocument();
    expect(field('Jobs per minute').value).toBe('30');
    expect(field('Failed runs (%)').value).toBe('10');
    expect(field('Run time (s)').value).toBe('7');
    expect(within(panel).queryByRole('button', { name: 'Size for the busiest minute' })).not.toBeInTheDocument();
  });

  it('refills fields from a new window after the measured values were restored', async () => {
    const day: QueueProfile = { ...busy, window_minutes: 1440, avg_run_ms: 900 };
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) => (minutes === 1440 ? day : busy));
    const panel = await openPlanner();
    await within(panel).findByText(/over the last hour/);
    fireEvent.change(field('Run time (s)'), { target: { value: '30' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Use measured values' }));
    fireEvent.click(within(panel).getByRole('button', { name: '24 hours' }));
    await within(panel).findByText(/over the last 24 hours/);
    expect(field('Run time (s)').value).toBe('0.9');
  });

  it('plans a slow day from its small rate instead of zero', async () => {
    const day: QueueProfile = { ...busy, window_minutes: 1440, jobs_created: 3, jobs_per_minute: 0.0021, busiest_minute_jobs: 1 };
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) => (minutes === 1440 ? day : busy));
    const panel = await openPlanner();
    await within(panel).findByText(/over the last hour/);
    fireEvent.click(within(panel).getByRole('button', { name: '24 hours' }));
    expect(await within(panel).findByText(/over the last 24 hours: 3 jobs created \(0\.0021 per minute, busiest minute 1 job\)/)).toBeInTheDocument();
    expect(field('Jobs per minute').value).toBe('0.0021');
  });

  it('names the window in words', () => {
    expect(windowText(15)).toBe('the last 15 minutes');
    expect(windowText(60)).toBe('the last hour');
    expect(windowText(120)).toBe('the last 2 hours');
    expect(windowText(1440)).toBe('the last 24 hours');
  });

  it('only fills the fields the profile has data for', () => {
    expect(measuredValues(quiet)).toEqual({});
    expect(measuredValues({ ...quiet, jobs_created: 3, jobs_per_minute: 0.05 })).toEqual({ arrivals: '0.05' });
    expect(measuredValues({ ...busy, avg_run_ms: 0 })).toEqual({ arrivals: '0.2', failurePercent: '20' });
    expect(measuredValues({ ...busy, avg_run_ms: 1234, failed_run_share: 0.3333 })).toEqual({
      arrivals: '0.2',
      runSeconds: '1.234',
      failurePercent: '33.3',
    });
    expect(profileSummary({ ...quiet, jobs_created: 4, jobs_per_minute: 0.8, busiest_minute_jobs: 3, window_minutes: 5 }, 'billing')).toBe(
      'Measured on billing over the last 5 minutes: 4 jobs created (0.8 per minute, busiest minute 3 jobs), no finished runs.'
    );
  });
});

describe('arrivals chart', () => {
  it('clears inspection when a shorter profile replaces the chart data', () => {
    const short = {
      ...busy,
      measured_at: '2026-11-29T11:15:00.000Z',
      arrivals_per_minute: [0, 2],
      busiest_minute_jobs: 2,
      busiest_minute_start: '2026-11-29T11:14:00.000Z',
    };
    const { rerender } = render(<ArrivalsChart profile={busy} />);
    const chart = screen.getByRole('img', { name: /^Jobs created per minute from/ });
    fireEvent.keyDown(chart, { key: 'End' });
    expect(screen.getByRole('status')).not.toBeEmptyDOMElement();
    rerender(<ArrivalsChart profile={short} />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByText(`Busiest: ${clock(Date.parse(short.busiest_minute_start))} to ${clock(Date.parse(short.measured_at))}: 2 jobs`)).toBeInTheDocument();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getMetrics).mockResolvedValue({
      total_enqueued: 0,
      active_processing: 0,
      completed_today: 0,
      failed_today: 0,
      dlq_count: 0,
      avg_duration_ms: 0,
      throughput_per_minute: 0,
    });
    vi.mocked(api.getQueues).mockResolvedValue(queues);
    vi.mocked(api.listJobs).mockResolvedValue({ jobs: [], total: 0, offset: 0, nextCursor: null });
    vi.mocked(api.getWebhookSubscriptions).mockResolvedValue([]);
    vi.mocked(api.getWebhookDeliveries).mockResolvedValue([]);
  });

  it('draws one bar per minute for an hour, oldest first', () => {
    const { spanMinutes, bars } = arrivalBars(busy);
    expect(spanMinutes).toBe(1);
    expect(bars).toHaveLength(60);
    expect(bars[0].start).toBe(Date.parse('2026-11-29T10:00:00.000Z'));
    expect(bars[41]).toEqual({ start: Date.parse('2026-11-29T10:41:00.000Z'), minutes: 1, jobs: 4, peak: 4 });
    expect(barText(bars[41], 1, Date.parse(busy.measured_at))).toBe(`${clock(bars[41].start)} to ${clock(bars[42].start)}: 4 jobs`);
  });

  it('groups a day into 24-minute spans that keep their busiest minute', () => {
    const series = new Array(1440).fill(0);
    series[0] = 2;
    series[23] = 5;
    series[24] = 1;
    series[1439] = 3;
    const { spanMinutes, bars } = arrivalBars({ arrivals_per_minute: series, measured_at: '2026-11-29T11:00:00.000Z' });
    expect(spanMinutes).toBe(24);
    expect(bars).toHaveLength(60);
    expect(bars[0]).toMatchObject({ minutes: 24, jobs: 7, peak: 5 });
    expect(bars[1]).toMatchObject({ jobs: 1, peak: 1 });
    expect(bars[59]).toMatchObject({ jobs: 3, peak: 3, start: Date.parse('2026-11-29T10:36:00.000Z') });
    const end = Date.parse('2026-11-29T11:00:00.000Z');
    // A day starts at the same clock time the day before, so the first span reads "yesterday".
    expect(barText(bars[0], 24, end)).toBe(`yesterday ${clock(bars[0].start)} to yesterday ${clock(bars[1].start)}: 7 jobs, busiest minute 5 jobs`);
    expect(clockFrom(bars[59].start, end)).toBe(clock(bars[59].start));
    // 15 minutes stay one bar per minute.
    expect(arrivalBars({ arrivals_per_minute: new Array(15).fill(1), measured_at: '2026-11-29T11:00:00.000Z' }).bars).toHaveLength(15);
  });

  it('shows the measured arrivals with a table of every minute', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue(busy);
    const panel = await openPlanner();
    const chart = await within(panel).findByRole('img', { name: /^Jobs created per minute from/ });
    expect(chart).toHaveAccessibleName(
      `Jobs created per minute from ${clock(Date.parse('2026-11-29T10:00:00.000Z'))} to ${clock(Date.parse(busy.measured_at))}: ` +
        `busiest minute 4 jobs at ${clock(Date.parse('2026-11-29T10:41:00.000Z'))}, average 0.2 per minute. The table below lists every bar.`
    );
    // Minutes without jobs draw no bar.
    expect(chart.querySelectorAll('rect')).toHaveLength(9);
    const table = within(panel).getByRole('region', { name: 'Jobs created over time' });
    expect(within(table).getAllByRole('row')).toHaveLength(61);
    expect(within(table).getByRole('columnheader', { name: 'Minute' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Busiest minute' })).not.toBeInTheDocument();
    expect(chart).toHaveAttribute('tabindex', '0');
    expect(chart).toHaveAttribute('aria-describedby');
    expect(within(chart.closest('figure')!).getByText('Tap or drag across the chart to inspect a time span.')).toBeInTheDocument();
    for (const id of chart.getAttribute('aria-describedby')!.split(' ')) {
      expect(document.getElementById(id)).toBeInTheDocument();
    }
    const announcement = within(chart.closest('figure')!).getByRole('status');
    expect(announcement).toBeEmptyDOMElement();
    chart.focus();
    fireEvent.keyDown(chart, { key: 'Home' });
    expect(announcement).toHaveTextContent(`${clock(Date.parse('2026-11-29T10:00:00.000Z'))} to ${clock(Date.parse('2026-11-29T10:01:00.000Z'))}: 0 jobs`);
    expect(within(panel).getAllByText(`${clock(Date.parse('2026-11-29T10:00:00.000Z'))} to ${clock(Date.parse('2026-11-29T10:01:00.000Z'))}: 0 jobs`)).toHaveLength(2);
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(within(panel).getAllByText(`${clock(Date.parse('2026-11-29T10:01:00.000Z'))} to ${clock(Date.parse('2026-11-29T10:02:00.000Z'))}: 0 jobs`)).toHaveLength(2);
    fireEvent.keyDown(chart, { key: 'End' });
    expect(chart.querySelectorAll('rect')[8]).toHaveClass('is-shown');
    const lastAnnouncement = announcement.textContent;
    fireEvent.pointerMove(chart, { clientX: 0 });
    expect(announcement).toHaveTextContent(lastAnnouncement!);
    fireEvent.pointerLeave(chart);
    expect(chart.querySelectorAll('rect')[8]).toHaveClass('is-shown');
    expect(within(panel).getAllByText(`${clock(Date.parse('2026-11-29T10:59:00.000Z'))} to ${clock(Date.parse('2026-11-29T11:00:00.000Z'))}: 1 job`)).toHaveLength(2);
    fireEvent.keyDown(chart, { key: 'ArrowLeft' });
    expect(announcement).toHaveTextContent(`${clock(Date.parse('2026-11-29T10:58:00.000Z'))} to ${clock(Date.parse('2026-11-29T10:59:00.000Z'))}: 1 job`);
  });

  it('goes back to the busiest bar when the window changes under a keyboard selection', async () => {
    const quarter: QueueProfile = {
      ...busy,
      window_minutes: 15,
      measured_at: '2026-11-29T11:00:00.000Z',
      jobs_created: 3,
      jobs_per_minute: 0.2,
      busiest_minute_jobs: 2,
      busiest_minute_start: '2026-11-29T10:50:00.000Z',
      arrivals_per_minute: Array.from({ length: 15 }, (_, i) => (i === 5 ? 2 : i === 9 ? 1 : 0)),
    };
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) => (minutes === 15 ? quarter : busy));
    const panel = await openPlanner();
    const chart = await within(panel).findByRole('img', { name: /^Jobs created per minute from/ });
    chart.focus();
    fireEvent.keyDown(chart, { key: 'End' });
    expect(within(panel).getAllByText(`${clock(Date.parse('2026-11-29T10:59:00.000Z'))} to ${clock(Date.parse('2026-11-29T11:00:00.000Z'))}: 1 job`)).toHaveLength(2);

    fireEvent.click(within(panel).getByRole('button', { name: '15 min' }));
    await within(panel).findByText(/over the last 15 minutes/);
    const quarterChart = within(panel).getByRole('img', { name: /^Jobs created per minute from/ });
    expect(quarterChart.querySelectorAll('rect')).toHaveLength(2);
    expect(within(panel).getByText(`Busiest: ${clock(Date.parse('2026-11-29T10:50:00.000Z'))} to ${clock(Date.parse('2026-11-29T10:51:00.000Z'))}: 2 jobs`)).toBeInTheDocument();
    expect(within(quarterChart.closest('figure')!).getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps the last touched bar readable after a touch ends', async () => {
    vi.mocked(api.getQueueProfile).mockResolvedValue(busy);
    const panel = await openPlanner();
    const chart = await within(panel).findByRole('img', { name: /^Jobs created per minute from/ });
    vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 600 } as DOMRect);
    const capture = vi.fn();
    const release = vi.fn();
    Object.defineProperties(chart, { setPointerCapture: { value: capture }, releasePointerCapture: { value: release } });
    for (const [type, clientX] of [['pointerDown', 5], ['pointerMove', 595]] as const) {
      const event = new Event(type === 'pointerDown' ? 'pointerdown' : 'pointermove', { bubbles: true });
      Object.defineProperties(event, { pointerType: { value: 'touch' }, pointerId: { value: 7 }, clientX: { value: clientX } });
      fireEvent(chart, event);
    }
    fireEvent.pointerLeave(chart);
    expect(capture).toHaveBeenCalledWith(7);
    expect(within(panel).getAllByText(`${clock(Date.parse('2026-11-29T10:59:00.000Z'))} to ${clock(Date.parse('2026-11-29T11:00:00.000Z'))}: 1 job`)).toHaveLength(2);
    expect(within(chart.closest('figure')!).getByRole('status')).toHaveTextContent('1 job');
    const pointerUp = new Event('pointerup', { bubbles: true });
    Object.defineProperties(pointerUp, { pointerType: { value: 'touch' }, pointerId: { value: 7 } });
    fireEvent(chart, pointerUp);
    expect(release).toHaveBeenCalledWith(7);
    const laterMove = new Event('pointermove', { bubbles: true });
    Object.defineProperties(laterMove, { pointerType: { value: 'touch' }, pointerId: { value: 7 }, clientX: { value: 5 } });
    fireEvent(chart, laterMove);
    expect(within(chart.closest('figure')!).getByRole('status')).toHaveTextContent('1 job');
  });

  it('labels a day by span and leaves the chart out when nothing was created', async () => {
    const series = new Array(1440).fill(0);
    series[700] = 6;
    const day: QueueProfile = { ...busy, window_minutes: 1440, jobs_created: 6, jobs_per_minute: 0.0042, busiest_minute_jobs: 6, arrivals_per_minute: series };
    vi.mocked(api.getQueueProfile).mockImplementation(async (_id, minutes) => (minutes === 1440 ? day : quiet));
    const panel = await openPlanner();
    await within(panel).findByText(/Nothing ran on notifications in the last hour/);
    expect(within(panel).queryByRole('img', { name: /Jobs created/ })).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: '24 hours' }));
    const chart = await within(panel).findByRole('img', { name: /^Busiest minute in each 24-minute span from/ });
    expect(chart.querySelectorAll('rect')).toHaveLength(1);
    const table = within(panel).getByRole('region', { name: 'Jobs created over time' });
    expect(within(table).getAllByRole('row')).toHaveLength(61);
    expect(within(table).getByRole('columnheader', { name: 'Busiest minute' })).toBeInTheDocument();
  });
});

describe('planner formatting', () => {
  it('writes one CSV row per failed run', () => {
    expect(scheduleCsv(planRetrySchedule(2, 2))).toBe(
      'failed_run,next_run,wait_min_s,wait_max_s,elapsed_min_s,elapsed_max_s\n1,2,2,3,2,3\n2,dead letter,0,0,2,3\n'
    );
  });

  it('formats seconds, minutes and hours', () => {
    expect(formatSeconds(45)).toBe('45 s');
    expect(formatSeconds(210)).toBe('3.5 min');
    expect(formatSeconds(7560)).toBe('2.1 h');
    expect(formatSecondsRange(20, 21)).toBe('20 to 21 s');
    expect(formatSecondsRange(4, 4)).toBe('4 s');
    expect(formatSecondsRange(60, 120)).toBe('60 s to 2.0 min');
  });
});

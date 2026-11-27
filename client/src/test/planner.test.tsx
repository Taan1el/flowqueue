import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { App } from '../App.js';
import { api } from '../services/api.js';
import { scheduleCsv } from '../components/Planner.js';
import { planRetrySchedule } from '../../../shared/queue-logic.js';
import { formatSeconds, formatSecondsRange } from '../utils/format.js';

vi.mock('../services/api.js', () => ({
  api: {
    getMetrics: vi.fn(),
    getQueues: vi.fn(),
    listJobs: vi.fn(),
    getJob: vi.fn(),
    enqueueJob: vi.fn(),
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
    vi.mocked(api.listJobs).mockResolvedValue({ jobs: [], total: 0 });
    vi.mocked(api.getWebhookSubscriptions).mockResolvedValue([]);
    vi.mocked(api.getWebhookDeliveries).mockResolvedValue([]);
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

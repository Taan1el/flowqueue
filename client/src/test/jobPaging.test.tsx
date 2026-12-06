import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { App } from '../App.js';
import { api } from '../services/api.js';
import type { Job, QueueMetrics } from '../../../shared/types.js';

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

const iso = (minutesAgo: number) => new Date(Date.UTC(2026, 9, 1, 12, 0) - minutesAgo * 60_000).toISOString();

const metrics: QueueMetrics = {
  total_enqueued: 0,
  active_processing: 0,
  completed_today: 120,
  failed_today: 0,
  dlq_count: 0,
  avg_duration_ms: 300,
  throughput_per_minute: 1,
};

const queues = [
  { id: 'q-1', name: 'billing-webhooks', concurrency: 10, max_retries: 5, backoff_base_sec: 3, is_paused: false, created_at: iso(0), active_jobs: 0, queued_jobs: 0, dlq_jobs: 0 },
];

/** Jobs newest first: charge_000 is the newest. */
const makeJobs = (count: number): Job[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `job-${String(i).padStart(4, '0')}`,
    queue_id: 'q-1',
    queue_name: 'billing-webhooks',
    name: `charge_${String(i).padStart(3, '0')}`,
    priority: 'normal',
    status: 'completed',
    payload: {},
    result: null,
    error: null,
    idempotency_key: null,
    attempts: 1,
    max_retries: 5,
    run_at: iso(i),
    created_at: iso(i),
    updated_at: iso(i),
  }));

let allJobs: Job[] = [];

type ListParams = Parameters<typeof api.listJobs>[0];

function listFromAll(params?: ListParams) {
  const matches = allJobs.filter((j) => !params?.status || j.status === params.status);
  const offset = params?.offset ?? 0;
  const limit = params?.limit ?? 50;
  return Promise.resolve({ jobs: matches.slice(offset, offset + limit), total: matches.length });
}

const tableCalls = () => vi.mocked(api.listJobs).mock.calls.map((c) => c[0]).filter((p) => p?.status !== 'dlq');
const note = () => document.querySelector('#jobs-heading + .section-note')?.textContent;

async function renderLoaded() {
  render(<App />);
  await screen.findByText('charge_000');
}

describe('jobs table pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    allJobs = makeJobs(120);
    vi.mocked(api.getMetrics).mockResolvedValue(metrics);
    vi.mocked(api.getQueues).mockResolvedValue(queues);
    vi.mocked(api.listJobs).mockImplementation(listFromAll as any);
    vi.mocked(api.getWebhookSubscriptions).mockResolvedValue([]);
    vi.mocked(api.getWebhookDeliveries).mockResolvedValue([]);
  });

  it('asks for one page of 50 and shows the range under the table', async () => {
    await renderLoaded();
    expect(tableCalls()[0]).toEqual(expect.objectContaining({ limit: 50 }));
    expect(tableCalls()[0]?.offset).toBeUndefined();
    const pager = screen.getByRole('navigation', { name: 'Job pages' });
    expect(within(pager).getByText('1 to 50 of 120')).toBeInTheDocument();
    expect(within(pager).getByRole('button', { name: 'Newer' })).toBeDisabled();
    expect(within(pager).getByRole('button', { name: 'Older' })).toBeEnabled();
    expect(note()).toBe('120 jobs match the filters. Showing the newest 50.');
  });

  it('pages to older jobs and back', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('charge_050');
    expect(tableCalls()).toContainEqual(expect.objectContaining({ offset: 50, limit: 50 }));
    expect(screen.queryByRole('button', { name: 'Inspect job charge_049' })).not.toBeInTheDocument();
    expect(screen.getByText('51 to 100 of 120')).toBeInTheDocument();
    expect(note()).toBe('120 jobs match the filters. Showing 51 to 100, newest first.');

    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await screen.findByRole('button', { name: 'Inspect job charge_000' });
    expect(screen.getByText('1 to 50 of 120')).toBeInTheDocument();
  });

  it('keeps focus on the pager when the last page disables Older', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51 to 100 of 120');
    const older = screen.getByRole('button', { name: 'Older' });
    older.focus();
    fireEvent.click(older);
    await screen.findByText('101 to 120 of 120');
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Newer' })).toHaveFocus();
  });

  it('keeps the event log on the newest activity while an older page is open', async () => {
    await renderLoaded();
    const log = () => screen.getByRole('complementary', { name: 'Event log' });
    expect(within(log()).getByText(/charge_000/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51 to 100 of 120');
    expect(within(log()).getByText(/charge_000/)).toBeInTheDocument();
    expect(within(log()).queryByText(/charge_050/)).not.toBeInTheDocument();
  });

  it('returns to the newest page when a filter changes', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51 to 100 of 120');
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    await waitFor(() => expect(tableCalls().at(-1)).toEqual(expect.objectContaining({ status: 'completed' })));
    const call = tableCalls().find((p) => p?.status === 'completed');
    expect(call?.offset).toBeUndefined();
    await screen.findByText('1 to 50 of 120');
  });

  it('steps back to the last page when the list shrinks under an open page', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51 to 100 of 120');
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('101 to 120 of 120');
    allJobs = makeJobs(70);
    fireEvent.click(screen.getByRole('button', { name: /^Refresh/ }));
    await screen.findByText('51 to 70 of 70');
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
  });

  it('hides the pager when every match fits on one page', async () => {
    allJobs = makeJobs(12);
    await renderLoaded();
    expect(screen.queryByRole('navigation', { name: 'Job pages' })).not.toBeInTheDocument();
    expect(note()).toBe('12 jobs match the filters, newest first.');
  });
});

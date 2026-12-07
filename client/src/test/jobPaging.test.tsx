import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { App } from '../App.js';
import { api } from '../services/api.js';
import type { Job, QueueMetrics } from '../../../shared/types.js';
import { decodeJobCursor, encodeJobCursor, isAfterCursor } from '../../../shared/job-cursor.js';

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

/** Jobs newest first: charge_000 is the newest. `from` below 0 makes jobs newer than charge_000. */
const makeJobs = (count: number, from = 0): Job[] =>
  Array.from({ length: count }, (_, n) => n + from).map((i) => ({
    id: `job-${i < 0 ? 'new' + String(-i).padStart(3, '0') : String(i).padStart(4, '0')}`,
    queue_id: 'q-1',
    queue_name: 'billing-webhooks',
    name: i < 0 ? `refund_${String(-i).padStart(3, '0')}` : `charge_${String(i).padStart(3, '0')}`,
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

/** Behaves like GET /api/jobs: newest first, offset or cursor paging. */
function listFromAll(params?: ListParams) {
  const matches = allJobs
    .filter((j) => !params?.status || j.status === params.status)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? -1 : 1));
  const cursor = params?.cursor ? decodeJobCursor(params.cursor) : null;
  const offset = cursor ? matches.filter((j) => !isAfterCursor(j, cursor)).length : (params?.offset ?? 0);
  const limit = params?.limit ?? 50;
  const jobs = matches.slice(offset, offset + limit);
  const last = jobs.at(-1);
  const nextCursor = last && offset + limit < matches.length ? encodeJobCursor(last) : null;
  return Promise.resolve({ jobs, total: matches.length, offset, nextCursor });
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
    expect(tableCalls()[0]?.cursor).toBeUndefined();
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
    expect(tableCalls()).toContainEqual(expect.objectContaining({ cursor: encodeJobCursor(allJobs[49]), limit: 50 }));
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
    expect(call?.cursor).toBeUndefined();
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

  it('keeps an older page on the same jobs while new jobs arrive', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51 to 100 of 120');
    const rows = () => screen.getAllByRole('button', { name: /^Inspect job / }).map((b) => b.getAttribute('aria-label'));
    const before = rows();
    expect(before[0]).toBe('Inspect job charge_050');

    allJobs = [...makeJobs(5, -5), ...allJobs];
    fireEvent.click(screen.getByRole('button', { name: /^Refresh/ }));
    await screen.findByText('56 to 105 of 125');
    expect(rows()).toEqual(before);
    expect(note()).toBe('125 jobs match the filters. Showing 56 to 105, newest first.');

    // Newer returns to the newest page, which now starts with the new arrivals.
    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await screen.findByRole('button', { name: 'Inspect job refund_005' });
    expect(screen.getByText('1 to 50 of 125')).toBeInTheDocument();
  });

  it('hides the pager when every match fits on one page', async () => {
    allJobs = makeJobs(12);
    await renderLoaded();
    expect(screen.queryByRole('navigation', { name: 'Job pages' })).not.toBeInTheDocument();
    expect(note()).toBe('12 jobs match the filters, newest first.');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import { DeadLetters } from '../components/DeadLetters.js';
import { fixtureRows } from './historyFixture.js';
import type { Job } from '../../../shared/types.js';

const iso = '2026-10-01T12:00:00.000Z';
const dead = (id: string, name: string): Job => ({
  id, queue_id: 'q-1', queue_name: 'notifications', name, priority: 'normal', status: 'dlq', payload: {}, result: null,
  error: 'Gateway 504', idempotency_key: null, attempts: 3, max_retries: 3, run_at: iso, created_at: iso, updated_at: iso,
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('focus after a dead letter is replayed', () => {
  const jobs = [dead('a', 'send_a'), dead('b', 'send_b'), dead('c', 'send_c')];
  const replayButton = (name: string) => screen.getByRole('button', { name: `Replay dead letter ${name} from the list` });

  it('moves to the next dead letter instead of the page body', async () => {
    const user = userEvent.setup();
    const onReplay = vi.fn();
    const { rerender } = render(<DeadLetters jobs={jobs} onInspectJob={vi.fn()} onReplayJob={onReplay} />);
    await user.click(replayButton('send_b'));
    expect(onReplay).toHaveBeenCalledWith('b');
    // The list reloads without the replayed job.
    rerender(<DeadLetters jobs={[jobs[0], jobs[2]]} onInspectJob={vi.fn()} onReplayJob={onReplay} />);
    expect(document.activeElement).toBe(replayButton('send_c'));
  });

  it('moves to the previous one when the last is replayed, and to the list when none is left', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DeadLetters jobs={jobs} onInspectJob={vi.fn()} onReplayJob={vi.fn()} />);
    await user.click(replayButton('send_c'));
    rerender(<DeadLetters jobs={jobs.slice(0, 2)} onInspectJob={vi.fn()} onReplayJob={vi.fn()} />);
    expect(document.activeElement).toBe(replayButton('send_b'));

    await user.click(replayButton('send_a'));
    await user.click(replayButton('send_b'));
    rerender(<DeadLetters jobs={[]} onInspectJob={vi.fn()} onReplayJob={vi.fn()} />);
    expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Dead letters' }));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('leaves focus alone when it is somewhere else', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <button type="button">elsewhere</button>
        <DeadLetters jobs={jobs} onInspectJob={vi.fn()} onReplayJob={vi.fn()} />
      </>
    );
    await user.click(replayButton('send_a'));
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    rerender(
      <>
        <button type="button">elsewhere</button>
        <DeadLetters jobs={jobs.slice(1)} onInspectJob={vi.fn()} onReplayJob={vi.fn()} />
      </>
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'elsewhere' }));
  });
});

describe('focus after clearing the workspace', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  it('lands on Import job history, because the Clear workspace button that opened the dialog is gone', async () => {
    vi.stubEnv('VITE_DEMO_MODE', 'true');
    const { App } = await import('../App.js');
    const demo = await import('../services/demoApi.js');
    render(<App />);
    await screen.findByRole('button', { name: 'Show jobs of billing-webhooks' });
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Import job history' }));
    const dialog = screen.getByRole('dialog');
    await user.upload(within(dialog).getByLabelText(/Job history CSV/), new File([fixtureRows().join('\r\n')], 'jobs.csv', { type: 'text/csv' }));
    await within(dialog).findByText(/20 rows read for 1 queue/);
    await user.click(within(dialog).getByRole('button', { name: 'Import into workspace' }));
    await screen.findByRole('heading', { name: 'Measured on orders' });

    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    const confirm = screen.getByRole('dialog');
    await user.click(within(confirm).getByRole('button', { name: 'Clear workspace' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Clear workspace' })).not.toBeInTheDocument();
    const bar = screen.getByRole('region', { name: 'Workspace' });
    await waitFor(() => expect(document.activeElement).toBe(within(bar).getByRole('button', { name: 'Import job history' })));
    demo.stopDemoWorker();
  });
});

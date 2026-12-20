import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EnqueueForm, validateEnqueue } from '../components/EnqueueForm.js';
import { api } from '../services/index.js';
import { axe } from './axe.js';

vi.mock('../services/index.js', () => ({
  api: { enqueueJob: vi.fn() },
}));

const queues = [{ id: 'q-1', name: 'notifications', concurrency: 5, max_retries: 3, backoff_base_sec: 2, is_paused: false, created_at: '2026-10-01T12:00:00.000Z', active_jobs: 0, queued_jobs: 0, dlq_jobs: 0 }];

beforeEach(() => {
  document.title = 'FlowQueue';
  vi.mocked(api.enqueueJob).mockReset();
});
afterEach(cleanup);

const setup = () => {
  const user = userEvent.setup();
  render(<EnqueueForm queues={queues} onJobEnqueued={vi.fn()} />);
  return user;
};
const payloadBox = () => screen.getByLabelText('Payload (JSON)') as HTMLTextAreaElement;

describe('enqueue form errors', () => {
  it('checks each field and says what to do', () => {
    expect(validateEnqueue({ jobName: 'x', idempotencyKey: '', payload: '{"a":1}' })).toEqual([]);
    expect(validateEnqueue({ jobName: '  ', idempotencyKey: '', payload: '{"a":1}' })).toEqual([
      { field: 'job-name', message: 'Enter a job name, for example send_welcome_email.' },
    ]);
    expect(validateEnqueue({ jobName: 'x', idempotencyKey: 'k'.repeat(201), payload: '[1]' }).map((p) => p.field)).toEqual(['idempotency-key', 'job-payload']);
    expect(validateEnqueue({ jobName: 'x', idempotencyKey: '', payload: '{nope' })[0].message).toMatch(/not valid JSON.*send it again/);
  });

  it('shows a summary that takes focus, links to the fields and keeps what was typed', async () => {
    const user = setup();
    await user.clear(screen.getByLabelText('Job name'));
    await user.clear(payloadBox());
    await user.click(payloadBox());
    await user.paste('{nope');
    await user.click(screen.getByRole('button', { name: 'Enqueue job' }));

    const summary = screen.getByRole('alert');
    expect(within(summary).getByRole('heading', { name: 'There is a problem' })).toBeInTheDocument();
    expect(document.activeElement).toBe(summary);
    expect(document.title).toBe('Error: FlowQueue');
    expect(api.enqueueJob).not.toHaveBeenCalled();

    // The same words sit beside each field, and the fields are marked.
    for (const link of within(summary).getAllByRole('link')) {
      expect(screen.getAllByText(link.textContent!).length).toBe(2);
    }
    expect(screen.getByLabelText('Job name')).toHaveAttribute('aria-invalid', 'true');
    expect(payloadBox()).toHaveAttribute('aria-describedby', 'job-payload-error');

    // Nothing the person typed is lost.
    expect(payloadBox().value).toBe('{nope');
    expect(screen.getByLabelText('Job name')).toHaveValue('');

    await user.click(within(summary).getByRole('link', { name: /Enter a job name/ }));
    expect(document.activeElement).toBe(screen.getByLabelText('Job name'));
  });

  it('sends the job once the problems are fixed and clears the summary and the title', async () => {
    vi.mocked(api.enqueueJob).mockResolvedValue({ job: { id: 'job-1' } as never, duplicate: false });
    const user = setup();
    await user.clear(screen.getByLabelText('Job name'));
    await user.click(screen.getByRole('button', { name: 'Enqueue job' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Job name'), 'send_welcome_email');
    await user.click(screen.getByRole('button', { name: 'Enqueue job' }));
    expect(await screen.findByText('Enqueued job job-1.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.title).toBe('FlowQueue');
    expect(api.enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('has no accessibility violations while it shows errors', async () => {
    const user = setup();
    await user.clear(screen.getByLabelText('Job name'));
    await user.click(screen.getByRole('button', { name: 'Enqueue job' }));
    expect(await axe(document.body)).toHaveNoViolations();
  });
});

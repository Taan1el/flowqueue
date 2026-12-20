import React, { useRef } from 'react';
import { RotateCcw } from 'lucide-react';
import type { Job } from '../../../shared/types.js';
import { formatTime } from '../utils/format.js';
import { useFocusAfterRemoval } from '../utils/useFocusAfterRemoval.js';

interface DeadLettersProps {
  jobs: Job[];
  onInspectJob: (jobId: string) => void;
  onReplayJob: (jobId: string) => void;
}

export const DeadLetters: React.FC<DeadLettersProps> = ({ jobs, onInspectJob, onReplayJob }) => {
  const listRef = useRef<HTMLUListElement>(null);
  // A replayed job leaves this list; focus moves to the next one, or to the list when none is left.
  const keepFocus = useFocusAfterRemoval(
    jobs,
    () => Array.from(listRef.current?.querySelectorAll<HTMLElement>('.dead-letter-actions button:last-child') ?? []),
    () => listRef.current
  );
  return (
  <ul className="dense-list" ref={listRef} tabIndex={-1} aria-label="Dead letters">
    {jobs.length === 0 && <li className="list-empty">No dead letters. Every job has finished or is still being retried.</li>}
    {jobs.map((job) => (
      <li key={job.id} className="dead-letter">
        <div className="dead-letter-head">
          <span className="dead-letter-name">{job.name}</span>
          <span className="dead-letter-meta">
            {`${job.queue_name || '-'} · ${job.attempts} / ${job.max_retries} attempts · ${formatTime(job.updated_at)}`}
          </span>
        </div>
        <p className="dead-letter-error">{job.error || 'No error recorded.'}</p>
        <div className="dead-letter-actions">
          <button
            className="btn btn-secondary btn-compact"
            onClick={() => onInspectJob(job.id)}
            aria-label={`Inspect dead letter ${job.name}`}
          >
            Inspect
          </button>
          <button
            className="btn btn-secondary btn-compact"
            onClick={() => {
              keepFocus(jobs.indexOf(job));
              onReplayJob(job.id);
            }}
            aria-label={`Replay dead letter ${job.name} from the list`}
          >
            <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
            Replay
          </button>
        </div>
      </li>
    ))}
  </ul>
  );
};

import React, { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react';
import type { Job, JobPriority, JobStatus } from '../../../shared/types.js';
import type { QueueWithStats } from '../services/index.js';
import { StatusDot, STATUS_LABELS } from './StatusDot.js';
import { formatTime, shortId } from '../utils/format.js';
import { Breakable } from './Breakable.js';
import { useFocusAfterRemoval } from '../utils/useFocusAfterRemoval.js';

interface JobsTableProps {
  jobs: Job[];
  queues: QueueWithStats[];
  selectedQueueId: string | null;
  onSelectQueueId: (queueId: string | null) => void;
  statusFilter: JobStatus | null;
  onSelectStatusFilter: (status: JobStatus | null) => void;
  priorityFilter: JobPriority | null;
  onSelectPriorityFilter: (priority: JobPriority | null) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onInspectJob: (jobId: string) => void;
  onReplayJob: (jobId: string) => void;
  /** Position of the first row among all matching jobs, newest first. */
  offset: number;
  /** All jobs that match the filters, across every page. */
  total: number;
  hasNewer: boolean;
  hasOlder: boolean;
  onNewer: () => void;
  onOlder: () => void;
}

const STATUS_FILTERS: (JobStatus | null)[] = [null, 'queued', 'processing', 'completed', 'dlq'];

export const JobsTable: React.FC<JobsTableProps> = ({
  jobs,
  queues,
  selectedQueueId,
  onSelectQueueId,
  statusFilter,
  onSelectStatusFilter,
  priorityFilter,
  onSelectPriorityFilter,
  searchQuery,
  onSearchChange,
  onInspectJob,
  onReplayJob,
  offset,
  total,
  hasNewer,
  hasOlder,
  onNewer,
  onOlder,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  // A replayed job loses its Replay button; focus goes to that row's name, or to the table when no row is left.
  const keepFocus = useFocusAfterRemoval(
    jobs,
    () => Array.from(scrollRef.current?.querySelectorAll<HTMLElement>('.name-btn') ?? []),
    () => scrollRef.current
  );
  const newerRef = useRef<HTMLButtonElement>(null);
  const olderRef = useRef<HTMLButtonElement>(null);
  const lastPageMove = useRef<'newer' | 'older' | null>(null);

  // A new page starts at its top row. If the button just used is now disabled
  // (first or last page), move focus to the other one instead of losing it.
  // This waits for the new page's rows: a refresh of the same page changes
  // `jobs` too but leaves the scroll position alone.
  useEffect(() => {
    const moved = lastPageMove.current;
    if (!moved) return;
    lastPageMove.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (moved === 'older' && olderRef.current?.disabled) newerRef.current?.focus();
    if (moved === 'newer' && newerRef.current?.disabled) olderRef.current?.focus();
  }, [jobs]);

  const goTo = (direction: 'newer' | 'older') => {
    lastPageMove.current = direction;
    if (direction === 'older') onOlder();
    else onNewer();
  };

  return (
    <div>
      <div className="toolbar">
        <div className="field">
          <label className="field-label" htmlFor="filter-queue">
            Queue
          </label>
          <select id="filter-queue" value={selectedQueueId || ''} onChange={(e) => onSelectQueueId(e.target.value || null)}>
            <option value="">All queues</option>
            {queues.map((q) => (
              <option key={q.id} value={q.id}>
                {q.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="filter-priority">
            Priority
          </label>
          <select
            id="filter-priority"
            value={priorityFilter || ''}
            onChange={(e) => onSelectPriorityFilter((e.target.value as JobPriority) || null)}
          >
            <option value="">All priorities</option>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </div>
        <div className="field grow">
          <label className="field-label" htmlFor="search-jobs">
            Search
          </label>
          <input
            id="search-jobs"
            type="search"
            placeholder="Job name, payload or id"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />
        </div>
      </div>

      <div className="toolbar">
        <fieldset className="segmented">
          <legend className="sr-only">Filter jobs by status</legend>
          {STATUS_FILTERS.map((s) => (
            <button key={s || 'all'} type="button" aria-pressed={statusFilter === s} onClick={() => onSelectStatusFilter(s)}>
              {s ? STATUS_LABELS[s] : 'All'}
            </button>
          ))}
        </fieldset>
      </div>

      <div ref={scrollRef} className="table-wrapper jobs-scroll" role="region" tabIndex={0} aria-label="Jobs table">
        <table className="data-table">
          <thead>
            <tr>
              <th>Job</th>
              <th className="col-queue">Queue</th>
              <th>Status</th>
              <th>Attempts</th>
              <th className="col-runs">Runs at</th>
              <th className="actions">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {jobs.length === 0 ? (
              <tr>
                <td colSpan={6} className="cell-empty">
                  No jobs match these filters.
                </td>
              </tr>
            ) : (
              jobs.map((job) => (
                <tr key={job.id} onClick={() => onInspectJob(job.id)}>
                  <td>
                    <button
                      className="name-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onInspectJob(job.id);
                      }}
                      aria-label={`Inspect job ${job.name}`}
                    >
                      <span className="primary">
                        <Breakable text={job.name} />
                      </span>
                      <span className="secondary">{`${shortId(job.id)}, ${job.priority}`}</span>
                      <span className="secondary phone-detail">{`${job.queue_name || '-'}, ${formatTime(job.run_at)}`}</span>
                    </button>
                  </td>
                  <td className="num col-queue">{job.queue_name || '-'}</td>
                  <td>
                    <StatusDot status={job.status} />
                  </td>
                  <td className="num">{`${job.attempts} / ${job.max_retries}`}</td>
                  <td className="num col-runs">{formatTime(job.run_at)}</td>
                  <td className="actions">
                    {job.status === 'dlq' && (
                      <button
                        className="btn btn-secondary btn-compact"
                        onClick={(e) => {
                          e.stopPropagation();
                          keepFocus(jobs.indexOf(job));
                          onReplayJob(job.id);
                        }}
                        aria-label={`Replay dead letter ${job.name}`}
                      >
                        <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span className="replay-label">Replay</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {(hasNewer || hasOlder) && (
        <nav className="pager" aria-label="Job pages">
          <button ref={newerRef} type="button" className="btn btn-secondary" disabled={!hasNewer} onClick={() => goTo('newer')}>
            <ChevronLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            Newer
          </button>
          <span className="pager-range">
            {jobs.length > 0 ? `${offset + 1} to ${offset + jobs.length} of ${total}` : `0 of ${total}`}
          </span>
          <button ref={olderRef} type="button" className="btn btn-secondary" disabled={!hasOlder} onClick={() => goTo('older')}>
            Older
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </nav>
      )}
    </div>
  );
};

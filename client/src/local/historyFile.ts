import { buildQueueHistory, type JobRowInput, type QueueHistory } from './historyStats.js';

/** Limits for one imported file. They keep a parse inside the memory a browser tab can spare. */
export const HISTORY_LIMITS = {
  fileBytes: 25 * 1024 * 1024,
  rows: 400_000,
  queues: 100,
  attempts: 100,
  /** Longest run kept, one day, which is also the planner's limit for a run. */
  runMs: 86_400_000,
  /** Problems listed in a report. The count of the rest is still given. */
  problemsKept: 25,
};

export const JOB_HEADER = ['job_id', 'queue', 'enqueued_at', 'started_at', 'finished_at', 'status', 'attempts'] as const;
const OPTIONAL_COLUMNS = ['priority'] as const;

export interface ImportProblem {
  /** Line of the file where the row starts, counted from 1 with the header on line 1. */
  line: number;
  message: string;
}

export interface ImportReport {
  fileName: string;
  format: 'jobs' | 'durations';
  /** Rows (or lines) that held data, readable or not. Blank lines are not counted. */
  rowsRead: number;
  rowsSkipped: number;
  /** The first problems, in file order. */
  problems: ImportProblem[];
  /** Problems beyond the ones listed. */
  problemsHidden: number;
}

export type ImportResult =
  | { ok: true; queues: QueueHistory[]; report: ImportReport }
  | { ok: false; message: string; problems: ImportProblem[] };

const MB = 1024 * 1024;

/** The message for a file over the size limit, or null when the file fits. */
export function sizeProblem(name: string, bytes: number): string | null {
  if (bytes <= HISTORY_LIMITS.fileBytes) return null;
  return `${name} is ${(bytes / MB).toFixed(1)} MB and the limit is ${HISTORY_LIMITS.fileBytes / MB} MB (about ${HISTORY_LIMITS.rows.toLocaleString('en-US')} rows). Export one queue or a shorter date range, then import it.`;
}

interface RawRecord {
  line: number;
  fields: string[];
  /** A quote was opened and never closed, so the rest of the file was read as one value. */
  unterminated: boolean;
  /** Text followed a closing quote inside a value. */
  strayQuote: boolean;
}

function countLines(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

/**
 * Splits CSV text into records. Handles a byte order mark, CRLF, LF and CR line
 * ends, quoted values with doubled quotes, and line breaks inside quotes. Blank
 * lines are skipped. Each record carries the line it started on.
 */
export function* csvRecords(text: string): Generator<RawRecord> {
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  while (i < n) {
    const startLine = line;
    const fields: string[] = [];
    let unterminated = false;
    let strayQuote = false;
    let quotedAny = false;
    for (;;) {
      let value = '';
      if (text[i] === '"') {
        quotedAny = true;
        i += 1;
        for (;;) {
          const close = text.indexOf('"', i);
          if (close === -1) {
            value += text.slice(i);
            line += countLines(text, i, n);
            i = n;
            unterminated = true;
            break;
          }
          value += text.slice(i, close);
          line += countLines(text, i, close);
          if (text[close + 1] === '"') {
            value += '"';
            i = close + 2;
            continue;
          }
          i = close + 1;
          break;
        }
        // Anything between the closing quote and the next separator is kept, but reported.
        let stop = i;
        while (stop < n && text[stop] !== ',' && text[stop] !== '\n' && text[stop] !== '\r') stop += 1;
        if (stop > i) {
          strayQuote = true;
          value += text.slice(i, stop);
          i = stop;
        }
      } else {
        let stop = i;
        while (stop < n && text[stop] !== ',' && text[stop] !== '\n' && text[stop] !== '\r') stop += 1;
        value = text.slice(i, stop);
        i = stop;
      }
      fields.push(value);
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }
    if (text[i] === '\r') i += text[i + 1] === '\n' ? 2 : 1;
    else if (text[i] === '\n') i += 1;
    line += 1;
    if (!quotedAny && fields.length === 1 && fields[0].trim() === '') continue;
    yield { line: startLine, fields, unterminated, strayQuote };
  }
}

const EPOCH_MS_MIN = Date.UTC(2000, 0, 1);
const EPOCH_MS_MAX = Date.UTC(2100, 0, 1);
const ISO_START = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

/** Milliseconds since the epoch for an ISO 8601 text (a missing zone means UTC) or whole epoch milliseconds. */
export function parseTimestamp(raw: string, column: string): number | string {
  const text = raw.trim();
  if (text === '') return `${column} is empty`;
  if (/^\d+$/.test(text)) {
    const ms = Number(text);
    if (ms >= EPOCH_MS_MIN && ms <= EPOCH_MS_MAX) return ms;
    if (ms >= EPOCH_MS_MIN / 1000 && ms <= EPOCH_MS_MAX / 1000) {
      return `${column} "${text}" looks like epoch seconds; use epoch milliseconds or an ISO 8601 time`;
    }
    return `${column} "${text}" is not a time between 2000 and 2099 in epoch milliseconds`;
  }
  if (!ISO_START.test(text)) return `${column} "${text.slice(0, 40)}" is neither an ISO 8601 time nor epoch milliseconds`;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) && /[T ]/i.test(text);
  const dateOnly = !/[T ]/i.test(text);
  // A zone written as +0200 is read as +02:00, which every browser parses.
  const normal = text.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, (whole, h: string, m: string) => (dateOnly ? whole : `${h}:${m}`));
  const ms = Date.parse(hasZone || dateOnly ? normal : `${normal}Z`);
  if (Number.isNaN(ms)) return `${column} "${text.slice(0, 40)}" is not a real date and time`;
  if (ms < EPOCH_MS_MIN || ms > EPOCH_MS_MAX) return `${column} "${text.slice(0, 40)}" is not a time between 2000 and 2099`;
  return ms;
}

function quoteName(value: string): string {
  return value.length > 40 ? `${value.slice(0, 40)}...` : value;
}

function finish(
  fileName: string,
  format: ImportReport['format'],
  rowsRead: number,
  problems: ImportProblem[],
  build: () => QueueHistory[]
): ImportResult {
  const skipped = problems.length;
  if (rowsRead === 0) {
    return { ok: false, message: `${fileName} has no ${format === 'jobs' ? 'job rows' : 'duration lines'} below the ${format === 'jobs' ? 'header' : 'first line'}.`, problems };
  }
  if (skipped * 2 >= rowsRead) {
    const first = problems[0];
    return {
      ok: false,
      message: `${skipped} of ${rowsRead} rows in ${fileName} could not be read, so nothing was imported. The first problem is on line ${first.line}: ${first.message}.`,
      problems: problems.slice(0, HISTORY_LIMITS.problemsKept),
    };
  }
  return {
    ok: true,
    queues: build(),
    report: {
      fileName,
      format,
      rowsRead,
      rowsSkipped: skipped,
      problems: problems.slice(0, HISTORY_LIMITS.problemsKept),
      problemsHidden: Math.max(0, skipped - HISTORY_LIMITS.problemsKept),
    },
  };
}

/** Reads a job history CSV. A minority of bad rows is skipped and reported; a file that is mostly bad is refused. */
export function readJobHistory(text: string, fileName: string): ImportResult {
  const records = csvRecords(text);
  const head = records.next();
  if (head.done) return { ok: false, message: `${fileName} is empty. Expected a header line: ${JOB_HEADER.join(',')}.`, problems: [] };
  const names = head.value.fields.map((field) => field.trim().toLowerCase());
  const allowed: string[] = [...JOB_HEADER, ...OPTIONAL_COLUMNS];
  const missing = JOB_HEADER.filter((column) => !names.includes(column));
  if (missing.length > 0) {
    return {
      ok: false,
      message: `${fileName} line ${head.value.line}: the header is missing ${missing.map((m) => `"${m}"`).join(', ')}. Expected ${JOB_HEADER.join(',')}, and optionally priority.`,
      problems: [],
    };
  }
  const duplicate = names.find((name, index) => allowed.includes(name) && names.indexOf(name) !== index);
  if (duplicate) return { ok: false, message: `${fileName} line ${head.value.line}: the column "${duplicate}" appears twice in the header.`, problems: [] };
  const at = (column: string) => names.indexOf(column);
  const col = {
    id: at('job_id'), queue: at('queue'), enqueued: at('enqueued_at'), started: at('started_at'),
    finished: at('finished_at'), status: at('status'), attempts: at('attempts'), priority: at('priority'),
  };

  const problems: ImportProblem[] = [];
  const byQueue = new Map<string, JobRowInput[]>();
  const seen = new Map<string, number>();
  let rowsRead = 0;

  for (const record of records) {
    if (rowsRead >= HISTORY_LIMITS.rows) {
      return { ok: false, message: `${fileName} has more than ${HISTORY_LIMITS.rows.toLocaleString('en-US')} rows (the limit stops at line ${record.line}). Export one queue or a shorter date range, then import it.`, problems: [] };
    }
    rowsRead += 1;
    const problem = (message: string) => problems.push({ line: record.line, message });
    if (record.unterminated) {
      problem('a quoted value is never closed, so the rest of the file was read as part of this row');
      continue;
    }
    if (record.strayQuote) {
      problem('text follows a closing quote inside a value');
      continue;
    }
    if (record.fields.length !== names.length) {
      problem(`has ${record.fields.length} ${record.fields.length === 1 ? 'value' : 'values'}, expected ${names.length} to match the header`);
      continue;
    }
    const value = (index: number) => record.fields[index].trim();

    const jobId = value(col.id);
    if (jobId === '') { problem('job_id is empty'); continue; }
    const queue = value(col.queue);
    if (queue === '') { problem('queue is empty'); continue; }
    if (queue.length > 64) { problem(`queue "${quoteName(queue)}" is longer than 64 characters`); continue; }
    if (/[\u0000-\u001f]/.test(queue)) { problem('queue contains a control character'); continue; }

    const times: number[] = [];
    let timeProblem: string | null = null;
    for (const [index, column] of [[col.enqueued, 'enqueued_at'], [col.started, 'started_at'], [col.finished, 'finished_at']] as const) {
      const parsed = parseTimestamp(record.fields[index], column);
      if (typeof parsed === 'string') { timeProblem = parsed; break; }
      times.push(parsed);
    }
    if (timeProblem) { problem(timeProblem); continue; }
    const [enqueuedMs, startedMs, finishedMs] = times;
    if (startedMs < enqueuedMs) { problem('started_at is before enqueued_at'); continue; }
    if (finishedMs < startedMs) { problem('finished_at is before started_at'); continue; }
    if (finishedMs - startedMs > HISTORY_LIMITS.runMs) { problem('the run lasted more than 24 hours, which the planner does not model'); continue; }

    const status = value(col.status).toLowerCase();
    if (status !== 'ok' && status !== 'failed' && status !== 'dead') {
      problem(`status "${quoteName(value(col.status))}" must be ok, failed or dead`);
      continue;
    }
    const attemptsText = value(col.attempts);
    const attempts = Number(attemptsText);
    if (!/^\d+$/.test(attemptsText) || attempts < 1 || attempts > HISTORY_LIMITS.attempts) {
      problem(`attempts "${quoteName(attemptsText)}" must be a whole number from 1 to ${HISTORY_LIMITS.attempts}`);
      continue;
    }
    let priority: JobRowInput['priority'];
    if (col.priority !== -1 && value(col.priority) !== '') {
      const text = value(col.priority).toLowerCase();
      if (text !== 'high' && text !== 'normal' && text !== 'low') {
        problem(`priority "${quoteName(value(col.priority))}" must be high, normal or low`);
        continue;
      }
      priority = text;
    }
    const earlier = seen.get(jobId);
    if (earlier !== undefined) {
      problem(`job_id "${quoteName(jobId)}" already appeared on line ${earlier}`);
      continue;
    }
    if (!byQueue.has(queue) && byQueue.size >= HISTORY_LIMITS.queues) {
      return { ok: false, message: `${fileName} line ${record.line}: more than ${HISTORY_LIMITS.queues} queues. Check the queue column, or import fewer queues at a time.`, problems: [] };
    }
    seen.set(jobId, record.line);
    const rows = byQueue.get(queue) ?? [];
    rows.push({ enqueuedMs, startedMs, finishedMs, status, attempts, priority });
    byQueue.set(queue, rows);
  }

  return finish(fileName, 'jobs', rowsRead, problems, () =>
    [...byQueue.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, rows]) => buildQueueHistory({ name, file: fileName, rows }))
  );
}

export interface DurationOptions {
  queue: string;
  /** Jobs per minute set by hand, since a durations file has no arrival times. */
  perMinute?: number | null;
  /** Jobs in the busiest minute, also set by hand. */
  peakPerMinute?: number | null;
}

/** Reads a durations file: one `duration_ms` number per line, with an optional `duration_ms` header line. */
export function readDurations(text: string, fileName: string, options: DurationOptions): ImportResult {
  const queue = options.queue.trim();
  if (queue === '') return { ok: false, message: 'Enter a queue name for the durations.', problems: [] };
  if (queue.length > 64) return { ok: false, message: 'The queue name is longer than 64 characters.', problems: [] };
  const perMinute = options.perMinute ?? null;
  const peak = options.peakPerMinute ?? null;
  if (perMinute !== null && (!Number.isFinite(perMinute) || perMinute <= 0 || perMinute > 1_000_000)) {
    return { ok: false, message: 'Jobs per minute must be a number above 0 and up to 1,000,000.', problems: [] };
  }
  if (peak !== null && (!Number.isFinite(peak) || peak <= 0 || peak > 1_000_000)) {
    return { ok: false, message: 'Jobs in the busiest minute must be a number above 0 and up to 1,000,000.', problems: [] };
  }
  const durations: number[] = [];
  const problems: ImportProblem[] = [];
  let rowsRead = 0;
  let headerSeen = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = source.split(/\r\n|\n|\r/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim();
    if (raw === '') continue;
    const unquoted = raw.replace(/^"(.*)"$/, '$1').trim();
    if (!headerSeen && durations.length === 0 && rowsRead === 0) {
      headerSeen = true;
      if (unquoted.toLowerCase() === 'duration_ms') continue;
    }
    if (rowsRead >= HISTORY_LIMITS.rows) {
      return { ok: false, message: `${fileName} has more than ${HISTORY_LIMITS.rows.toLocaleString('en-US')} lines (the limit stops at line ${index + 1}). Use a shorter sample.`, problems: [] };
    }
    rowsRead += 1;
    const problem = (message: string) => problems.push({ line: index + 1, message });
    if (!/^\d+(?:\.\d+)?$/.test(unquoted)) {
      problem(`"${quoteName(raw)}" is not one duration in milliseconds, such as 250 or 1200.5`);
      continue;
    }
    const ms = Number(unquoted);
    if (ms > HISTORY_LIMITS.runMs) {
      problem(`${unquoted} ms is more than 24 hours, which the planner does not model`);
      continue;
    }
    durations.push(ms);
  }
  return finish(fileName, 'durations', rowsRead, problems, () => [
    buildQueueHistory({ name: queue, file: fileName, durations, perMinute, peakPerMinute: peak }),
  ]);
}

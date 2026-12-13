import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HISTORY_LIMITS,
  JOB_HEADER,
  csvRecords,
  parseTimestamp,
  readDurations,
  readJobHistory,
  sizeProblem,
  type ImportResult,
} from '../local/historyFile.js';
import { importFile, WORKER_THRESHOLD_BYTES } from '../local/historyImport.js';

const HEADER = JOB_HEADER.join(',');
const T = '2026-03-02T10:00:00Z';

const ok = (result: ImportResult) => {
  if (!result.ok) throw new Error(`expected success, got: ${result.message}`);
  return result;
};
const failed = (result: ImportResult) => {
  if (result.ok) throw new Error('expected a refusal');
  return result;
};

/** A valid data row; `over` replaces the named values. */
function row(over: Partial<Record<(typeof JOB_HEADER)[number], string>> = {}): string {
  const base = { job_id: 'j1', queue: 'orders', enqueued_at: T, started_at: '2026-03-02T10:00:01Z', finished_at: '2026-03-02T10:00:02Z', status: 'ok', attempts: '1' };
  return JOB_HEADER.map((column) => ({ ...base, ...over })[column]).join(',');
}

describe('CSV records', () => {
  it('reads CRLF, LF and CR line ends and a byte order mark', () => {
    const names = (text: string) => [...csvRecords(text)].map((r) => r.fields);
    expect(names('﻿a,b\r\nc,d\r\n')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(names('a,b\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(names('a,b\rc,d\r')).toEqual([['a', 'b'], ['c', 'd']]);
  });

  it('reads quoted values with commas, doubled quotes and line breaks, and counts lines through them', () => {
    const records = [...csvRecords('a,"x, ""y""",c\n"two\nlines",b,c\nlast,row,here\n')];
    expect(records.map((r) => r.fields)).toEqual([['a', 'x, "y"', 'c'], ['two\nlines', 'b', 'c'], ['last', 'row', 'here']]);
    expect(records.map((r) => r.line)).toEqual([1, 2, 4]);
  });

  it('skips blank lines but keeps counting them, and keeps empty values', () => {
    const records = [...csvRecords('a,b\n\n   \nc,,\n')];
    expect(records.map((r) => [r.line, r.fields])).toEqual([[1, ['a', 'b']], [4, ['c', '', '']]]);
  });

  it('flags a quote that never closes and text after a closing quote', () => {
    expect([...csvRecords('a,"never closed\nmore')][0].unterminated).toBe(true);
    expect([...csvRecords('a,"x"y,b')][0].strayQuote).toBe(true);
  });
});

describe('timestamps', () => {
  it('reads ISO 8601 with and without a zone, offsets and epoch milliseconds', () => {
    const utc = Date.UTC(2026, 2, 2, 10, 0, 0);
    expect(parseTimestamp('2026-03-02T10:00:00Z', 't')).toBe(utc);
    expect(parseTimestamp('2026-03-02T10:00:00.250Z', 't')).toBe(utc + 250);
    expect(parseTimestamp('2026-03-02 10:00:00', 't')).toBe(utc);
    expect(parseTimestamp('2026-03-02T10:00', 't')).toBe(utc);
    expect(parseTimestamp('2026-03-02T12:00:00+02:00', 't')).toBe(utc);
    expect(parseTimestamp('2026-03-02T12:00:00+0200', 't')).toBe(utc);
    expect(parseTimestamp('2026-03-02', 't')).toBe(Date.UTC(2026, 2, 2));
    expect(parseTimestamp(String(utc), 't')).toBe(utc);
  });

  it('names the column and the problem for values it cannot use', () => {
    expect(parseTimestamp('', 'started_at')).toBe('started_at is empty');
    expect(parseTimestamp('1772445600', 'enqueued_at')).toMatch(/enqueued_at "1772445600" looks like epoch seconds; use epoch milliseconds/);
    expect(parseTimestamp('yesterday', 'finished_at')).toMatch(/finished_at "yesterday" is neither an ISO 8601 time nor epoch milliseconds/);
    expect(parseTimestamp('2026-13-45T10:00:00Z', 'finished_at')).toMatch(/is not a real date and time/);
    expect(parseTimestamp('12', 'finished_at')).toMatch(/is not a time between 2000 and 2099/);
  });
});

describe('job history files', () => {
  it('reads a file with a byte order mark, CRLF line ends, quotes and columns in any order', () => {
    const text = `﻿status,attempts,job_id,queue,priority,enqueued_at,started_at,finished_at,extra\r\n` +
      `ok,1,a1,"mail, bulk",HIGH,${T},2026-03-02T10:00:01Z,2026-03-02T10:00:03Z,ignored\r\n` +
      `dead,3,a2,"mail, bulk",low,${T},2026-03-02T10:00:01Z,2026-03-02T10:00:04Z,x\r\n`;
    const result = ok(readJobHistory(text, 'jobs.csv'));
    expect(result.queues.map((q) => q.name)).toEqual(['mail, bulk']);
    expect(result.queues[0].jobs).toBe(2);
    expect(result.queues[0].priorities).toEqual({ high: 1, normal: 0, low: 1 });
    expect(result.queues[0].statuses).toEqual({ ok: 1, failed: 0, dead: 1 });
    expect(result.report).toMatchObject({ rowsRead: 2, rowsSkipped: 0, problems: [] });
  });

  it('splits rows into queues, sorted by name', () => {
    const text = [HEADER, row({ job_id: '1', queue: 'zeta' }), row({ job_id: '2', queue: 'alpha' }), row({ job_id: '3', queue: 'zeta' })].join('\n');
    const result = ok(readJobHistory(text, 'jobs.csv'));
    expect(result.queues.map((q) => [q.name, q.jobs])).toEqual([['alpha', 1], ['zeta', 2]]);
  });

  it('skips a minority of bad rows and reports each with its real line number', () => {
    const lines = [
      HEADER, // 1
      row({ job_id: '1' }), // 2
      row({ job_id: '2', status: 'weird' }), // 3
      row({ job_id: '3' }), // 4
      `"4","orders","${T}","multi\nline"`, // 5 and 6 (a quoted line break, and too few values)
      row({ job_id: '5' }), // 7
      row({ job_id: '6', started_at: '2026-03-02T09:59:00Z' }), // 8
      row({ job_id: '7' }), // 9
      row({ job_id: '1' }), // 10
      row({ job_id: '8' }), // 11
      row({ job_id: '9', attempts: '0' }), // 12
      row({ job_id: '10' }), // 13
      row({ job_id: '11' }), // 14
      row({ job_id: '12', queue: '' }), // 15
      row({ job_id: '13' }), // 16
      row({ job_id: '14' }), // 17
      row({ job_id: '15' }), // 18
      row({ job_id: '16' }), // 19
    ];
    const result = ok(readJobHistory(lines.join('\r\n'), 'jobs.csv'));
    expect(result.report.rowsRead).toBe(17);
    expect(result.report.rowsSkipped).toBe(6);
    expect(result.queues[0].jobs).toBe(11);
    expect(result.report.problems.map((p) => p.line)).toEqual([3, 5, 8, 10, 12, 15]);
    expect(result.report.problems[0].message).toBe('status "weird" must be ok, failed or dead');
    expect(result.report.problems[1].message).toBe('has 4 values, expected 7 to match the header');
    expect(result.report.problems[2].message).toBe('started_at is before enqueued_at');
    expect(result.report.problems[3].message).toBe('job_id "1" already appeared on line 2');
    expect(result.report.problems[4].message).toBe('attempts "0" must be a whole number from 1 to 100');
    expect(result.report.problems[5].message).toBe('queue is empty');
  });

  it('lists only the first problems and counts the rest', () => {
    const lines = [HEADER];
    for (let i = 0; i < 200; i += 1) lines.push(row({ job_id: `ok${i}` }));
    for (let i = 0; i < 40; i += 1) lines.push(row({ job_id: `bad${i}`, status: 'nope' }));
    const result = ok(readJobHistory(lines.join('\n'), 'jobs.csv'));
    expect(result.report.rowsSkipped).toBe(40);
    expect(result.report.problems).toHaveLength(HISTORY_LIMITS.problemsKept);
    expect(result.report.problemsHidden).toBe(40 - HISTORY_LIMITS.problemsKept);
  });

  it('refuses a file where half the rows or more are bad, naming the first problem', () => {
    const text = [HEADER, row({ job_id: '1' }), row({ job_id: '2', status: 'x' }), row({ job_id: '3', attempts: 'many' })].join('\n');
    const result = failed(readJobHistory(text, 'jobs.csv'));
    expect(result.message).toBe('2 of 3 rows in jobs.csv could not be read, so nothing was imported. The first problem is on line 3: status "x" must be ok, failed or dead.');
    expect(result.problems.map((p) => p.line)).toEqual([3, 4]);
  });

  it('names the file and line when the header lacks a column', () => {
    const result = failed(readJobHistory('job_id,queue,enqueued_at,started_at,finished_at,status\n1,a,x,y,z,ok\n', 'jobs.csv'));
    expect(result.message).toBe(`jobs.csv line 1: the header is missing "attempts". Expected ${HEADER}, and optionally priority.`);
  });

  it('refuses an empty file, a header with no rows and a repeated column', () => {
    expect(failed(readJobHistory('', 'jobs.csv')).message).toMatch(/jobs.csv is empty. Expected a header line/);
    expect(failed(readJobHistory(`${HEADER}\n`, 'jobs.csv')).message).toBe('jobs.csv has no job rows below the header.');
    expect(failed(readJobHistory(`${HEADER},status\n`, 'jobs.csv')).message).toBe('jobs.csv line 1: the column "status" appears twice in the header.');
  });

  it('reports an unclosed quote on the line where it opened', () => {
    const text = [HEADER, row({ job_id: '1' }), row({ job_id: '2' }), row({ job_id: '3' }), `4,"orders,${T}`].join('\n');
    const result = ok(readJobHistory(text, 'jobs.csv'));
    expect(result.report.problems).toEqual([{ line: 5, message: 'a quoted value is never closed, so the rest of the file was read as part of this row' }]);
  });

  it('reads epoch milliseconds and explains epoch seconds', () => {
    const ms = Date.UTC(2026, 2, 2, 10);
    const good = (id: string) => row({ job_id: id, enqueued_at: String(ms), started_at: String(ms + 500), finished_at: String(ms + 900) });
    const seconds = row({ job_id: '2', enqueued_at: String(ms / 1000), started_at: String(ms / 1000), finished_at: String(ms / 1000) });
    const result = ok(readJobHistory([HEADER, good('1'), good('3'), good('4'), seconds].join('\n'), 'jobs.csv'));
    expect(result.queues[0].duration?.p50Ms).toBe(400);
    expect(result.report.problems[0].message).toMatch(/enqueued_at "\d+" looks like epoch seconds/);
  });

  it('rejects a run longer than a day and an unknown priority', () => {
    const withPriority = (line: string, priority = '') => `${line},${priority}`;
    const text = [
      `${HEADER},priority`,
      withPriority(row({ job_id: '1' })),
      withPriority(row({ job_id: '2' })),
      withPriority(row({ job_id: '3' })),
      withPriority(row({ job_id: '4', finished_at: '2026-03-04T10:00:00Z' })),
      withPriority(row({ job_id: '5' }), 'urgent'),
    ].join('\n');
    const result = ok(readJobHistory(text, 'jobs.csv'));
    expect(result.report.problems.map((p) => p.message)).toEqual([
      'the run lasted more than 24 hours, which the planner does not model',
      'priority "urgent" must be high, normal or low',
    ]);
  });
});

describe('size limits', () => {
  it('states the file size and the limit in the message', () => {
    expect(sizeProblem('big.csv', 1024)).toBeNull();
    expect(sizeProblem('big.csv', 41.2 * 1024 * 1024)).toBe('big.csv is 41.2 MB and the limit is 25 MB (about 400,000 rows). Export one queue or a shorter date range, then import it.');
  });

  it('refuses a big file before reading any of it', async () => {
    const file = { name: 'big.csv', size: HISTORY_LIMITS.fileBytes + 1, text: () => Promise.reject(new Error('should not be read')) } as unknown as File;
    const result = failed(await importFile(file, { kind: 'jobs' }));
    expect(result.message).toMatch(/^big.csv is 25.0 MB and the limit is 25 MB/);
  });

  it('reads a chosen file on the page when it is small', async () => {
    const file = new File([[HEADER, row()].join('\r\n')], 'jobs.csv', { type: 'text/csv' });
    expect(ok(await importFile(file, { kind: 'jobs' })).queues[0].jobs).toBe(1);
  });
});

describe('large files', () => {
  afterEach(() => vi.unstubAllGlobals());
  const large = () => {
    const rows = [HEADER];
    for (let i = 0; rows.join('\n').length < WORKER_THRESHOLD_BYTES; i += 200) {
      for (let j = 0; j < 200; j += 1) rows.push(row({ job_id: `j${i + j}` }));
    }
    return new File([rows.join('\r\n')], 'big.csv', { type: 'text/csv' });
  };

  it('hands a file at the threshold to a worker and uses its answer', async () => {
    const answer = { ok: true, queues: [], report: { fileName: 'big.csv', format: 'jobs', rowsRead: 1, rowsSkipped: 0, problems: [], problemsHidden: 0 } };
    const posted: unknown[] = [];
    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage(message: unknown) { posted.push(message); queueMicrotask(() => this.onmessage?.({ data: answer })); }
      terminate() { /* nothing to stop */ }
    }
    vi.stubGlobal('Worker', FakeWorker);
    const file = large();
    expect(file.size).toBeGreaterThanOrEqual(WORKER_THRESHOLD_BYTES);
    expect(await importFile(file, { kind: 'jobs' })).toBe(answer);
    expect(posted).toEqual([{ file, request: { kind: 'jobs' } }]);
  });

  it('reads the file on the page when the worker cannot start', async () => {
    class BrokenWorker {
      onerror: (() => void) | null = null;
      postMessage() { queueMicrotask(() => this.onerror?.()); }
      terminate() { /* nothing to stop */ }
    }
    vi.stubGlobal('Worker', BrokenWorker);
    const result = ok(await importFile(large(), { kind: 'jobs' }));
    expect(result.queues[0].jobs).toBeGreaterThan(1000);
  });

  it('keeps a small file off the worker', async () => {
    const constructed = vi.fn();
    vi.stubGlobal('Worker', class { constructor() { constructed(); } });
    ok(await importFile(new File([[HEADER, row()].join('\n')], 'small.csv'), { kind: 'jobs' }));
    expect(constructed).not.toHaveBeenCalled();
  });
});

describe('durations files', () => {
  it('reads one number per line, with or without the header, and takes the rate typed in', () => {
    const result = ok(readDurations('﻿duration_ms\r\n100\r\n250.5\r\n\r\n400\r\n', 'runs.txt', { queue: 'mail', perMinute: 12, peakPerMinute: 40 }));
    const queue = result.queues[0];
    expect(queue).toMatchObject({ name: 'mail', source: 'durations', jobs: 3, avgPerMinute: 12, peakPerMinute: 40, arrivalsByHand: true, arrivals: [] });
    expect(queue.duration).toMatchObject({ count: 3, p50Ms: 250.5, maxMs: 400 });
    expect(ok(readDurations('100\n200\n', 'runs.txt', { queue: 'mail' })).queues[0]).toMatchObject({ avgPerMinute: 0, arrivalsByHand: false });
  });

  it('skips bad lines with their line numbers and refuses a mostly bad file', () => {
    const result = ok(readDurations('duration_ms\n100\nabc\n200\n300\n-5\n400\n500\n', 'runs.txt', { queue: 'mail' }));
    expect(result.report.problems).toEqual([
      { line: 3, message: '"abc" is not one duration in milliseconds, such as 250 or 1200.5' },
      { line: 6, message: '"-5" is not one duration in milliseconds, such as 250 or 1200.5' },
    ]);
    expect(failed(readDurations('a\nb\n1\n', 'runs.txt', { queue: 'mail' })).message).toMatch(/^2 of 3 rows in runs.txt could not be read/);
  });

  it('refuses a missing queue name and rates that are not above zero', () => {
    expect(failed(readDurations('1\n', 'r.txt', { queue: ' ' })).message).toBe('Enter a queue name for the durations.');
    expect(failed(readDurations('1\n', 'r.txt', { queue: 'q', perMinute: 0 })).message).toMatch(/Jobs per minute must be a number above 0/);
    expect(failed(readDurations('1\n', 'r.txt', { queue: 'q', peakPerMinute: -2 })).message).toMatch(/busiest minute must be a number above 0/);
  });
});

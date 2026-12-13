import { readDurations, readJobHistory, sizeProblem, type DurationOptions, type ImportResult } from './historyFile.js';

export type ImportRequest = { kind: 'jobs' } | { kind: 'durations'; options: DurationOptions };

/** Files at or above this size are read in a worker, so the page does not freeze while they parse. */
export const WORKER_THRESHOLD_BYTES = 256 * 1024;

export function runImport(text: string, fileName: string, request: ImportRequest): ImportResult {
  return request.kind === 'jobs' ? readJobHistory(text, fileName) : readDurations(text, fileName, request.options);
}

function readText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.readAsText(file);
  });
}

function inWorker(file: File, request: ImportRequest): Promise<ImportResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./history.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<ImportResult | { error: string }>) => {
      worker.terminate();
      if ('error' in event.data) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error('The import worker could not start'));
    };
    worker.postMessage({ file, request });
  });
}

/**
 * Reads one chosen file. A file over the size limit is refused with a message that
 * names the limit before anything is read; a larger one is read in a worker, and if
 * the worker cannot start the page reads it itself.
 */
export async function importFile(file: File, request: ImportRequest): Promise<ImportResult> {
  const tooBig = sizeProblem(file.name, file.size);
  if (tooBig) return { ok: false, message: tooBig, problems: [] };
  if (file.size >= WORKER_THRESHOLD_BYTES && typeof Worker !== 'undefined') {
    try {
      return await inWorker(file, request);
    } catch {
      // Fall through to reading on the page.
    }
  }
  return runImport(await readText(file), file.name, request);
}

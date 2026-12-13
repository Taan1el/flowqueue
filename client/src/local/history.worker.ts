import { runImport, type ImportRequest } from './historyImport.js';
import type { ImportResult } from './historyFile.js';

// Reads and measures a large history file off the page, so the console stays responsive.
const worker = self as unknown as {
  onmessage: ((event: MessageEvent<{ file: File; request: ImportRequest }>) => void) | null;
  postMessage: (response: ImportResult | { error: string }) => void;
};

worker.onmessage = async (event) => {
  const { file, request } = event.data;
  try {
    worker.postMessage(runImport(await file.text(), file.name, request));
  } catch (error) {
    worker.postMessage({ error: error instanceof Error ? error.message : `${file.name} could not be read` });
  }
};

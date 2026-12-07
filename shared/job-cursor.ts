// Cursor for paging GET /api/jobs, shared by the Express server and the
// in-browser demo. The job list is ordered by created_at descending, then id
// ascending, so a cursor holds those two values for the last row a client has
// seen. The next page is every matching row that sorts after it. Unlike an
// offset, that page does not move when new jobs arrive at the top of the list.
//
// On the wire the cursor is base64url text. Clients should treat it as opaque.

export interface JobCursor {
  created_at: string;
  id: string;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CURSOR_LENGTH = 400;
const MAX_ID_LENGTH = 200;

export const INVALID_CURSOR_MESSAGE = 'cursor is not valid; use meta.next_cursor from a previous response';
export const CURSOR_WITH_OFFSET_MESSAGE = 'Use cursor or offset, not both';

export function encodeJobCursor(cursor: JobCursor): string {
  const text = `${cursor.created_at}|${cursor.id}`;
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Returns null for anything that did not come from encodeJobCursor. */
export function decodeJobCursor(value: string): JobCursor | null {
  if (!value || value.length > MAX_CURSOR_LENGTH || !BASE64URL.test(value)) return null;
  let text: string;
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const split = text.indexOf('|');
  if (split < 0) return null;
  const created_at = text.slice(0, split);
  const id = text.slice(split + 1);
  if (!ISO_UTC.test(created_at) || Number.isNaN(Date.parse(created_at))) return null;
  if (!id || id.length > MAX_ID_LENGTH) return null;
  return { created_at, id };
}

/** True when `job` sorts after the cursor row in the newest-first job list. */
export function isAfterCursor(job: JobCursor, cursor: JobCursor): boolean {
  return job.created_at < cursor.created_at || (job.created_at === cursor.created_at && job.id > cursor.id);
}

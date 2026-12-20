import { fingerprint } from './canonical.js';

/** A strong validator for a JSON-serializable resource: the same fields in any key order give the same tag. */
export function strongEtag(value: Record<string, unknown>): string {
  return `"${fingerprint(value).slice(0, 32)}"`;
}

/**
 * Whether an If-Match header allows the write. A missing header always allows it, so clients
 * that do not send one keep working. Comparison is strong: a weak tag never matches.
 */
export function ifMatchAllows(header: string | undefined, current: string): boolean {
  if (header === undefined) return true;
  const wanted = header.split(',').map((tag) => tag.trim());
  return wanted.includes('*') || wanted.includes(current);
}

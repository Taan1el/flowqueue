const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** Clock time such as 14:05:09. */
export function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '-' : timeFormat.format(date);
}

/** Milliseconds as "412 ms" or "5.0 s". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '-';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

/** First eight characters of an id. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Whole seconds until `iso`, or 0 when it is already due. */
export function secondsUntil(iso: string, nowMs: number): number {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - nowMs) / 1000));
}

/** Seconds as "45 s", "3.5 min" or "2.1 h". */
export function formatSeconds(sec: number): string {
  if (sec < 90) return `${Math.round(sec * 10) / 10} s`;
  if (sec < 5400) return `${(sec / 60).toFixed(1)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

/** A range such as "20 to 21 s", or a single value when both ends match. */
export function formatSecondsRange(min: number, max: number): string {
  if (min === max) return formatSeconds(min);
  const low = formatSeconds(min);
  const high = formatSeconds(max);
  const unit = (text: string) => text.split(' ')[1];
  return unit(low) === unit(high) ? `${low.split(' ')[0]} to ${high}` : `${low} to ${high}`;
}

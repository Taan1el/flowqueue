import React, { useEffect, useId, useRef, useState } from 'react';
import type { QueueProfile } from '../../../shared/types.js';
import { formatCount } from '../utils/pluralize.js';

/** Most bars drawn; longer windows group minutes into equal spans. */
export const MAX_BARS = 60;

export interface ArrivalBar {
  /** Start of the first minute in the bar. */
  start: number;
  /** Minutes the bar covers (the last bar of a window can be shorter). */
  minutes: number;
  /** Jobs created in those minutes. */
  jobs: number;
  /** Most jobs created in one of those minutes. */
  peak: number;
}

/**
 * Bars for a measured profile, oldest first. Windows up to MAX_BARS minutes get one
 * bar per minute; longer ones group minutes so each bar can show its busiest minute,
 * which is what the busiest-minute sizing compares against.
 */
export function arrivalBars(profile: Pick<QueueProfile, 'arrivals_per_minute' | 'measured_at'>): {
  spanMinutes: number;
  bars: ArrivalBar[];
} {
  const series = profile.arrivals_per_minute;
  const spanMinutes = Math.max(1, Math.ceil(series.length / MAX_BARS));
  const firstStart = Date.parse(profile.measured_at) - series.length * 60_000;
  const bars: ArrivalBar[] = [];
  for (let i = 0; i < series.length; i += spanMinutes) {
    const slice = series.slice(i, i + spanMinutes);
    bars.push({
      start: firstStart + i * 60_000,
      minutes: slice.length,
      jobs: slice.reduce((sum, n) => sum + n, 0),
      peak: Math.max(...slice),
    });
  }
  return { spanMinutes, bars };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Local wall-clock time as HH:MM. */
export const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const dayOf = (ms: number) => new Date(ms).toDateString();

/** Clock time, marked "yesterday" when it falls on the day before `endMs` (a 24-hour window starts there). */
export const clockFrom = (ms: number, endMs: number) => (dayOf(ms) === dayOf(endMs) ? clock(ms) : `yesterday ${clock(ms)}`);

const trimmed = (value: number) => {
  const text = value.toFixed(4);
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
};

export const barRange = (bar: ArrivalBar, endMs: number) =>
  `${clockFrom(bar.start, endMs)} to ${clockFrom(bar.start + bar.minutes * 60_000, endMs)}`;

export function barText(bar: ArrivalBar, spanMinutes: number, endMs: number): string {
  const range = barRange(bar, endMs);
  if (spanMinutes === 1) return `${range}: ${formatCount(bar.jobs, 'job')}`;
  return `${range}: ${formatCount(bar.jobs, 'job')}, busiest minute ${formatCount(bar.peak, 'job')}`;
}

// Drawing units; the SVG stretches to the panel width.
const BAR_WIDTH = 8;
const GAP = 2;
const HEIGHT = 80;

export const ArrivalsChart: React.FC<{ profile: QueueProfile }> = ({ profile }) => {
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const activeTouch = useRef<number | null>(null);
  const chartId = useId();
  const { spanMinutes, bars } = arrivalBars(profile);
  useEffect(() => {
    setSelected(null);
    setHovered(null);
    setAnnouncement('');
    activeTouch.current = null;
  }, [profile]);
  if (bars.length === 0) return null;

  const top = Math.max(1, ...bars.map((b) => b.peak));
  const width = bars.length * (BAR_WIDTH + GAP);
  const busiestIndex = bars.reduce((best, b, i) => (b.peak > bars[best].peak ? i : best), 0);
  const end = Date.parse(profile.measured_at);
  const average = trimmed(profile.jobs_per_minute);
  const averageY = HEIGHT - (Math.min(profile.jobs_per_minute, top) / top) * HEIGHT;
  const validHovered = hovered !== null && hovered < bars.length ? hovered : null;
  const validSelected = selected !== null && selected < bars.length ? selected : null;
  const shown = validHovered ?? validSelected ?? busiestIndex;
  const title = spanMinutes === 1 ? 'Jobs created per minute' : `Busiest minute in each ${spanMinutes}-minute span`;
  const busiestText =
    profile.busiest_minute_start === null
      ? 'no jobs created'
      : `busiest minute ${formatCount(profile.busiest_minute_jobs, 'job')} at ${clockFrom(Date.parse(profile.busiest_minute_start), end)}`;

  const pointAt = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const index = Math.floor(((e.clientX - box.left) / box.width) * bars.length);
    const next = Math.min(bars.length - 1, Math.max(0, index));
    if (e.pointerType === 'touch') {
      setSelected(next);
      setHovered(null);
      setAnnouncement(barText(bars[next], spanMinutes, end));
    } else {
      setHovered(next);
    }
  };

  const keyAt = (e: React.KeyboardEvent<SVGSVGElement>) => {
    let next: number;
    switch (e.key) {
      case 'ArrowLeft': next = Math.max(0, (validSelected ?? busiestIndex) - 1); break;
      case 'ArrowRight': next = Math.min(bars.length - 1, (validSelected ?? busiestIndex) + 1); break;
      case 'Home': next = 0; break;
      case 'End': next = bars.length - 1; break;
      default: return;
    }
    e.preventDefault();
    setSelected(next);
    setHovered(null);
    setAnnouncement(barText(bars[next], spanMinutes, end));
  };

  return (
    <figure className="arrivals">
      <figcaption className="arrivals-title">{title}</figcaption>
      <div className="arrivals-plot">
        <div className="arrivals-scale" aria-hidden="true">
          <span>{top}</span>
          <span>0</span>
        </div>
        <svg
          className="arrivals-svg"
          viewBox={`0 0 ${width} ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          tabIndex={0}
          aria-label={`${title} from ${clockFrom(bars[0].start, end)} to ${clock(end)}: ${busiestText}, average ${average} per minute. The table below lists every bar.`}
          aria-describedby={`${chartId}-help ${chartId}-touch ${chartId}-current`}
          onPointerMove={(e) => { if (e.pointerType !== 'touch' || activeTouch.current === e.pointerId) pointAt(e); }}
          onPointerDown={(e) => { if (e.pointerType === 'touch' && activeTouch.current === null) { activeTouch.current = e.pointerId; e.currentTarget.setPointerCapture?.(e.pointerId); pointAt(e); } }}
          onPointerUp={(e) => { if (e.pointerType === 'touch' && activeTouch.current === e.pointerId) { activeTouch.current = null; e.currentTarget.releasePointerCapture?.(e.pointerId); } }}
          onPointerCancel={(e) => { if (e.pointerType === 'touch' && activeTouch.current === e.pointerId) { activeTouch.current = null; e.currentTarget.releasePointerCapture?.(e.pointerId); } }}
          onPointerLeave={() => setHovered(null)}
          onKeyDown={keyAt}
        >
          <line className="arrivals-baseline" x1={0} x2={width} y1={HEIGHT} y2={HEIGHT} vectorEffect="non-scaling-stroke" />
          {bars.map((bar, i) => {
            const h = (bar.peak / top) * HEIGHT;
            return h > 0 ? (
              <rect
                key={bar.start}
                className={i === shown ? 'arrivals-bar is-shown' : 'arrivals-bar'}
                x={i * (BAR_WIDTH + GAP) + GAP / 2}
                y={HEIGHT - h}
                width={BAR_WIDTH}
                height={h}
              />
            ) : null;
          })}
          {profile.jobs_per_minute > 0 && (
            <line
              className="arrivals-average"
              x1={0}
              x2={width}
              y1={averageY}
              y2={averageY}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      </div>
      <div className="arrivals-axis" aria-hidden="true">
        <span>{clockFrom(bars[0].start, end)}</span>
        <span>{clock(end)}</span>
      </div>
      <p id={`${chartId}-touch`} className="arrivals-touch-help">Tap or drag across the chart to inspect a time span.</p>
      <p id={`${chartId}-help`} className="sr-only">Use left and right arrow keys to inspect bars. Home and End jump to the first and last bar.</p>
      <p className="arrivals-readout">
        <span id={`${chartId}-current`}>{validHovered === null && validSelected === null ? `Busiest: ${barText(bars[shown], spanMinutes, end)}` : barText(bars[shown], spanMinutes, end)}</span>
        <span className="arrivals-key">
          <span className="arrivals-key-line" />
          {`average ${average} per minute`}
        </span>
      </p>
      <span className="sr-only" role="status">{announcement}</span>
      <details className="arrivals-details">
        <summary>{`Show the ${formatCount(bars.length, 'bar')} as a table`}</summary>
        <div className="table-wrapper arrivals-table" role="region" tabIndex={0} aria-label="Jobs created over time">
          <table className="data-table planner-table">
            <thead>
              <tr>
                <th scope="col">{spanMinutes === 1 ? 'Minute' : 'Span'}</th>
                <th scope="col">Jobs created</th>
                {spanMinutes > 1 && <th scope="col">Busiest minute</th>}
              </tr>
            </thead>
            <tbody>
              {bars.map((bar) => (
                <tr key={bar.start}>
                  <td className="num">{barRange(bar, end)}</td>
                  <td className="num">{bar.jobs}</td>
                  {spanMinutes > 1 && <td className="num">{bar.peak}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
};

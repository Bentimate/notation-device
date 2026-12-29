// Playback position <-> cursor and bar, from the engine's timeline and cursor table. Pure lookups
// (no DOM), so a different clock (the audio engine's reported position) can drive them later.
import type { CursorSpan, Timeline, TimelineEntry } from './types';

export interface CursorRect { page: number; x: number; y: number; w: number; h: number }

/** Last index in sorted `a` with key(a[i]) <= v, or -1. */
function lastLE<T>(a: readonly T[], v: number, key: (t: T) => number): number {
  let lo = 0, hi = a.length - 1, r = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(a[mid]!) <= v) { r = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return r;
}

/** Cursor rectangle (engraving units, page-local) at `ms`, like desktop's cursor at the played tick:
 *  parked on a segment during its pause, then linear to the next segment. */
export function cursorAtMs(spans: readonly CursorSpan[], ms: number): CursorRect | null {
  if (!spans.length) return null;
  const s = spans[Math.max(0, lastLE(spans, ms, (t) => t[2]))]!;
  const [, , , d, e, page, x0, x1, y, h, w] = s;
  const f = ms <= d || e <= d ? 0 : Math.min(1, (ms - d) / (e - d));
  return { page, x: x0 + (x1 - x0) * f, y, w, h };
}

/** The measure being played at `ms` (null before there is a timeline). */
export function entryAtMs(tl: Timeline, ms: number): TimelineEntry | null {
  const i = lastLE(tl.entries, ms, (t) => t.ms);
  return tl.entries[Math.max(0, i)] ?? null;
}

/** Time of an unrolled tick (start of the segment that begins there), for click-to-play. */
export function msAtUtick(spans: readonly CursorSpan[], tl: Timeline, utick: number): number {
  const i = lastLE(spans, utick, (t) => t[0]);
  if (i >= 0) return spans[i]![3];
  const j = lastLE(tl.entries, utick, (t) => t.utick);
  return tl.entries[Math.max(0, j)]?.ms ?? 0;
}

export function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

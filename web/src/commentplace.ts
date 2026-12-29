// What comments are attached to, and where that is in the score now. Runs in the engine worker.
//   'n <note or rest>'
//   'r <corner> <corner>'                                              a range; it is there as long as one of its corners is
//   'b <bar> <bar> <part> <staff in it> <part> <staff in it>'          whole bars, from one staff to another
import type { Comment, CommentChange } from './protocol';
import type { CommentEntry, NoteInfo, PartList, PlaceInfo, RangeInfo } from './types';

export interface PlaceEngine {
  noteInfo(id: string): string; rangeInfo(a: string, b: string): string; barRange(tick: number, staff: number): string;
  wholeBars(first: string, last: string): string; partList(): string; placeAt(tick: number, track: number): string;
}
interface Staves { id: string; name: string; from: number; staves: number }
interface Found { at: string; note: NoteInfo | null; tick: number; endBar: number; staff: number; staves: number; bars: [number, number]; box: { page: number; x: number; y: number; w: number; h: number } }

function stavesOf(e: PlaceEngine): Staves[] {
  let from = 0;
  return (JSON.parse(e.partList()) as PartList).parts.map((p) => { const s = { id: p.id, name: p.name, from, staves: p.staves }; from += p.staves; return s; });
}
const range = (json: string) => { const r = JSON.parse(json) as RangeInfo; return r.ok && r.boxes.length ? r : null; };
const partAt = (parts: Staves[], staff: number) => parts.find((p) => staff >= p.from && staff < p.from + p.staves);

function find(e: PlaceEngine, parts: Staves[], at: string): Found | null {
  const [kind, ...ids] = at.split(' ');
  if (kind === 'n') {
    const n = JSON.parse(e.noteInfo(ids[0]!)) as NoteInfo;
    return n.ok ? { at, note: n, tick: n.tick, endBar: n.tick, staff: n.staff, staves: 1, bars: [n.bar, n.bar], box: n } : null;
  }
  const found = (r: RangeInfo): Found => {
    const last = r.barIds[1] === r.barIds[0] ? r : range(e.wholeBars(r.barIds[1], r.barIds[1]));
    return { at, note: null, tick: r.tick, endBar: last?.tick ?? r.tick, staff: r.staff, staves: r.staves, bars: r.bars, box: r.boxes[0]! };
  };
  if (kind === 'r') {
    const r = range(e.rangeInfo(ids[0]!, ids[1]!)) ?? range(e.rangeInfo(ids[0]!, ids[0]!)) ?? range(e.rangeInfo(ids[1]!, ids[1]!));
    return r && found(r);
  }
  const [first, last, topPart, top, bottomPart, bottom] = ids as [string, string, string, string, string, string];
  const bars = range(e.wholeBars(first, last)) ?? range(e.wholeBars(first, first)) ?? range(e.wholeBars(last, last));
  const staff = (part: string, n: string) => { const p = parts.find((x) => x.id === part); return p ? p.from + Math.min(Number(n), p.staves - 1) : null; };
  const a = staff(topPart, top), b = staff(bottomPart, bottom), from = a ?? b, to = b ?? a;
  if (!bars || from === null || to === null) return null;
  const end = bars.barIds[1] === bars.barIds[0] ? bars : range(e.wholeBars(bars.barIds[1], bars.barIds[1]));
  const x = range(e.barRange(bars.tick, Math.min(from, to))), y = end && range(e.barRange(end.tick, Math.max(from, to)));
  const r = x && y && range(e.rangeInfo(x.a, y.b));
  return r ? found(r) : null;
}

function label(parts: Staves[], f: Found) {
  const a = partAt(parts, f.staff)?.name ?? '', b = partAt(parts, f.staff + f.staves - 1)?.name ?? '';
  return `${f.bars[0] === f.bars[1] ? `Bar ${f.bars[0]}` : `Bars ${f.bars[0]} to ${f.bars[1]}`}, ${a === b ? a : `${a} to ${b}`}`;
}

function barAnchor(e: PlaceEngine, parts: Staves[], f: { tick: number; endBar: number; staff: number; staves: number }): string | null {
  const x = range(e.barRange(f.tick, f.staff)), y = range(e.barRange(f.endBar, f.staff + f.staves - 1));
  const p = partAt(parts, f.staff), q = partAt(parts, f.staff + f.staves - 1);
  return x && y && p && q ? `b ${x.barIds[0]} ${y.barIds[0]} ${p.id} ${f.staff - p.from} ${q.id} ${f.staff + f.staves - 1 - q.from}` : null;
}

/** For a comment on the selection. `ids`: notes and rests it needs. */
export function commentAnchor(e: PlaceEngine, s: { a: string; b?: string } | null): { at: string; label: string; ids: string[] } | null {
  if (!s) return null;
  const parts = stavesOf(e);
  if (s.b === undefined) {
    const f = find(e, parts, `n ${s.a}`);
    return f && { at: f.at, label: label(parts, f), ids: [s.a] };
  }
  const f = find(e, parts, `r ${s.a} ${s.b}`);
  if (!f) return null;
  // whole bars stay when their notes change
  const x = range(e.barRange(f.tick, f.staff)), y = range(e.barRange(f.endBar, f.staff + f.staves - 1));
  const bars = x?.a === s.a && y?.b === s.b ? barAnchor(e, parts, f) : null;
  return { at: bars ?? f.at, label: label(parts, f), ids: bars ? [] : [s.a, s.b] };
}

/** Where it is now, or null: that music is gone. */
export function commentAt(e: PlaceEngine, at: string[], parts = stavesOf(e)): Found | null {
  for (const a of at) { const f = find(e, parts, a); if (f) return f; }
  return null;
}

/** Those whose music is there. The others stay on the server, as an undo may bring it back. */
export function commentPlaces(e: PlaceEngine, all: Comment[], me: string): CommentEntry[] {
  if (!all.length) return [];
  const parts = stavesOf(e), text = (c: Comment) => ({ id: c.id, text: c.text, name: c.name, time: c.time, ...(c.edited ? { edited: c.edited } : {}), mine: !!me && c.name === me });
  const found = all.flatMap((c) => { const f = c.at && commentAt(e, c.at, parts); return f ? [{ c, f }] : []; });
  return found.sort((a, b) => a.f.tick - b.f.tick || a.f.staff - b.f.staff || (a.c.time < b.c.time ? -1 : 1)).map(({ c, f }) => ({
    ...text(c), ...(c.resolved ? { resolved: c.resolved } : {}), replies: all.filter((r) => r.parent === c.id).map(text),
    place: { label: label(parts, f), page: f.box.page, x: f.box.x, y: f.box.y, w: f.box.w, h: f.box.h },
  }));
}

/** Call before an edit that makes notes or bars anew, and the result after it: where the comments on them belong now. */
export function followMusic(e: PlaceEngine, all: Comment[]): (voice?: number) => CommentChange[] {
  const parts = stavesOf(e), before = all.flatMap((c) => { const f = c.at && commentAt(e, c.at, parts); return f ? [{ c, f }] : []; });
  return (voice) => before.flatMap(({ c, f }) => {
    const now = stavesOf(e);
    if (commentAt(e, c.at!, now)) return [];
    let at: string | null = null;
    if (f.note) {
      const p = JSON.parse(e.placeAt(f.tick, f.staff * 4 + (voice ?? f.note.voice))) as PlaceInfo;
      if (p.ok && p.type !== 'empty' && p.tick === f.tick) at = `n ${p.id}`;
    }
    at ??= barAnchor(e, now, f);
    return at && !c.at!.includes(at) ? [{ do: 'move' as const, id: c.id, at }] : [];
  });
}

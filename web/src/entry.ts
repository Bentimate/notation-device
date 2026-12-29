// Writing notes from the keyboard: where the entry cursor is and what a key does there. Runs in the engine worker.
import type { Accidental, Command, Mark } from './protocol';
import type { LiveScore } from './live';
import type { Drum, EntryKey, PlaceInfo } from './types';

/** A place in one voice: `offset` (a fraction of a whole note) after the start of a note, chord or rest. */
interface Anchor { target: string; offset: string; voice?: number }     // `voice`: not the target's
type Result = { ok: boolean; error?: string; end?: boolean; edge?: boolean };

export interface EntryEngine {
  placeInfo(target: string, offset: string, move: number, voice: number): string;
  placeAt(tick: number, track: number): string;
  drumInfo(target: string): string;
  pitchFor(target: string, offset: string, step: number, above: boolean, voice: number, accidental: string): string;
}
interface Options {
  engine: EntryEngine;
  live: LiveScore;
  nextId(): string;
  onPlace(p: PlaceInfo | null, follow: boolean): void;   // null: behind the last bar
  onEntered(created: string | null): void;               // the new note or rest; the score changed
  onMoved(at: string | null): void;                      // by a key, onto this note or rest; null: nothing there
  onNotice(text: string, refused?: boolean): void;
  onLost(): void;                                        // the place is gone: entry ends
}

/** A key whose length is known: the page sends null until it has heard with which length writing began. */
export type ReadyKey = EntryKey & { duration?: string };

const marked = (m?: Mark[]) => (m?.length ? { marks: m.join(',') } : {});
const value = (f: string) => { const [n, d] = f.split('/').map(Number); return n! / d!; };

/** The written length of each of `count` notes in the time of `length`, by desktop's rule. Null: no such tuplet, or too short to write. */
export function tupletBase(length: string, count: number): string | null {
  const total = value(length);
  for (let d = 1; d <= 64; d *= 2) {
    if (Number.isInteger(total * d) && 1 / (2 * d) < total / count) return total * d === count ? null : `1/${d}`;
  }
  return null;
}

export class NoteEntry {
  private o: Options;
  private at: Anchor;
  private last: Anchor | null = null;      // the chord that Shift+letter adds to
  private ahead = false;                   // the cursor is behind what was just typed, which is still selected
  private tick = 0;
  private track = 0;
  place: PlaceInfo | null = null;          // where the cursor is now

  constructor(o: Options, target: string) {
    this.o = o;
    this.at = { target, offset: '0/1' };
    this.go(this.at);
  }

  private info(move = 0) { return JSON.parse(this.o.engine.placeInfo(this.at.target, this.at.offset, move, this.at.voice ?? -1)) as PlaceInfo & Result; }

  /** The place itself; with an empty voice there is only another voice's note to name it by. */
  private anchor(p: PlaceInfo): Anchor { return { target: p.id, offset: '0/1', ...(p.type === 'empty' ? { voice: p.track % 4 } : {}) }; }

  /** The user puts the cursor somewhere. */
  go(at: Anchor) {
    this.at = at;
    this.ahead = false;
    const p = this.info();
    if (p.ok && p.type !== 'empty' && p.track % 4 === at.voice && this.o.live.client.settled) this.at = { target: p.id, offset: '0/1' };
    this.last = p.ok && p.type === 'chord' ? { ...this.at } : null;
    this.refresh(true);
  }

  /** Behind a note or rest just entered. */
  behind(created: string, length: string, isNote: boolean) {
    this.at = { target: created, offset: length };
    this.last = isNote ? { target: created, offset: '0/1' } : null;
    this.ahead = true;
    this.refresh(true);
  }

  /** After every change of the score, ours or someone else's. */
  refresh(follow = false) {
    let p = this.info();
    if (p.end) {
      // as on desktop: behind the last note there is nothing, so the cursor stays on it and the next one replaces it
      p = this.info(-1);
      if (p.ok) { this.at = { ...this.at, offset: p.offset }; this.ahead = false; }
    }
    if (!p.ok && !p.end) {
      // the note we count from was deleted, or someone wrote a longer note over this place
      p = JSON.parse(this.o.engine.placeAt(this.tick, this.track)) as PlaceInfo & Result;
      if (!p.ok) return this.o.onLost();
      this.at = this.anchor(p);
      this.last = null;
    }
    if (p.ok) {
      this.tick = p.tick;
      this.track = p.track;
      // ids are final once nothing is pending: count from the place itself, not from a note far behind
      if (this.o.live.client.settled) this.at = this.anchor(p);
    }
    this.place = p.ok ? p : null;
    this.o.onPlace(this.place, follow);
  }

  key(k: ReadyKey) {
    if (k.kind === 'move') {
      // As on desktop: the first step to the right after typing brings the selection to the cursor, so that no note is skipped.
      const here = this.ahead && k.by > 0 ? this.info() : null;
      if (here?.ok && here.type !== 'empty') { this.go(this.at); this.o.onMoved(here.id); return; }
      const p = this.info(k.by);
      if (p.ok) { this.go({ ...this.at, offset: p.offset }); this.o.onMoved(p.type === 'empty' ? null : p.id); }
      return;
    }
    if (k.kind === 'voice') {
      const at = { ...this.at, voice: k.voice };
      const p = JSON.parse(this.o.engine.placeInfo(at.target, at.offset, 0, k.voice)) as PlaceInfo & Result;
      if (p.ok) { this.go(at); this.o.onMoved(p.type === 'empty' ? null : p.id); }
      else this.o.onNotice('Not possible here');
      return;
    }
    if (k.kind === 'note' || k.kind === 'drum') {
      const drums = this.drums;
      if (drums) return this.drum(k, drums);
      if (k.kind === 'drum') return;
    }
    if (k.kind === 'note' && k.chord) {
      if (!this.last) return this.o.onNotice('No note here');
      const p = this.pitch(this.last, k.step, true, k.accidental);
      if (p) this.apply({ type: 'addNote', ...this.last, ...p, ...marked(k.marks) });
      return;
    }
    if (k.kind === 'tie') return this.tie(k);
    if (k.kind === 'tuplet') {
      const p = this.info();
      if (!p.ok && !p.end) return this.refresh();
      if (p.end || value(p.room) < value(k.duration)) return this.atEnd();
      const r = this.apply({ type: 'addTuplet', ...this.at, count: k.count, duration: k.duration });
      if (r?.created) this.go({ target: r.created, offset: '0/1' });
      return;
    }
    if (k.kind === 'dynamic') {
      const at = this.ahead && this.last ? this.last : this.at;
      const id = value(at.offset) === 0 && at.voice === undefined ? at.target : this.o.live.client.settled ? this.place?.id : undefined;
      if (!id) return this.o.onNotice('Still saving, try again');
      const r = this.o.live.edit({ id: this.o.nextId(), type: 'setDynamic', target: id, text: k.text });
      if (r.ok) this.o.onEntered(id); else if (r.error !== 'no change') this.notPossible(r.error);
      return;
    }
    const here = this.info();
    if (!here.ok && !here.end) return this.refresh();
    if (here.end) return this.atEnd();          // a note that is too long for the rest of the score is cut, as on desktop
    const cmd = k.kind === 'rest' ? { type: 'addRest' as const, ...this.at, duration: k.duration } : null;
    const p = cmd ? null : this.pitch(this.at, (k as { step: number }).step, false, (k as { accidental: Accidental }).accidental);
    if (!cmd && !p) return;
    const r = this.apply(cmd ?? { type: 'addNote', ...this.at, ...p!, duration: k.duration, ...marked((k as { marks?: Mark[] }).marks) });
    if (!r?.created) return;
    this.behind(r.created, r.length ?? k.duration, !cmd);
  }

  /** Of the staff the cursor is on; null: not a drum staff. */
  get drums(): Drum[] | null {
    const r = JSON.parse(this.o.engine.drumInfo(this.at.target)) as Result & { drums: Drum[] };
    return r.ok ? r.drums : null;
  }

  /** As on desktop each drum has its letter, and its own voice, where the cursor then goes on. */
  private drum(k: ReadyKey & { kind: 'note' | 'drum' }, drums: Drum[]) {
    const which = k.kind === 'note' ? 'CDEFGAB'[k.step]! : k.drum;
    const drum = drums.find((d) => (typeof which === 'number' ? d.pitch === which : d.key.toUpperCase() === which.toUpperCase()));
    if (!drum) return this.o.onNotice(`No drum on ${which}`);
    const hit = { type: 'addNote' as const, drum: true as const, pitch: drum.pitch, ...marked(k.marks) };
    if (k.chord) {
      if (!this.last) return this.o.onNotice('No note here');
      this.apply({ ...hit, ...this.last });
      return;
    }
    const here = this.info();
    if (!here.ok && !here.end) return this.refresh();
    if (here.end) return this.atEnd();
    const r = this.apply({ ...hit, ...this.at, duration: k.duration! });
    if (r?.created) this.behind(r.created, r.length ?? k.duration!, true);
  }

  private tie(k: ReadyKey & { duration: string }) {
    if (!this.last) return this.o.onNotice('No note here');
    let target = this.last.target;
    if (value(this.last.offset) !== 0) {
      if (!this.o.live.client.settled) return this.o.onNotice('Still saving, try again');
      target = (JSON.parse(this.o.engine.placeInfo(target, this.last.offset, 0, this.last.voice ?? -1)) as PlaceInfo).id;
    }
    const next = this.ahead ? this.info() : JSON.parse(this.o.engine.placeInfo(target, '0/1', 1, -1)) as PlaceInfo & Result;
    if (!next.ok) return this.atEnd();
    const r = this.apply({ type: 'addTied', target, chord: true, duration: k.duration });
    if (r?.created) this.behind(r.created, r.length ?? k.duration, true);
  }

  private notPossible(why?: string) { console.info(`not possible: ${why}`); this.o.onNotice('Not possible', true); }

  private pitch(at: Anchor, step: number, above: boolean, accidental: Accidental) {
    const p = JSON.parse(this.o.engine.pitchFor(at.target, at.offset, step, above, at.voice ?? -1, accidental)) as Result & { pitch: number; tpc: number };
    if (p.ok) return { pitch: p.pitch, tpc: p.tpc, ...(accidental !== 'none' ? { accidental } : {}) };
    this.notPossible(p.error);
    return null;
  }

  private apply(c: Omit<Command, 'id'>) {
    const r = this.o.live.edit({ id: this.o.nextId(), ...c });
    if (r.ok) this.o.onEntered(r.created ?? null);
    else this.notPossible(r.error);
    return r.ok ? r : null;
  }

  /** Nothing to write on. Writing adds no bars, as on desktop: there is a button for that. */
  private atEnd() { this.o.onNotice('End of score', true); }
}

// The sync client: PLAN.md "Sync protocol". No network and no DOM here: the worker and the replay tests share it.
import type { Command } from './protocol';

export interface ApplyResult { ok: boolean; skipped?: boolean; dirty?: boolean; waits?: boolean; error?: string; created?: string; last?: string; length?: string }
export interface SyncEngine {
  load(snapshot: Uint8Array): unknown;
  save(): Uint8Array;
  apply(cmd: Command): ApplyResult;
  undo(): void;
  hash(): string;
  music(): string;           // equal if the music is, whatever its ids
}
/** An edit of the log, or a pending one, and what became of it. Never changed, only replaced. */
interface Item { readonly cmd: Command; readonly undone: boolean; readonly ok: boolean }
type List = readonly Item[];
/** The score after these edits, and the bar commands that it is known to refuse. */
interface Base { bytes: Uint8Array; items: List; refused: Map<string, ApplyResult> }
interface Pending { cmd: Command; waits: boolean; after: List }

/** An undo or redo of an edit from before the snapshot this client started with: start again from an older one. */
export class TooOld extends Error {}

const isBar = (c: Command) => c.type === 'insertBar' || c.type === 'deleteBar' || c.type === 'setTime' || c.type === 'setInstruments' || !!c.grow;
/** Depends on what the engine keeps beside the file: the score is saved and opened again before and after it. */
const reopens = (c: Command) => c.type === 'setTime';
/** A bar command is undone by opening a saved score, so there should be one from at most so many edits before it. */
const NEAR_BASE = 5;
const KEEP_BASES = 30;

// The score is always: snapshot + the edits that count, in the server's order. An `undo` takes the edit it names out of
// that order, as if it had never been made, and `redo` puts it back in its place, so ids stay the same. If an edit made
// since can't be applied any more without it (somebody wrote into a rest that it had made), the undo is refused: nobody
// loses work through someone else's undo. It is refused too if it would change nothing, because somebody has replaced what the
// edit made: otherwise their own undo would later find nothing to go back to. All of this depends only on the log, so every client decides the same.
//
// `set()` brings the engine from one list to another: undo back to where they part, then apply the rest. It loads a saved
// score instead when the engine's undo can't be trusted: after a command it had to roll back ("dirty"), and for bar
// commands, which don't undo exactly.
//
// The score is saved and opened again before and after every new time signature (see `reopens`). The engine keeps things that aren't in the file, and
// it depends on them: a time signature was refused for those who had the score open and accepted for those who had
// just opened it, though the file was the same. The other bar commands don't: engine/test/reopen-check.mjs compares a score that was edited all
// along with the one opened from its file. For a long score it takes 2 to 4 seconds.
export class Client {
  pending: Pending[] = [];
  /** An edit of ours that waited for its number, and what became of it. */
  onNumbered: ((cmd: Command, r: ApplyResult) => void) | null = null;
  confirmed: number;                                       // edits of the server's log applied
  rebases = 0;
  rebaseMs: number[] = [];
  rebuilds = 0;
  rebuildMs: number[] = [];
  private log: List = [];                                  // confirmed edits, without the undos and redos themselves
  private bases: Base[];
  private from: Base;                                      // what the engine loaded last,
  private stack: Item[] = [];                              // and the edits applied to it since
  private broken = false;
  private fresh = false;                                   // just opened from a file we saved, and nothing done since
  private e: SyncEngine;
  private snapshotEvery: number;
  private startsAt: number;

  /** `snapshot`: the .mscz everyone starts from, at edit number `at`. */
  constructor(engine: SyncEngine, snapshot: Uint8Array, at = 0, { snapshotEvery = 25 } = {}) {
    this.e = engine;
    this.startsAt = this.confirmed = at;
    this.snapshotEvery = snapshotEvery;
    this.from = { bytes: snapshot, items: [], refused: new Map() };
    this.bases = [this.from];
    engine.load(snapshot);
  }

  /** Nothing unconfirmed: the engine holds exactly the server's score at edit `confirmed`. */
  get settled() { return this.pending.length === 0; }
  private get now(): List { return this.pending.at(-1)?.after ?? this.log; }

  edit(cmd: Command): ApplyResult {
    // Bar commands don't undo exactly, so they wait for their number instead of being applied early.
    const p: Pending = { cmd, waits: isBar(cmd), after: this.now };
    if (!p.waits) {
      try {
        const r = this.step(this.now, cmd);
        p.after = r.list;
        this.pending.push(p);
        return r.result;
      } catch (e) {
        if (e instanceof TooOld) return { ok: false, error: 'too long ago' };
        throw e;
      }
    }
    this.pending.push(p);
    return { ok: true, waits: true };
  }

  /** Forgets the edit just made, which couldn't be applied and has not been sent. */
  withdraw(id: string) { if (this.pending.at(-1)?.cmd.id === id) this.pending.pop(); }

  /** The next edits of the server's log, in order. True if the score changed. */
  receive(...cmds: Command[]): boolean {
    let i = 0;
    // our own, already applied in this order: only mark them confirmed
    while (i < cmds.length && this.pending[0] && !this.pending[0].waits && this.pending[0].cmd.id === cmds[i]!.id) {
      this.log = this.pending.shift()!.after;
      this.confirmed++;
      i++;
    }
    if (i === cmds.length) return false;

    const t = performance.now();
    for (; i < cmds.length; i++) {
      const cmd = cmds[i]!;
      const { list, result } = this.step(this.log, cmd);
      if (this.pending[0]?.cmd.id === cmd.id && this.pending.shift()!.waits) this.onNumbered?.(cmd, result);
      this.log = list;
      this.confirmed++;
    }
    if (this.log.length - this.bases.at(-1)!.items.length >= this.snapshotEvery) this.newBase();
    let list = this.log;
    for (const p of this.pending) p.after = list = p.waits ? list : this.step(list, p.cmd).list;
    this.set(list);
    if (this.pending.length) {
      this.rebases++;
      this.rebaseMs.push(performance.now() - t);
    }
    return true;
  }

  /** Saves the confirmed score, to start from later. */
  newBase(): Uint8Array {
    this.set(this.log);
    return this.keep(this.log).bytes;
  }

  /** The list after one more edit, with the engine brought there. */
  private step(list: List, cmd: Command): { list: List; result: ApplyResult } {
    if (cmd.type === 'undo' || cmd.type === 'redo') return this.toggle(list, cmd.target, cmd.type === 'undo', !!cmd.visible);
    this.set(list);
    const { item, result } = this.try(list, cmd);
    return { list: [...list, item], result };
  }

  private toggle(list: List, id: string, undone: boolean, visible: boolean): { list: List; result: ApplyResult } {
    const at = list.findIndex((x) => x.cmd.id === id), old = list[at];
    if (!old && this.startsAt > 0) throw new TooOld(id);
    if (!old || !old.ok || old.undone === undone) { this.set(list); return { list, result: { ok: false, skipped: true, error: 'no change' } }; }
    const next: Item[] = list.slice(0, at);
    // with nothing after it there is no need to look
    let before: string | null = null;
    if (visible && list.slice(at + 1).some((x) => x.ok && !x.undone)) before = this.music(list);
    this.set(next);
    let result: ApplyResult = { ok: true };
    if (undone) next.push({ ...old, undone });
    else {
      const r = this.try(next, old.cmd);
      if (!r.item.ok) return this.refuse(list);
      result = r.result;
      next.push(r.item);
    }
    for (const x of list.slice(at + 1)) {
      if (x.undone) { next.push(x); continue; }
      const r = this.try(next, x.cmd);
      if (x.ok && !r.item.ok && r.result.error !== 'no change') return this.refuse(list);
      if (!x.ok && r.item.ok) before = null;       // somebody made the same edit: from now on it is theirs, and theirs to undo
      next.push(r.item.ok === x.ok ? x : r.item);
    }
    if (before !== null && this.music(next) === before) return this.refuse(list, 'someone changed it since');
    return { list: next, result };
  }
  private lastMusic: { list: List; hash: string } | null = null;     // for several undos in a row
  private music(list: List): string {
    if (this.lastMusic?.list === list) return this.lastMusic.hash;
    this.set(list);
    this.lastMusic = { list, hash: this.e.music() };
    return this.lastMusic.hash;
  }
  private refuse(list: List, error = 'a later edit builds on it') {
    this.set(list);
    return { list, result: { ok: false, skipped: true, error } };
  }

  /** Applies an edit whose result isn't known yet. The engine holds `list`, and afterwards also this one if it is ok. */
  private try(list: List, cmd: Command): { item: Item; result: ApplyResult } {
    this.before(cmd, list);
    // somebody clicking again and again for what can't be done: the same on the same score is refused again
    const same = JSON.stringify({ ...cmd, id: '' }), known = reopens(cmd) ? this.from.refused.get(same) : undefined;
    if (known) return { item: { cmd, undone: false, ok: false }, result: known };
    const result = this.apply(cmd), item: Item = { cmd, undone: false, ok: result.ok };
    if (result.ok) {
      this.stack.push(item);
      if (reopens(cmd)) this.reopen([...list, item]);
    } else {
      if (reopens(cmd)) this.from.refused.set(same, { ...result, dirty: false });
      if (result.dirty) { this.broken = true; this.set(list); }
    }
    return { item, result };
  }

  private set(list: List) {
    const covers = (b: Base) => b.items.length <= list.length && b.items.every((x, i) => x.cmd === list[i]!.cmd && x.ok === list[i]!.ok && x.undone === list[i]!.undone);
    if (!this.broken && covers(this.from)) {
      let same = 0, i = this.from.items.length;
      for (; i < list.length; i++) {
        if (!list[i]!.ok || list[i]!.undone) continue;
        if (this.stack[same]?.cmd.id !== list[i]!.cmd.id) break;
        same++;
      }
      if (!this.stack.slice(same).some((x) => isBar(x.cmd))) {
        while (this.stack.length > same) { this.e.undo(); this.stack.pop(); this.fresh = false; }
        return this.put(list, i);
      }
    }
    const t = performance.now();
    // the first one is before every edit
    this.open(this.bases.filter(covers).reduce((a, b) => b.items.length >= a.items.length ? b : a));
    this.put(list, this.from.items.length);
    this.rebuilds++;
    this.rebuildMs.push(performance.now() - t);
  }
  /** Applies the rest of a list, from `i` on. */
  private put(list: List, i: number) {
    for (; i < list.length; i++) {
      const x = list[i]!;
      if (!x.ok || x.undone) continue;
      this.before(x.cmd, list.slice(0, i));
      const r = this.apply(x.cmd);
      if (!r.ok) throw new Error(`${x.cmd.id} is refused now but wasn't before: ${r.error}`);
      this.stack.push(x);
      if (reopens(x.cmd)) this.reopen(list.slice(0, i + 1));
    }
  }
  /** What a bar command needs first. The engine holds `items`. */
  private before(cmd: Command, items: List) {
    if (reopens(cmd)) this.reopen([...items]);
    else if (isBar(cmd) && !this.bases.some((b) => items.length - b.items.length <= NEAR_BASE && b.items.length <= items.length
      && b.items.every((x, i) => x.cmd === items[i]!.cmd && x.ok === items[i]!.ok && x.undone === items[i]!.undone))) this.keep([...items]);
  }
  private apply(cmd: Command) {
    const r = this.e.apply(cmd);
    if (r.ok || r.dirty) this.fresh = false;
    return r;
  }
  private open(base: Base) {
    this.e.load(base.bytes);
    this.from = base;
    this.stack = [];
    this.broken = false;
    this.fresh = base !== this.bases[0];                             // that one was saved by somebody else
  }
  /** Saves and opens the score, which holds `items`. */
  private reopen(items: List) {
    if (this.fresh) return;
    this.open(this.keep(items));
  }
  private keep(items: List): Base {
    const base: Base = { bytes: this.e.save(), items, refused: new Map() };
    this.bases.push(base);
    if (this.bases.length > KEEP_BASES) this.bases.splice(1, 1);      // the first one stays: any edit since can be undone
    return base;
  }
}

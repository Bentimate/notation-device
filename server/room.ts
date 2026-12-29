// One shared score: puts everyone's edits in one order, keeps the log, the snapshots, the comments and who is there. It has no engine and never
// looks inside a score. See PLAN.md "Sync protocol". The server (server.ts) gives it
// a database, a place for snapshots and connections. Nothing is kept in memory only.
import { changeComment, COMMAND_TYPES, MAX_ALSO, MAX_COMMENT, MAX_COMMENTS, READS, VERSION, type Command, type Comment, type CommentChange, type FromServer, type Person, type Role, type Spot, type ToServer } from '../web/src/protocol.ts';

export const MAX_SCORE = 30 * 1024 * 1024;
const KEEP = 10;                       // so many of the newest snapshots stay, besides one a day

export const TABLES = `
  CREATE TABLE IF NOT EXISTS scores(id TEXT PRIMARY KEY, version TEXT NOT NULL, created TEXT NOT NULL, title TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS edits(score TEXT NOT NULL, no INTEGER NOT NULL, id TEXT NOT NULL, cmd TEXT NOT NULL, at TEXT, who TEXT,
    PRIMARY KEY(score, no), UNIQUE(score, id));
  CREATE TABLE IF NOT EXISTS comments(score TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, data TEXT NOT NULL, who TEXT, PRIMARY KEY(score, id));
  CREATE TABLE IF NOT EXISTS hashes(score TEXT NOT NULL, at INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(score, at));`;

export type Sql = (query: string, ...values: (string | number | null)[]) => Record<string, unknown>[];
export interface Snapshots {
  list(): { at: number; time: number }[];          // after which edit, and when it was stored (ms); in any order
  read(at: number): Uint8Array;
  write(at: number, bytes: Uint8Array): void;
  drop?(at: number): void;                         // without it all of them stay
}
export interface Member extends Person { tab?: string }
export interface Conn {
  account: { id: string; name: string; role: Role };        // checked before the connection was made
  member: Member | null;                           // null until it has said hello, and once it was dropped
  send(text: string): void;
  drop(): void;
  dead?(): boolean;                                // hasn't been heard for too long
}
export interface Host { sql: Sql; snapshots: Snapshots; conns(): Iterable<Conn>; onHash?(from: Conn, at: number, hash: string): void }
export interface Answer { status: number; headers: Record<string, string>; body: Uint8Array | string }

const json = (status: number, body: object): Answer => ({ status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const NO_SCORE = json(404, { error: 'no such score' });

/** The snapshots that can go: not the first one, the newest ten, or the last of each day. */
export function spare(all: { at: number; time: number }[]): number[] {
  const sorted = [...all].sort((a, b) => b.at - a.at), days = new Set<number>();
  return sorted.filter((s, i) => {
    const day = Math.floor(s.time / 86_400_000), last = !days.has(day);
    days.add(day);
    return !(s.at === 0 || i < KEEP || last);
  }).map((s) => s.at);
}

const isId = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 100;
const isText = (t: unknown, max: number): t is string => typeof t === 'string' && t.trim().length > 0 && t.length <= max;
const isCommand = (c: unknown): c is Command => {
  const o = c as Command;
  return !!o && typeof o === 'object' && typeof o.id === 'string' && o.id.length > 0 && o.id.length <= 64
    && (COMMAND_TYPES as readonly string[]).includes(o.type) && typeof o.target === 'string';
};
function spotOf(at: unknown): Spot | null {
  const s = at as Record<string, unknown> | null;
  const upTo = (x: unknown, max: number): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= max;
  if (!s || typeof s !== 'object') return null;
  if (s.kind === 'select' && isId(s.a)) return { kind: 'select', a: s.a, ...(isId(s.b) ? { b: s.b } : {}), ...(Array.isArray(s.also) ? { also: s.also.filter(isId).slice(0, MAX_ALSO) } : {}) };
  if (s.kind === 'write' && isId(s.id) && upTo(s.voice, 3)) return { kind: 'write', id: s.id, voice: s.voice };
  if (s.kind === 'lyric' && isId(s.id) && upTo(s.verse, 31)) return { kind: 'lyric', id: s.id, verse: s.verse };
  return null;
}
/** Checked and cut to what may be stored, or null. */
function changeOf(x: unknown, name: string): CommentChange | null {
  const c = x as Record<string, unknown> | null;
  if (!c || typeof c !== 'object' || !isText(c.id, 64)) return null;
  const id = c.id, text = isText(c.text, MAX_COMMENT) ? c.text.trim() : '';
  if (c.do === 'add' && text && isText(c.parent, 64)) return { do: 'add', id, parent: c.parent, text, name };
  if (c.do === 'add' && text && Array.isArray(c.at) && c.at.length === 1 && isText(c.at[0], 400)) return { do: 'add', id, at: [c.at[0]], text, name };
  if (c.do === 'edit' && text) return { do: 'edit', id, text, name };
  if (c.do === 'resolve') return { do: 'resolve', id, on: !!c.on };
  if (c.do === 'delete') return { do: 'delete', id };
  if (c.do === 'move' && isText(c.at, 400)) return { do: 'move', id, at: c.at };
  return null;
}
const person = ({ colour, name, at }: Person): Person => ({ colour, name, at });

export class Room {
  private readonly id: string;
  private readonly host: Host;
  constructor(id: string, host: Host) { this.id = id; this.host = host; }

  // ---- what is stored ----
  score() { return this.host.sql('SELECT version, title FROM scores WHERE id = ?', this.id)[0] as { version: string; title: string } | undefined; }
  lastNo() { return Number(this.host.sql('SELECT coalesce(max(no), 0) AS n FROM edits WHERE score = ?', this.id)[0]!.n); }
  editsSince(no: number) { return this.host.sql('SELECT cmd FROM edits WHERE score = ? AND no > ? ORDER BY no', this.id, no).map((r) => JSON.parse(r.cmd as string) as Command); }
  /** When each edit arrived and from whom: a person's id (before 29 Dec 2026, a browser's). */
  made() { return this.host.sql('SELECT no, at, who FROM edits WHERE score = ? ORDER BY no', this.id) as { no: number; at: string | null; who: string | null }[]; }
  newestSnapshot() { return Math.max(...this.host.snapshots.list().map((s) => s.at)); }
  private edit(id: string) { return this.host.sql('SELECT no, cmd FROM edits WHERE score = ? AND id = ?', this.id, id)[0] as { no: number; cmd: string } | undefined; }
  private comments() { return this.host.sql('SELECT data FROM comments WHERE score = ? ORDER BY rowid', this.id).map((r) => JSON.parse(r.data as string) as Comment); }
  private comment(id: string) { const r = this.host.sql('SELECT data FROM comments WHERE score = ? AND id = ?', this.id, id)[0]; return r && JSON.parse(r.data as string) as Comment; }

  /** The newest snapshot to start from: an edit that is undone or redone later must come after it. */
  private startSnapshot() {
    const all = this.host.snapshots.list().map((s) => s.at).sort((a, b) => b - a);
    for (;;) {
      const at = all[0]!;
      const targets = this.editsSince(at).filter((c) => c.type === 'undo' || c.type === 'redo').map((c) => Number(this.edit(c.target)?.no ?? 0)).filter((n) => n > 0 && n <= at);
      if (!targets.length) return at;
      while (all[0]! >= Math.min(...targets)) all.shift();      // 0 is before every edit
    }
  }

  // ---- requests ----
  /** A new score. The tables must be there. */
  create(title: string, bytes: Uint8Array): Answer {
    if (!isScore(bytes)) return json(400, { error: 'not an .mscz file' });
    this.host.snapshots.write(0, bytes);
    this.host.sql('INSERT INTO scores(id, version, created, title) VALUES (?, ?, ?, ?)', this.id, VERSION, new Date().toISOString(), title.slice(0, 200));
    return json(201, { id: this.id });
  }
  async snapshot(method: string, url: URL, body: () => Promise<Uint8Array>, role: Role): Promise<Answer> {
    const score = this.score();
    if (!score) return NO_SCORE;
    if (method === 'GET') {
      const at = this.startSnapshot();
      return { status: 200, body: this.host.snapshots.read(at),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Edit-Number': String(at), 'X-Title': encodeURIComponent(score.title), 'Cache-Control': 'no-store' } };
    }
    if (method !== 'PUT') return json(405, { error: 'method' });
    if (role === 'view') return json(403, { error: 'View only' });
    const at = Number(url.searchParams.get('at')), bytes = await body();
    if (!isScore(bytes)) return json(400, { error: 'not an .mscz file' });
    if (!Number.isInteger(at) || at < 1 || at > this.lastNo()) return json(400, { error: 'bad edit number' });
    if (at > this.newestSnapshot()) {
      const s = this.host.snapshots;
      s.write(at, bytes);
      this.tellAll({ type: 'snapshot', at });
      if (s.drop) for (const old of spare(s.list())) s.drop(old);
    }
    return json(200, { at });
  }

  // ---- connections ----
  private members() { return [...this.host.conns()].filter((c) => c.member); }
  private tell(to: Conn, m: FromServer) { to.send(JSON.stringify(m)); }
  private tellAll(m: FromServer) { for (const c of this.members()) this.tell(c, m); }
  private tellPeople() {
    const conns = this.members(), all = conns.map((c) => person(c.member!));
    for (const c of conns) this.tell(c, { type: 'people', count: all.length, you: c.member!.colour, all });
  }
  private drop(c: Conn) { c.member = null; c.drop(); }

  /** A connection has gone. */
  left(c: Conn) {
    if (!c.member) return;
    c.member = null;
    this.tellPeople();
  }

  /** Everything of it, for good; the snapshots are the server's. */
  remove() { for (const t of ['edits', 'comments', 'hashes']) this.host.sql(`DELETE FROM ${t} WHERE score = ?`, this.id); this.host.sql('DELETE FROM scores WHERE id = ?', this.id); }

  /** The owner changed what a person may do. null: not shared any more, or `deleted`; undefined: only cut, so that they have to log in. */
  access(person: string, role: Role | null | undefined, deleted = false) {
    let gone = false;
    for (const c of [...this.host.conns()]) {
      if (c.account.id !== person) continue;
      if (role) { c.account = { ...c.account, role }; if (c.member) this.tell(c, { type: 'access', role }); continue; }
      if (role === null) this.tell(c, { type: 'access', role, ...(deleted ? { deleted } : {}) });
      gone ||= !!c.member;
      this.drop(c);
    }
    if (gone) this.tellPeople();
  }

  message(from: Conn, text: string) {
    try { this.on(from, JSON.parse(text) as ToServer); }
    catch (e) { console.error(e); this.tell(from, { type: 'refused', message: 'Error, reload the page' }); }
    const dead = this.members().filter((c) => c !== from && c.dead?.());
    for (const c of dead) this.drop(c);
    if (dead.length) this.tellPeople();
  }

  private on(from: Conn, m: ToServer) {
    const refuse = (message: string) => this.tell(from, { type: 'refused', message });
    if (m.type === 'hello') {
      const score = this.score();
      if (m.version !== VERSION) return refuse('Reload the page');
      if (!score || !READS.includes(score.version)) return refuse('This score can\'t be opened');
      if (!Number.isInteger(m.have) || m.have < 0 || m.have > this.lastNo()) return refuse('Reload the page');
      // Everything here runs in one go, so no edit can slip between the log and joining the room.
      this.tell(from, { type: 'access', role: from.account.role });
      this.tell(from, { type: 'edits', from: m.have + 1, cmds: this.editsSince(m.have), caughtUp: true, snapshotAt: this.newestSnapshot() });
      this.tell(from, { type: 'comments', all: this.comments() });
      const tab = typeof m.tab === 'string' ? m.tab.slice(0, 64) : undefined;
      for (const c of this.members()) if (c !== from && tab && c.member!.tab === tab) this.drop(c);
      const others = this.members().filter((c) => c !== from), taken = new Set(others.map((c) => c.member!.colour));
      if (!others.length) this.forgetHashes();
      let colour = Number.isInteger(m.colour) && m.colour! >= 0 && m.colour! < 1000 ? m.colour! : 0;
      if (taken.has(colour)) for (colour = 0; taken.has(colour);) colour++;
      from.member = { colour, name: from.account.name, at: null, ...(tab ? { tab } : {}) };
      this.tellPeople();
    } else if (!from.member) {
      refuse('Error, reload the page');
    } else if (m.type === 'here') {
      from.member = { ...from.member, at: spotOf(m.at) };
      for (const c of this.members()) if (c !== from) this.tell(c, { type: 'here', person: person(from.member) });
    } else if (m.type === 'edit') {
      if (from.account.role === 'view') return this.tell(from, { type: 'access', role: 'view' });
      if (!isCommand(m.cmd)) return refuse('Error, reload the page');
      if (m.cmd.type === 'undo' || m.cmd.type === 'redo') {
        const target = this.edit(m.cmd.target);
        if (!target || ['undo', 'redo'].includes((JSON.parse(target.cmd) as Command).type)) return refuse('Can\'t undo: the edit doesn\'t exist');
      }
      if (this.edit(m.cmd.id)) return;                  // sent again, and already in the log
      const no = this.lastNo() + 1;
      this.host.sql('INSERT INTO edits(score, no, id, cmd, at, who) VALUES (?, ?, ?, ?, ?, ?)', this.id, no, m.cmd.id, JSON.stringify(m.cmd), new Date().toISOString(), from.account.id);
      this.tellAll({ type: 'edits', from: no, cmds: [m.cmd] });
    } else if (m.type === 'comment') {
      const c = changeOf(m.change, from.account.name);
      if (c) this.onComment(from, c);
      this.tell(from, { type: 'commented', n: m.n });
    } else if (m.type === 'hash') {
      this.onHash(from, m.at, m.hash);
    }
  }

  private onComment(from: Conn, c: CommentChange) {
    if (c.do === 'add') {
      const parent = c.parent ? this.comment(c.parent) : undefined;
      if (c.parent && (!parent || parent.parent)) return;        // deleted meanwhile
      if (Number(this.host.sql('SELECT count(*) AS n FROM comments WHERE score = ?', this.id)[0]!.n) >= MAX_COMMENTS) return;
    }
    if (c.do === 'edit') {
      const r = this.host.sql('SELECT who, data FROM comments WHERE score = ? AND id = ?', this.id, c.id)[0];
      if (r?.who !== from.account.id) return;
      c.name = (JSON.parse(r.data as string) as Comment).name;
    }
    const now = changeComment(this.comment(c.id), c, new Date().toISOString());
    if (now === null) {
      this.host.sql('DELETE FROM comments WHERE score = ? AND (id = ? OR parent = ?)', this.id, c.id, c.id);
      this.tellAll({ type: 'commentGone', id: c.id });
    } else if (now) {
      this.host.sql('INSERT INTO comments(score, id, parent, data, who) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data', this.id, now.id, now.parent ?? null, JSON.stringify(now), from.account.id);
      this.tellAll({ type: 'comment', comment: now });
    }
  }

  private forgetHashes() { this.host.sql('DELETE FROM hashes WHERE score = ?', this.id); }
  private onHash(from: Conn, at: number, hash: string) {
    if (!Number.isInteger(at) || typeof hash !== 'string' || hash.length > 100) return;
    this.host.onHash?.(from, at, hash);
    const known = this.host.sql('SELECT hash FROM hashes WHERE score = ? AND at = ?', this.id, at)[0]?.hash;
    if (from.account.role === 'view') {                     // can't make the others load again
      if (known !== undefined && known !== hash) this.tell(from, { type: 'drift', at });
    } else if (known === undefined) {
      this.host.sql('INSERT INTO hashes(score, at, hash) VALUES (?, ?, ?)', this.id, at, hash);
      this.host.sql('DELETE FROM hashes WHERE score = ? AND at < ?', this.id, at - 200);
    } else if (known !== hash) {
      // Nobody can tell which copy is the odd one out, so all of them start again from the snapshot and the log.
      console.error(`DRIFT in score ${this.id} at edit ${at}: ${String(known)} / ${hash}`);
      this.forgetHashes();
      this.tellAll({ type: 'drift', at });
    }
  }
}

const isScore = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b;        // PK: a zip
/** The whole body, unless it is too big for a score. */
export async function readAll(body: AsyncIterable<Uint8Array>, max = MAX_SCORE): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0, at = 0;
  for await (const c of body) {
    if ((size += c.length) > max) throw new Error('too large');
    parts.push(c);
  }
  const all = new Uint8Array(size);
  for (const c of parts) { all.set(c, at); at += c.length; }
  return all;
}

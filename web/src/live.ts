// A shared score: the sync client plus the connection to the server. Runs in the engine worker.
import { changeComment, VERSION, type Command, type Comment, type CommentChange, type FromServer, type Person, type Role, type Spot, type ToServer } from './protocol';
import { Client, TooOld, type ApplyResult, type SyncEngine } from './sync';

export type LiveState = 'connecting' | 'online' | 'offline' | 'failed';
export interface LiveStatus { state: LiveState; people: number; pending: number; confirmed: number; colour?: number; role?: Role; message?: string }

interface Options {
  id: string;
  tab: string;                         // this page
  name: string;                        // our account's
  where(): Spot | null;                // what the others should see of us
  onComments(): void;                  // they changed
  onOthers(): void;                    // somebody came, left or moved
  engine: SyncEngine;
  delayMs?: number;                    // test and demo: adds this much to every message, both ways
  onStatus(s: LiveStatus): void;
  onChange(): void;                    // the score changed through someone else's edits
  onLoaded(again: boolean): void;      // the score was loaded; `again`: the same one, after two copies differed
  onLaidOut(): void;                   // laid out afresh, so pages may look slightly different
  onError(message: string): void;
  /** An edit of ours that waited for its number couldn't be made. */
  onRefused(why?: string): void;
  /** One that was made. */
  onMade(cmd: Command, r: ApplyResult): void;
}

const PING_MS = 20_000;                 // "still there?", so that a dead connection is noticed at both ends
const HERE_MS = 250;                   // our place is sent this often at most
const IDLE_MS = 1500;                  // quiet for this long: compare hashes, maybe store a snapshot
const SNAPSHOT_EVERY = 25;             // edits between snapshots on the server,
const SNAPSHOT_MS = 1500;              // or sooner, once edits since the last one took this long: whoever opens the score makes them all again
const enc = encodeURIComponent;
const NO: Record<number, string> = { 401: 'Log in again', 403: 'Not shared with you', 404: 'Score not found', 410: 'Deleted' };

export class LiveScore {
  client!: Client;
  title = '';
  private done: Command[] = [];        // our own edits, for undo; bars added by writing or pasting stay
  private undone: Command[] = [];
  private ws: WebSocket | null = null;
  private inbox: FromServer[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private unanswered = 0;
  private retries = 0;
  private caughtUp = false;
  private wantOffline = false;
  private stopped = false;
  private joining = false;
  private people = 0;
  others = new Map<number, Person>();  // by colour
  colour: number | undefined;          // ours
  role: Role | undefined;              // what we may do here; the server says so and checks it
  private stored = new Map<string, Comment>();         // the comments as the server has them
  private unsent: { n: number; change: CommentChange; time: string }[] = [];    // ours that it doesn't have yet, also while offline
  private commentNo = 0;
  private hereTimer: ReturnType<typeof setTimeout> | null = null;
  private hereSent = '';
  private hereAt = 0;
  private snapshotAt = 0;
  private spentMs = 0;                   // on edits since then
  private hashedAt = -1;
  private resyncs = 0;                 // times we had to start again at the same edit
  private resyncAt = -1;
  private mustResync = false;
  private state: LiveState = 'connecting';
  private message: string | undefined;
  private readonly o: Options;
  constructor(o: Options) { this.o = o; }

  private url(tail: string) { return new URL(`/api/scores/${enc(this.o.id)}/${tail}`, self.location.origin); }

  async join() {
    this.joining = true;
    const again = !!this.client;
    this.setState('connecting');
    const r = await fetch(this.url('snapshot'));
    const no = NO[r.status];
    if (no) return this.fail(no);
    if (!r.ok) return this.fail('Can\'t open the score', `the server answered ${r.status}`);
    const at = Number(r.headers.get('X-Edit-Number'));
    this.title = decodeURIComponent(r.headers.get('X-Title') ?? '');
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (this.stopped) return;
    const pending = this.client?.pending.map((p) => p.cmd) ?? [];       // sent again once connected; the server knows those it has
    this.client = new Client(this.o.engine, bytes, at, { snapshotEvery: 100 });
    this.client.onNumbered = (cmd, r) => { if (r.ok) this.o.onMade(cmd, r); else if (r.error !== 'no change') this.o.onRefused(r.error); };
    for (const cmd of pending) this.client.edit(cmd);
    this.hashedAt = -1;
    this.joining = false;
    this.o.onLoaded(again);
    this.connect();
  }

  /** `byItself`: not asked for, so not for the user to undo. Applies an edit here at once and sends it. An edit that can't apply is dropped, not sent. */
  edit(cmd: Command, byItself = false): ApplyResult {
    if (this.joining || this.stopped) return { ok: false, error: 'the score is not ready' };
    if (this.role === 'view') return { ok: false, error: 'view only' };
    cmd = { ...cmd, ids: 4 };
    const t = performance.now(), r = this.client.edit(cmd);
    this.spentMs += performance.now() - t;
    if (r.ok && !byItself && cmd.type !== 'undo' && cmd.type !== 'redo') { this.done.push(cmd); this.undone = []; }
    if (r.ok) { if (this.caughtUp) this.send({ type: 'edit', cmd }); } else this.client.withdraw(cmd.id);
    this.idleLater();
    this.report();
    return r;
  }

  /** Takes back our last edit that still counts, or puts back the one taken back last. */
  undo(redo: boolean, nextId: () => string): ApplyResult & { cmd?: Command } {
    const [from, to] = redo ? [this.undone, this.done] : [this.done, this.undone];
    const next = from.at(-1);
    if (next && this.client.pending.some((p) => p.waits && p.cmd.id === next.id)) return { ok: false, error: 'not numbered yet' };
    for (let cmd = from.pop(); cmd; cmd = from.pop()) {
      const r = this.edit({ id: nextId(), type: redo ? 'redo' : 'undo', target: cmd.id, visible: true });
      if (r.ok) to.push(cmd);
      this.report();
      if (r.ok || r.error !== 'no change') return { ...r, cmd };
    }
    return { ok: false, error: 'no change' };
  }
  get history() { return { undo: this.done.length, redo: this.undone.length }; }

  get online() { return this.caughtUp; }

  get name() { return this.o.name; }

  /** We may be somewhere else now. */
  moved() {
    if (!this.caughtUp || this.hereTimer) return;
    this.hereTimer = setTimeout(() => {
      this.hereTimer = null;
      if (!this.caughtUp) return;
      const m: ToServer = { type: 'here', at: this.o.where() }, text = JSON.stringify(m);
      if (text === this.hereSent) return;
      this.hereSent = text;
      this.hereAt = performance.now();
      this.send(m);
    }, Math.max(0, this.hereAt + HERE_MS - performance.now()));
  }

  setOffline(on: boolean) {
    this.wantOffline = on;
    if (on) { this.disconnect(); this.setState('offline'); } else { this.retries = 0; this.connect(); }
  }

  close() {
    this.stopped = true;
    for (const t of [this.flushTimer, this.idleTimer, this.retryTimer, this.hereTimer]) if (t) clearTimeout(t);
    this.disconnect();
  }

  /** With our own changes that are still on their way. Replies come behind what they answer. */
  get comments(): Comment[] {
    const all = new Map(this.stored);
    for (const { change, time } of this.unsent) {
      const now = changeComment(all.get(change.id), change, time);
      if (now) all.set(now.id, now);
      else if (now === null) for (const c of [...all.values()]) if (c.id === change.id || c.parent === change.id) all.delete(c.id);
    }
    return [...all.values()];
  }
  comment(change: CommentChange) {
    const c = { n: ++this.commentNo, change, time: new Date().toISOString() };
    this.unsent.push(c);
    if (this.caughtUp) this.send({ type: 'comment', n: c.n, change });
    this.o.onComments();
    this.report();
  }

  private connect() {
    if (this.stopped || this.wantOffline || this.ws || this.joining) return;
    this.setState('connecting');
    const url = this.url('live');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.ws = new WebSocket(url);
    let opened = false;
    ws.onopen = () => { opened = true; if (ws === this.ws) this.send({ type: 'hello', version: VERSION, have: this.client.confirmed, tab: this.o.tab, ...(this.colour !== undefined ? { colour: this.colour } : {}) }); };
    ws.onmessage = (ev) => {
      this.unanswered = 0;
      if (ev.data === 'pong') return;
      const m = JSON.parse(ev.data as string) as FromServer;
      this.later(() => {
        if (ws !== this.ws) return;
        this.inbox.push(m);
        this.flushTimer ??= setTimeout(() => { this.flushTimer = null; this.flush(); }, 0);   // all that has arrived in one go
      });
    };
    const lost = ws.onclose = () => {
      if (ws !== this.ws) return;
      this.disconnect();
      if (this.stopped || this.wantOffline || this.state === 'failed') return;
      this.setState('connecting', 'Connection lost');
      // a browser doesn't say why it wasn't let in, so ask
      if (!opened) void fetch(this.url('access')).then((r) => { const no = NO[r.status]; if (no && !this.stopped) this.fail(no); }, () => {});
      this.retryTimer = setTimeout(() => { this.retryTimer = null; this.connect(); }, Math.min(10000, 500 * 2 ** this.retries++));
    };
    this.unanswered = 0;
    this.pingTimer = setInterval(() => {
      if (this.unanswered++ >= 2) lost();                // closing it properly could take minutes
      else if (ws.readyState === WebSocket.OPEN) ws.send('ping');
    }, PING_MS);
  }

  private disconnect() {
    const ws = this.ws;
    this.ws = null;
    this.caughtUp = false;
    this.inbox = [];
    this.hereSent = '';
    if (this.others.size) { this.others.clear(); this.o.onOthers(); }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    ws?.close();
  }

  private later(f: () => void) { if (this.o.delayMs) setTimeout(f, this.o.delayMs); else f(); }
  private send(m: ToServer) {
    const ws = this.ws, text = JSON.stringify(m);
    this.later(() => { if (ws && ws === this.ws && ws.readyState === WebSocket.OPEN) ws.send(text); });
  }

  private flush() {
    try {
      const cmds: Command[] = [];
      let resend = false, moved = false, comments = false;
      for (const m of this.inbox.splice(0)) {
        if (m.type === 'edits') {
          const have = this.client.confirmed + cmds.length;
          if (m.from > have + 1) throw new Error(`edit ${have + 1} is missing`);
          cmds.push(...m.cmds.slice(have + 1 - m.from));
          if (m.caughtUp) { resend = true; this.snapshotAt = m.snapshotAt ?? 0; }
        } else if (m.type === 'access') {
          if (!m.role) return this.fail(NO[m.deleted ? 410 : 403]!);
          this.role = m.role;
        } else if (m.type === 'people') {
          this.people = m.count;
          this.colour = m.you;
          this.others = new Map(m.all.filter((p) => p.colour !== m.you).map((p) => [p.colour, p]));
          moved = true;
        } else if (m.type === 'here') { this.others.set(m.person.colour, m.person); moved = true; }
        else if (m.type === 'snapshot') { this.snapshotAt = m.at; this.spentMs = 0; }
        else if (m.type === 'comments') { this.stored = new Map(m.all.map((c) => [c.id, c])); comments = true; }
        else if (m.type === 'comment') { this.stored.set(m.comment.id, m.comment); comments = true; }
        else if (m.type === 'commentGone') { for (const c of [...this.stored.values()]) if (c.id === m.id || c.parent === m.id) this.stored.delete(c.id); comments = true; }
        else if (m.type === 'commented') { this.unsent = this.unsent.filter((c) => c.n !== m.n); comments = true; }
        else if (m.type === 'refused') return this.fail(m.message);
        else if (m.type === 'drift') {
          this.o.onError('Reloading the score');
          this.mustResync = true;
        }
      }
      if (this.role === 'view' && this.client.pending.length) return this.fail('View only now, reload the page');       // the server doesn't take them
      const t = performance.now(), changed = cmds.length > 0 && this.client.receive(...cmds);
      this.spentMs += performance.now() - t;
      if (resend) {
        this.caughtUp = true;
        this.retries = 0;
        // Whatever the server doesn't have yet. It ignores edits that it does.
        for (const p of this.client.pending) this.send({ type: 'edit', cmd: p.cmd });
        for (const c of this.unsent) this.send({ type: 'comment', n: c.n, change: c.change });
        this.setState('online');
        this.moved();
      }
      if (changed) this.o.onChange();      // shows the others' places too
      else if (moved) this.o.onOthers();
      if (comments) this.o.onComments();
      if (this.mustResync && this.client.settled) return this.resync();     // nothing of ours gets lost
      if (cmds.length || resend) this.idleLater();
      this.report();
    } catch (e) {
      if (e instanceof TooOld) return this.resync();       // the server now gives an older snapshot
      this.fail('Error, reload the page', e);
    }
  }

  private resync() {
    this.disconnect();
    this.mustResync = false;
    this.resyncs = this.resyncAt === this.client.confirmed ? this.resyncs + 1 : 1;
    this.resyncAt = this.client.confirmed;
    if (this.resyncs > 2) return this.fail('Error, reload the page', 'this copy keeps differing from the others');
    void this.join().catch((e) => this.fail('Error, reload the page', e));
  }

  private idleLater() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.idle(); }, IDLE_MS);
  }

  private idle() {
    if (!this.caughtUp || this.joining || !this.client.settled) return;
    const at = this.client.confirmed;
    if (this.hashedAt !== at) {
      this.hashedAt = at;
      this.send({ type: 'hash', at, hash: this.o.engine.hash() });
      this.o.onLaidOut();
      return this.idleLater();         // time to hear about a difference before storing anything
    }
    if (this.role === 'view' || at <= this.snapshotAt || (at - this.snapshotAt < SNAPSHOT_EVERY && this.spentMs < SNAPSHOT_MS)) return;
    this.snapshotAt = at;
    this.spentMs = 0;
    const url = this.url('snapshot');
    url.searchParams.set('at', String(at));
    void fetch(url, { method: 'PUT', body: this.client.newBase() as Uint8Array<ArrayBuffer> })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch((e) => console.warn('snapshot not stored:', e));
  }

  /** `detail` is for the console only. */
  private fail(message: string, detail?: unknown) {
    if (detail !== undefined) console.error(message, detail);
    this.joining = false;
    this.setState('failed', message);
    this.close();
  }
  private setState(s: LiveState, message?: string) { this.state = s; this.message = message; this.report(); }
  private report() {
    this.o.onStatus({ state: this.state, people: this.people, pending: (this.client?.pending.length ?? 0) + this.unsent.length, confirmed: this.client?.confirmed ?? 0, colour: this.colour, role: this.role, message: this.message });
  }
}

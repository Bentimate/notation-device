// Who may get in, and who may do what with which score. See PLAN.md, M6 step 2. It has a
// database of its own. Passwords are never stored, only what scrypt makes of them, mixed with a key that is
// kept elsewhere. Logins and one-time links are stored as hashes too.
//   GET  /api/me                     -> {id, name, admin}, or 401
//   POST /api/login                  {name, password}; sets the cookie
//   POST /api/logout
//   POST /api/link                   {token} -> {name}: whose one-time link it is
//   POST /api/password               {token, password}: chooses it, and logs in
//   GET  /api/names                  everybody, to share with
//   GET  /api/people                 the same for the administrator, with who has a password
//   POST /api/people                 {name} -> {id, token}
//   POST /api/people/<id>/link       -> {token}, for a forgotten password
//   POST /api/people/<id>/remove
//   GET  /api/scores                 those one may open
//                                    and one's own in the bin, with `days` left
//   POST /api/scores/<id>/delete     into the bin: nobody can open it; the owner has 30 days to take it back
//   POST /api/scores/<id>/restore
//   GET  /api/scores/<id>/access     -> {role, people?}
//   POST /api/scores/<id>/access     {person, role: 'edit' | 'view' | null}
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { MAX_NAME, type Role } from '../web/src/protocol.ts';
import type { Answer, Sql } from './room.ts';

export const ACCOUNT_TABLES = `
  CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, admin INTEGER NOT NULL DEFAULT 0, password TEXT, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS logins(token TEXT PRIMARY KEY, person TEXT NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS devices(token TEXT PRIMARY KEY, person TEXT NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS links(token TEXT PRIMARY KEY, person TEXT NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS tries(key TEXT PRIMARY KEY, count INTEGER NOT NULL, since INTEGER NOT NULL, wait INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS files(score TEXT PRIMARY KEY, title TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS access(score TEXT NOT NULL, person TEXT NOT NULL, role TEXT NOT NULL, opened INTEGER, PRIMARY KEY(score, person));
  CREATE TABLE IF NOT EXISTS bin(score TEXT PRIMARY KEY, since INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS codes(hash TEXT PRIMARY KEY);`;

export interface Account { id: string; name: string; admin: boolean }
/** What the servers take from a request. `address`: where it comes from; `secure`: over https. */
export interface Ask { method: string; path: string; cookies: string; address: string; secure: boolean; body(): Promise<string> }
/** `cookies` to set. `changes`: open connections that have to hear of it; `role` null: not shared any more; undefined: only cut, to log in again.
 * `expired`: too long in the bin, so what is stored of them has to go, and then purged(). */
export interface Told extends Answer { cookies?: string[]; changes?: { score: string; person: string; role?: Role | null; deleted?: boolean }[]; expired?: string[] }

const MINUTE = 60_000, DAY = 86_400_000;
const LOGIN = 30 * DAY, DEVICE = 365 * DAY, LINK = 7 * DAY, BIN = 30 * DAY;
export const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200, MAX_PEOPLE = 200;
// 16 MB for each: what OWASP gives as equal to its first choice, which needs 128 MB
const COST = { N: 2 ** 14, r: 8, p: 5, maxmem: 64 * 1024 * 1024 };
const QUEUE = 5, QUEUE_KNOWN = 20;        // one password at a time; so many may be under way, more if the browser is known

const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();
/** The name as it may be used, or null. */
export function nameOf(x: unknown): string | null {
  const n = typeof x === 'string' ? x.normalize('NFKC').trim() : '';
  return n.length <= MAX_NAME && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u.test(n) ? n : null;
}
const json = (status: number, body: object, more: Partial<Told> = {}): Told =>
  ({ status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body), ...more });
const no = (status: number, error: string) => json(status, { error });
export const LOGGED_OUT = no(401, 'Log in first'), NOT_YOURS = no(403, 'Not shared with you'), ELSEWHERE = no(403, 'Not from here'), DELETED = no(410, 'Deleted');
const WRONG = 'Wrong name or password';

/** Another site can't use somebody's login: browsers say where a request comes from. */
export const fromHere = (origin: string | null | undefined, host: string | null | undefined) => {
  if (!origin) return true;                 // not a browser, or only reading
  try { return new URL(origin).host === host; } catch { return false; }
};
export const token = (cookies: string, name: string) => new RegExp(`(?:^|;\\s*)${name}=([\\w-]{20,100})(?:;|$)`).exec(cookies)?.[1];

export class Accounts {
  private readonly sql: Sql;
  private readonly key: string;
  private readonly now: () => number;
  private last: Promise<unknown> = Promise.resolve();
  private under = 0;
  /** `key`: mixed into every password, and not in the database. `now`: for the tests. */
  constructor(sql: Sql, key: string, now: () => number = Date.now) {
    if (key.length < 32) throw new Error('the password key is missing');
    this.sql = sql; this.key = key; this.now = now;
  }

  // ---- passwords ----
  private async scramble(password: string, salt: string) {
    const made = await new Promise<Buffer>((ok, fail) => scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64url'), 32, COST, (e, k) => (e ? fail(e) : ok(k))));
    return createHmac('sha256', this.key).update(made).digest();
  }
  /** One at a time; null: too many are waiting. */
  private queued<T>(known: boolean, f: () => Promise<T>): Promise<T> | null {
    if (this.under >= (known ? QUEUE_KNOWN : QUEUE)) return null;
    this.under++;
    const run = this.last.then(f).finally(() => { this.under--; });
    this.last = run.catch(() => {});
    return run;
  }
  private async store(password: string) { const salt = randomBytes(16).toString('base64url'); return `1$${salt}$${(await this.scramble(password, salt)).toString('base64url')}`; }
  private async matches(password: string, stored: string | null) {
    const [kind, salt, want] = (stored ?? '').split('$'), real = kind === '1' && !!salt && !!want;
    const got = await this.scramble(password, real ? salt : 'AAAAAAAAAAAAAAAAAAAAAA');       // as slow for a name that doesn't exist
    return real && timingSafeEqual(got, Buffer.from(want, 'base64url'));
  }

  // ---- too many wrong ones ----
  /** Counts a try before anything slow happens. How long to wait instead, in ms, or 0. */
  private tooMany(keys: { key: string; free: number; first: number }[]): number {
    const now = this.now(), rows = keys.map((k) => this.sql('SELECT count, since, wait FROM tries WHERE key = ?', hash(k.key))[0] as { count: number; since: number; wait: number } | undefined);
    const wait = Math.max(0, ...rows.map((r) => (r ? r.wait - now : 0)));
    if (wait > 0) return wait;
    for (const [i, k] of keys.entries()) {
      const r = rows[i], old = !r || now - r.since > DAY || (r.count < k.free && now - r.since > 15 * MINUTE);
      const count = old ? 1 : r.count + 1, over = count - k.free;
      this.sql('INSERT INTO tries(key, count, since, wait) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET count = excluded.count, since = excluded.since, wait = excluded.wait',
        hash(k.key), count, now, over < 0 ? 0 : now + Math.min(15 * MINUTE, k.first * 2 ** Math.min(over, 10)));
    }
    return 0;
  }
  /** It was no wrong try after all: this one doesn't count. */
  private forget(key: string) { this.sql('UPDATE tries SET count = max(0, count - 1), wait = 0 WHERE key = ?', hash(key)); }

  // ---- logins ----
  private person(id: string) { const r = this.sql('SELECT id, name, admin FROM people WHERE id = ?', id)[0]; return r && ({ id: r.id, name: r.name, admin: !!r.admin } as Account); }
  /** Who sent these cookies. */
  who(cookies: string): Account | null {
    const t = token(cookies, 'login');
    if (!t) return null;
    const r = this.sql('SELECT person, until FROM logins WHERE token = ?', hash(t))[0] as { person: string; until: number } | undefined;
    return r && r.until > this.now() ? this.person(r.person) ?? null : null;
  }
  private cookie(name: string, value: string, ms: number, secure: boolean) {
    return `${name}=${value}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${secure ? '; Secure' : ''}`;
  }
  private logIn(id: string, ask: Ask): Told {
    const now = this.now(), login = secret(), device = secret(), old = token(ask.cookies, 'login'), was = token(ask.cookies, 'device');
    for (const t of ['logins', 'devices', 'links']) this.sql(`DELETE FROM ${t} WHERE until < ?`, now);
    if (old) this.sql('DELETE FROM logins WHERE token = ?', hash(old));
    if (was) this.sql('DELETE FROM devices WHERE token = ? AND person = ?', hash(was), id);
    this.sql('INSERT INTO logins(token, person, until) VALUES (?, ?, ?)', hash(login), id, now + LOGIN);
    this.sql('INSERT INTO devices(token, person, until) VALUES (?, ?, ?)', hash(device), id, now + DEVICE);
    return json(200, this.person(id)!, { cookies: [this.cookie('login', login, LOGIN, ask.secure), this.cookie('device', device, DEVICE, ask.secure)] });
  }
  private linkFor(id: string) {
    const t = secret();
    this.sql('DELETE FROM links WHERE person = ?', id);           // only the newest works
    this.sql('INSERT INTO links(token, person, until) VALUES (?, ?, ?)', hash(t), id, this.now() + LINK);
    return t;
  }
  private linked(t: unknown) {
    const r = typeof t === 'string' && t.length < 100 && this.sql('SELECT person, until FROM links WHERE token = ?', hash(t))[0];
    return r && Number(r.until) > this.now() ? this.person(r.person as string) : undefined;
  }

  private async login(ask: Ask, name: unknown, password: unknown): Promise<Told> {
    if (typeof name !== 'string' || typeof password !== 'string' || name.length > 100 || password.length > MAX_PASSWORD) return no(401, WRONG);
    const now = this.now(), key = nameKey(name.trim()), p = this.sql('SELECT id, password FROM people WHERE key = ?', key)[0] as { id: string; password: string | null } | undefined;
    const device = token(ask.cookies, 'device'), known = !!p && !!device && this.sql('SELECT 1 FROM devices WHERE token = ? AND person = ? AND until > ?', hash(device), p.id, now).length > 0;
    // a browser that has logged in as this person before has tries of its own, so that nobody else can keep its owner out
    const byName = known ? `device ${device}` : `name ${key}`, byAddress = `address ${ask.address}`;
    this.sql('DELETE FROM tries WHERE since < ?', now - DAY);
    const wait = this.tooMany([{ key: byName, free: 5, first: MINUTE }, ...(known ? [] : [{ key: byAddress, free: 10, first: 15 * MINUTE }])]);
    if (wait) { const min = Math.ceil(wait / MINUTE); return no(429, `Too many tries, wait ${min} minute${min === 1 ? '' : 's'}`); }
    const run = this.queued(known, () => this.matches(password, p?.password ?? null));
    if (!run) { this.forget(byName); if (!known) this.forget(byAddress); return no(503, 'Busy, try again soon'); }
    if (!(await run)) return no(401, WRONG);
    // removed, or a new password, while we were busy?
    if (this.sql('SELECT password FROM people WHERE id = ?', p!.id)[0]?.password !== p!.password) return no(401, WRONG);
    this.sql('DELETE FROM tries WHERE key = ?', hash(byName));
    if (!known) this.forget(byAddress);                 // only this try: with a login of their own nobody gets more for others
    return this.logIn(p!.id, ask);
  }

  private async choose(ask: Ask, t: unknown, password: unknown): Promise<Told> {
    const p = this.linked(t);
    if (!p) return no(404, 'This link doesn\'t work any more');
    if (typeof password !== 'string' || [...password].length < MIN_PASSWORD) return no(400, `At least ${MIN_PASSWORD} characters`);
    if (password.length > MAX_PASSWORD) return no(400, 'Too long');
    const run = this.queued(true, () => this.store(password));
    if (!run) return no(503, 'Busy, try again soon');
    const stored = await run;
    if (!this.linked(t)) return no(404, 'This link doesn\'t work any more');          // used meanwhile
    this.sql('UPDATE people SET password = ? WHERE id = ?', stored, p.id);
    this.forgetLogins(p.id);
    this.sql('DELETE FROM tries WHERE key = ?', hash(`name ${nameKey(p.name)}`));
    return { ...this.logIn(p.id, ask), changes: this.scoresOf(p.id).map((score) => ({ score, person: p.id })) };
  }
  private forgetLogins(id: string) { for (const t of ['logins', 'devices', 'links']) this.sql(`DELETE FROM ${t} WHERE person = ?`, id); }

  // ---- people ----
  private add(name: string, admin: boolean) {
    const id = randomBytes(9).toString('base64url');
    this.sql('INSERT INTO people(id, name, key, admin, created) VALUES (?, ?, ?, ?, ?)', id, name, nameKey(name), admin ? 1 : 0, new Date(this.now()).toISOString());
    return id;
  }
  /** From the terminal: the first account, which is the administrator's, or a new password for it. A one-time link. */
  setup(x: unknown): { token: string; id: string; name: string } | { error: string } {
    const name = nameOf(x);
    if (!name) return { error: `A name has up to ${MAX_NAME} letters or digits` };
    const admin = this.sql('SELECT id, name, key FROM people WHERE admin = 1')[0] as { id: string; name: string; key: string } | undefined;
    if (admin && admin.key !== nameKey(name)) return { error: `The administrator is ${admin.name}` };
    const id = admin?.id ?? this.add(name, true);
    return { token: this.linkFor(id), id, name: admin?.name ?? name };
  }
  /** The same over the network, with a code that only who may publish the app can set. Each works once. */
  setupBy(code: unknown, want: string | undefined, name: unknown): Told {
    if (typeof code !== 'string' || !want || want.length < 32 || !timingSafeEqual(Buffer.from(hash(code)), Buffer.from(hash(want)))) return no(403, 'Wrong code');
    if (this.sql('SELECT 1 FROM codes WHERE hash = ?', hash(code)).length) return no(403, 'This code was used');
    const r = this.setup(name);
    if ('error' in r) return no(400, r.error);
    this.sql('INSERT INTO codes(hash) VALUES (?)', hash(code));
    return json(200, r);
  }
  admin() { return this.sql('SELECT id FROM people WHERE admin = 1')[0]?.id as string | undefined; }

  // ---- scores ----
  private scoresOf(person: string) { return this.sql('SELECT score FROM access WHERE person = ?', person).map((r) => r.score as string); }
  has(score: string) { return this.sql('SELECT 1 FROM files WHERE score = ?', score).length > 0; }
  addScore(score: string, title: string, owner: string, created = new Date(this.now()).toISOString()) {
    this.sql('INSERT INTO files(score, title, created) VALUES (?, ?, ?)', score, title.slice(0, 200), created);
    this.sql('INSERT INTO access(score, person, role, opened) VALUES (?, ?, ?, ?)', score, owner, 'owner', Date.parse(created));
  }
  role(score: string, person: string) { return this.sql('SELECT role FROM access WHERE score = ? AND person = ?', score, person)[0]?.role as Role | undefined; }
  private binned(score: string) { return this.sql('SELECT since FROM bin WHERE score = ?', score)[0]?.since as number | undefined; }
  /** The server has thrown away what it had of a score that was in the bin for too long. */
  purged(score: string) {
    if ((this.binned(score) ?? Infinity) > this.now() - BIN) return;
    for (const t of ['access', 'files', 'bin']) this.sql(`DELETE FROM ${t} WHERE score = ?`, score);
  }
  private remove(me: Account, score: string, back: boolean): Told {
    const role = this.role(score, me.id), since = this.binned(score);
    if (!role) return NOT_YOURS;
    if (role !== 'owner') return no(403, 'Only the owner can delete');
    if (back) {
      if (since !== undefined && since <= this.now() - BIN) return DELETED;
      this.sql('DELETE FROM bin WHERE score = ?', score);
      return json(200, {});
    }
    this.sql('INSERT INTO bin(score, since) VALUES (?, ?) ON CONFLICT DO NOTHING', score, this.now());
    return json(200, {}, { changes: this.sql('SELECT person FROM access WHERE score = ?', score).map((r) => ({ score, person: r.person as string, role: null, deleted: true })) });
  }
  /** For the server: who this is and what they may do with that score. `opening`: they are, so it goes to the top of their list. */
  may(cookies: string, score: string, opening = false): { person: Account; role: Role } | Told {
    const person = this.who(cookies), role = person && this.role(score, person.id);
    if (!person) return LOGGED_OUT;
    if (!role) return NOT_YOURS;                  // also if it doesn't exist
    if (this.binned(score) !== undefined) return DELETED;
    if (opening) this.sql('UPDATE access SET opened = ? WHERE score = ? AND person = ?', this.now(), score, person.id);
    return { person, role };
  }

  // ---- requests ----
  async request(ask: Ask): Promise<Told> {
    const path = ask.path.replace(/^\/api\//, ''), post = ask.method === 'POST';
    if (!post && ask.method !== 'GET') return no(405, 'method');
    let b: Record<string, unknown> = {};
    if (post) {
      const text = await ask.body();
      try { const x = text ? JSON.parse(text) as unknown : {}; if (x && typeof x === 'object') b = x as Record<string, unknown>; } catch { return no(400, 'not JSON'); }
    }
    if (post && path === 'login') return this.login(ask, b.name, b.password);
    if (post && path === 'link') { const p = this.linked(b.token); return p ? json(200, { name: p.name }) : no(404, 'This link doesn\'t work any more'); }
    if (post && path === 'password') return this.choose(ask, b.token, b.password);
    if (post && path === 'logout') {
      const t = token(ask.cookies, 'login');
      if (t) this.sql('DELETE FROM logins WHERE token = ?', hash(t));
      return json(200, {}, { cookies: [this.cookie('login', '', 0, ask.secure)] });
    }
    const me = this.who(ask.cookies);
    if (!me) return LOGGED_OUT;
    if (!post && path === 'me') {
      // used every now and then, it goes on for another month
      const t = token(ask.cookies, 'login')!, until = this.now() + LOGIN;
      const renewed = this.sql('UPDATE logins SET until = ? WHERE token = ? AND until < ? RETURNING person', until, hash(t), until - DAY).length > 0;
      return json(200, me, renewed ? { cookies: [this.cookie('login', t, LOGIN, ask.secure)] } : {});
    }
    if (!post && path === 'names') return json(200, this.sql('SELECT id, name FROM people ORDER BY key'));
    if (!post && path === 'scores') {
      const old = this.now() - BIN;
      const all = this.sql(`SELECT f.score AS id, f.title, a.role, a.opened, p.name AS owner, b.since FROM access a JOIN files f ON f.score = a.score
        LEFT JOIN access o ON o.score = a.score AND o.role = 'owner' LEFT JOIN people p ON p.id = o.person LEFT JOIN bin b ON b.score = a.score
        WHERE a.person = ? AND (b.since IS NULL OR (a.role = 'owner' AND b.since > ?)) ORDER BY a.opened IS NULL DESC, a.opened DESC`, me.id, old);
      return json(200, all.map(({ since, ...s }) => (since === null ? s : { ...s, days: Math.ceil(((since as number) - old) / DAY) })),
        { expired: this.sql('SELECT score FROM bin WHERE since <= ? LIMIT 5', old).map((r) => r.score as string) });
    }
    const score = /^scores\/([\w-]{1,40})\/access$/.exec(path)?.[1];
    if (score) return this.sharing(me, score, post ? b : null);
    const [, thrown, how] = /^scores\/([\w-]{1,40})\/(delete|restore)$/.exec(path) ?? [];
    if (post && thrown) return this.remove(me, thrown, how === 'restore');
    if (path === 'people' || path.startsWith('people/')) return me.admin ? this.people(me, path, post, b) : no(403, 'Only for the administrator');
    return no(404, 'no such address');
  }

  private sharing(me: Account, score: string, change: Record<string, unknown> | null): Told {
    const role = this.role(score, me.id);
    if (!role) return NOT_YOURS;
    if (this.binned(score) !== undefined) return DELETED;
    if (!change) return json(200, { role, ...(role === 'owner' ? { people: this.sql('SELECT p.id, p.name, a.role FROM access a JOIN people p ON p.id = a.person WHERE a.score = ? ORDER BY a.role != ?, p.key', score, 'owner') } : {}) });
    if (role !== 'owner') return no(403, 'Only the owner can share');
    const who = typeof change.person === 'string' ? this.person(change.person) : undefined, to = change.role;
    if (!who || who.id === me.id || (to !== 'edit' && to !== 'view' && to !== null)) return no(400, 'not possible');
    if (to) this.sql('INSERT INTO access(score, person, role) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role', score, who.id, to);
    else this.sql('DELETE FROM access WHERE score = ? AND person = ?', score, who.id);
    return json(200, {}, { changes: [{ score, person: who.id, role: to }] });
  }

  private people(me: Account, path: string, post: boolean, b: Record<string, unknown>): Told {
    if (!post) return path === 'people' ? json(200, this.sql('SELECT id, name, admin, password IS NOT NULL AS ready FROM people ORDER BY key').map((p) => ({ ...p, admin: !!p.admin, ready: !!p.ready }))) : no(404, 'no such address');
    if (path === 'people') {
      const name = nameOf(b.name);
      if (!name) return no(400, `Up to ${MAX_NAME} letters or digits`);
      if (this.sql('SELECT 1 FROM people WHERE key = ?', nameKey(name)).length) return no(409, 'This name is taken');
      if (Number(this.sql('SELECT count(*) AS n FROM people')[0]!.n) >= MAX_PEOPLE) return no(400, 'Too many people');
      const id = this.add(name, false);
      return json(201, { id, token: this.linkFor(id) });
    }
    const [, id = '', what] = path.split('/'), p = this.person(id);
    if (!p) return no(404, 'no such person');
    if (what === 'link') return json(200, { token: this.linkFor(id) });
    if (what !== 'remove') return no(404, 'no such address');
    if (p.admin) return no(400, 'The administrator stays');
    const all = this.scoresOf(id);
    // their own scores go to the administrator, so that no music is lost
    for (const s of all) if (this.role(s, id) === 'owner') this.sql("INSERT INTO access(score, person, role) VALUES (?, ?, 'owner') ON CONFLICT DO UPDATE SET role = 'owner'", s, me.id);
    const now = all.filter((s) => this.role(s, me.id) === 'owner' && this.role(s, id) === 'owner');
    this.sql('DELETE FROM access WHERE person = ?', id);
    this.forgetLogins(id);
    this.sql('DELETE FROM people WHERE id = ?', id);
    return json(200, {}, { changes: [...all.map((score) => ({ score, person: id, role: null })), ...now.map((score) => ({ score, person: me.id, role: 'owner' as const }))] });
  }
}

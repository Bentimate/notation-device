// The live server on the PC, for development and the tests: room.ts with SQLite, files for the snapshots, and `ws`.
// Who may do what is in accounts.ts, with a database and a key of its own.
//   POST /api/scores?title=t             body = .mscz with ids -> {id}
//   GET  /api/scores/<id>/snapshot       newest snapshot; headers X-Edit-Number (where the log continues), X-Title
//   PUT  /api/scores/<id>/snapshot?at=n  a client's snapshot of the score after edit n
//   WS   /api/scores/<id>/live           web/src/protocol.ts
//   the rest of /api                     accounts.ts
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { Accounts, ACCOUNT_TABLES, ELSEWHERE, fromHere, LOGGED_OUT, type Told } from './accounts.ts';
import { readAll, Room, TABLES, type Answer, type Conn, type Member, type Snapshots, type Sql } from './room.ts';

const PING_MS = 20_000;                // a connection that doesn't answer until the next one is dead

class Person implements Conn {
  member: Member | null = null;
  readonly ws: WebSocket;
  account: Conn['account'];
  constructor(ws: WebSocket, account: Conn['account']) { this.ws = ws; this.account = account; }
  send(text: string) { if (this.ws.readyState === this.ws.OPEN) this.ws.send(text); }
  drop() { this.ws.terminate(); }
}

const sqlOf = (db: DatabaseSync): Sql => {
  const prepared = new Map<string, StatementSync>();
  return (query, ...values) => {
    let s = prepared.get(query);
    if (!s) prepared.set(query, s = db.prepare(query));
    return s.all(...values) as Record<string, unknown>[];
  };
};
/** The accounts of this folder; also used by admin.ts. */
export function openAccounts(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'password-key');
  try { fs.writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); } catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; }
  const db = new DatabaseSync(path.join(dir, 'accounts.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; ${ACCOUNT_TABLES}`);
  fs.chmodSync(path.join(dir, 'accounts.sqlite'), 0o600);
  return { accounts: new Accounts(sqlOf(db), fs.readFileSync(file, 'utf8').trim()), close: () => db.close() };
}
/** Scores that are nobody's, as all were before there were accounts: the administrator's. With the comments under that name. */
export function claim(dir: string, accounts: Accounts, name?: string) {
  const owner = accounts.admin(), file = path.join(dir, 'log.sqlite');
  if (!owner || !fs.existsSync(file)) return 0;
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 3000');
  let n = 0;
  try {
    const all = db.prepare('SELECT id, title, created FROM scores').all() as { id: string; title: string; created: string }[];
    for (const s of all.filter((s) => !accounts.has(s.id))) {
      accounts.addScore(s.id, s.title, owner, s.created);
      if (name) db.prepare("UPDATE comments SET who = ? WHERE score = ? AND lower(json_extract(data, '$.name')) = lower(?)").run(owner, s.id, name);
      n++;
    }
  } finally { db.close(); }
  return n;
}

export async function startServer({ dir, port = 0, host = '127.0.0.1', onHash }:
  { dir: string; port?: number; host?: string; onHash?: (ws: WebSocket, at: number, hash: string) => void }) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'log.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL; ${TABLES}`);
  const has = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  if (!has('scores').has('title')) db.exec("ALTER TABLE scores ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  for (const c of ['at', 'who']) if (!has('edits').has(c)) db.exec(`ALTER TABLE edits ADD COLUMN ${c} TEXT`);     // null: before 28 Dec 2026
  const sql = sqlOf(db), { accounts, close: closeAccounts } = openAccounts(dir);

  const snapshots = (id: string): Snapshots => {
    const folder = path.join(dir, 'snapshots', id), file = (at: number) => path.join(folder, `${at}.mscz`);
    return {
      list: () => fs.readdirSync(folder).filter((f) => f.endsWith('.mscz')).map((f) => ({ at: parseInt(f), time: fs.statSync(path.join(folder, f)).mtimeMs })),
      read: (at) => fs.readFileSync(file(at)),
      write(at, bytes) {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(file(at) + '.tmp', bytes);     // never a half-written snapshot
        fs.renameSync(file(at) + '.tmp', file(at));
      },
    };
  };

  const open = new Map<string, Set<Person>>();          // the connections of each score that someone has open
  const room = (id: string) => new Room(id, { sql, snapshots: snapshots(id), conns: () => open.get(id) ?? [],
    ...(onHash ? { onHash: (from, at, hash) => onHash((from as Person).ws, at, hash) } : {}) });

  const server = http.createServer(async (req, res) => {
    const { socket } = req;               // req loses it when its body isn't read to the end
    const reply = (a: Told) => { res.writeHead(a.status, { ...a.headers, ...(a.cookies ? { 'Set-Cookie': a.cookies } : {}) }).end(a.body); };
    try {
      const url = new URL(req.url ?? '/', 'http://x'), body = () => readAll(req as AsyncIterable<Buffer>), method = req.method ?? 'GET', cookies = req.headers.cookie ?? '';
      if (!fromHere(req.headers.origin, req.headers.host)) return reply(ELSEWHERE);
      if (method === 'POST' && url.pathname === '/api/scores') {
        const me = accounts.who(cookies), id = randomBytes(12).toString('base64url'), title = url.searchParams.get('title') ?? '';
        if (!me) return reply(LOGGED_OUT);
        const a = room(id).create(title, await body());
        if (a.status === 201) accounts.addScore(id, title, me.id);
        return reply(a);
      }
      const id = /^\/api\/scores\/([\w-]+)\/snapshot$/.exec(url.pathname)?.[1];
      if (id) {
        const may = accounts.may(cookies, id);
        return reply('status' in may ? may : await room(id).snapshot(method, url, body, may.role));
      }
      const told = await accounts.request({ method, path: url.pathname, cookies, address: req.socket.remoteAddress ?? '', secure: false, body: async () => new TextDecoder().decode(await readAll(req as AsyncIterable<Buffer>, 10_000)) });
      for (const c of told.changes ?? []) if (open.has(c.score)) room(c.score).access(c.person, c.role, c.deleted);
      for (const score of told.expired ?? []) {
        room(score).remove();
        fs.rmSync(path.join(dir, 'snapshots', score), { recursive: true, force: true });
        accounts.purged(score);
      }
      reply(told);
    } catch (e) {
      // too big: the rest of it is never read, and the connection would stay for ever
      if (!req.complete) { res.setHeader('Connection', 'close'); res.once('finish', () => socket.destroy()); }
      reply({ status: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  const alive = new WeakSet<WebSocket>();
  const pings = setInterval(() => {
    for (const ws of wss.clients) if (alive.delete(ws)) ws.ping(); else ws.terminate();
  }, PING_MS);
  server.on('upgrade', (req, socket, head) => {
    const id = /^\/api\/scores\/([\w-]+)\/live$/.exec(new URL(req.url ?? '/', 'http://x').pathname)?.[1];
    if (!id || !fromHere(req.headers.origin, req.headers.host)) return void socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    const may = accounts.may(req.headers.cookie ?? '', id, true);
    if ('status' in may) return void socket.end(`HTTP/1.1 ${may.status} No\r\n\r\n`);
    if (!room(id).score()) return void socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const r = room(id), me = new Person(ws, { id: may.person.id, name: may.person.name, role: may.role });
      let all = open.get(id);
      if (!all) open.set(id, all = new Set());
      all.add(me);
      alive.add(ws);
      ws.on('pong', () => alive.add(ws));
      ws.on('message', (data) => { const text = String(data); if (text === 'ping') me.send('pong'); else r.message(me, text); });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        all.delete(me);
        if (!all.size && open.get(id) === all) open.delete(id);
        r.left(me);
      });
    });
  });

  await new Promise<void>((ok, fail) => server.once('error', fail).listen(port, host, ok));
  return {
    port: (server.address() as { port: number }).port,
    lastNo: (id: string) => room(id).lastNo(),
    editsSince: (id: string, no: number) => room(id).editsSince(no),
    newestSnapshot: (id: string) => room(id).newestSnapshot(),
    snapshot: (id: string, at: number) => snapshots(id).read(at),
    made: (id: string) => room(id).made(),
    /** The administrator's one-time link, as admin.ts gives it. */
    setup: async (name: string) => { const r = accounts.setup(name); if ('error' in r) throw new Error(r.error); return r.token; },
    /** For tests: drops every connection, as a network failure would. */
    dropAll() { for (const ws of wss.clients) ws.terminate(); },
    async close() {
      clearInterval(pings);
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => server.close(r));
      db.close();
      closeAccounts();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = process.env.MSCZ_DATA_DIR ?? path.resolve(import.meta.dirname, '../data');
  const s = await startServer({ dir, port: Number(process.env.MSCZ_LIVE_PORT ?? 8787) });
  console.log(`live server on port ${s.port}, data in ${dir}`);
}

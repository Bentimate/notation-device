// The live server without a browser: order, resending, undo, colours, comments, drift, snapshots, a big score, sleep.
// Usage (Docker): node --no-warnings server/test/server-check.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { VERSION } from '../../web/src/protocol.ts';
import { spare } from '../room.ts';
import { Accounts, ACCOUNT_TABLES } from '../accounts.ts';
import { crowd } from './crowd.ts';
import { DatabaseSync } from 'node:sqlite';

let failed = 0;
type Msg = Record<string, any>;
const day = 86_400_000, days = spare([{ at: 0, time: 0 }, ...Array.from({ length: 40 }, (_, i) => ({ at: i + 1, time: 10 * day + i * day / 4 }))]).sort((a, b) => a - b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(kind: string) {
  const check = (what: string, ok: boolean, detail: unknown = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind}: ${what}${ok ? '' : ' ' + JSON.stringify(detail)}`); if (!ok) failed++; };
  const { startServer } = await import('../server.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mscz-server-'));
  let s = await startServer({ dir });
  let people = await crowd({ get port() { return s.port; }, setup: (n) => s.setup(n) });
  const jar: Record<string, string> = {}, cookieOf = async (name: string) => jar[name] ??= (await people.person(name)).cookie;
  for (const n of 'ABCD') await cookieOf(n);
  /** As A, who owns the score. */
  const get = (url: string, o: RequestInit = {}) => fetch(url, { ...o, headers: { cookie: jar.A! } });
  const api = (tail = '') => `http://127.0.0.1:${s.port}/api/scores${tail}`;
  const until = async (what: string, f: () => unknown, ms = 5000) => { for (const end = Date.now() + ms; !(await f());) { if (Date.now() > end) { check(what, false, 'timed out'); return; } await sleep(20); } };
  async function join(id: string, o: Msg = {}) {
    const ws = new WebSocket(api(`/${id}/live`), { headers: { cookie: await cookieOf(o.name ?? 'A') } }), got: Msg[] = [];
    let pongs = 0, open = true;
    ws.on('message', (d) => { if (String(d) === 'pong') pongs++; else got.push(JSON.parse(String(d))); });
    ws.on('close', () => { open = false; });
    await new Promise((ok, no) => { ws.on('open', ok); ws.on('error', no); });
    const send = (m: Msg) => ws.send(JSON.stringify(m));
    send({ type: 'hello', version: VERSION, have: 0, tab: o.name, ...o });
    await until('an answer to hello', () => got.length);
    const last = (type: string) => got.filter((m) => m.type === type).at(-1);
    return { ws, got, send, last, get pongs() { return pongs; }, get open() { return open; }, edits: () => got.filter((m) => m.type === 'edits').flatMap((m) => m.cmds.map((c: Msg) => c.id)) };
  }
  const cmd = (id: string, type = 'addNote', target = 'x') => ({ type: 'edit', cmd: { id, type, target } });
  const zip = (n: number) => Buffer.concat([Buffer.from('PK'), randomBytes(n)]);

  check('a score that doesn\'t exist', (await get(api('/nothing/snapshot'))).status === 403 && await join('nothing').then(() => false, () => true));
  check('not a score', (await get(api(), { method: 'POST', body: 'hello' })).status === 400);
  const file = zip(300_000), made = await get(api('?title=Caf%C3%A9'), { method: 'POST', body: file }), { id } = await made.json() as { id: string };
  check('a new score', made.status === 201 && /^[\w-]{16}$/.test(id), id);
  const first = await get(api(`/${id}/snapshot`));
  check('comes back the same, with its title', first.headers.get('X-Edit-Number') === '0' && decodeURIComponent(first.headers.get('X-Title')!) === 'Café' && file.equals(Buffer.from(await first.arrayBuffer())));

  for (const n of 'BCD') await people.share(id, n);
  const a = await join(id, { name: 'A' }), b = await join(id, { name: 'B' });
  await until('both there', () => a.last('people')?.count === 2);
  check('two people, two colours', a.last('people')!.you === 0 && b.last('people')!.you === 1, a.last('people'));
  for (let i = 0; i < 20; i++) { a.send(cmd(`a${i}`)); b.send(cmd(`b${i}`)); }
  a.send(cmd('a3'));                                     // sent again
  await until('all numbered', () => a.edits().length >= 40 && b.edits().length >= 40);
  check('everyone gets the same order, once', a.edits().length === 40 && a.edits().join() === b.edits().join() && s.editsSince(id, 0).map((c) => c.id).join() === a.edits().join());
  check('when and by whom', s.made(id).length === 40 && s.made(id).every((m) => m.at && m.who) && new Set(s.made(id).map((m) => m.who)).size === 2);
  a.send(cmd('u1', 'undo', 'nothing'));
  await until('refused', () => a.last('refused'));
  check('undo of an edit that doesn\'t exist', s.lastNo(id) === 40);

  a.send({ type: 'here', name: 'Mallory', at: { kind: 'select', a: 'n1' } });
  await until('A\'s place', () => b.last('here'));
  check('places reach the others only', b.last('here')!.person.name === 'A' && !a.last('here'));
  a.send({ type: 'comment', n: 1, change: { do: 'add', id: 'c1', at: ['bar'], text: 'hi', name: 'Mallory' } });
  b.send({ type: 'comment', n: 1, change: { do: 'add', id: 'none', parent: 'gone', text: 'x', name: 'B' } });
  await until('the comment', () => b.last('comment') && a.last('commented') && b.last('commented'));
  check('a comment has the name of the account', b.last('comment')!.comment.name === 'A');
  b.send({ type: 'comment', n: 9, change: { do: 'edit', id: 'c1', text: 'not mine', name: 'A' } });
  await until('an answer', () => b.last('commented')?.n === 9);
  a.send({ type: 'comment', n: 9, change: { do: 'edit', id: 'c1', text: 'mine', name: 'B' } });
  await until('edited', () => b.last('comment')!.comment.edited);
  check('only its author edits it', b.got.filter((m) => m.type === 'comment').every((m) => m.comment.text !== 'not mine') && b.last('comment')!.comment.text === 'mine' && b.last('comment')!.comment.name === 'A');
  b.send({ type: 'comment', n: 2, change: { do: 'add', id: 'c2', parent: 'c1', text: 'yes', name: 'B' } });
  a.send({ type: 'comment', n: 2, change: { do: 'delete', id: 'c1' } });
  await until('gone', () => b.last('commentGone'));

  const put = (at: number, bytes: Buffer) => get(api(`/${id}/snapshot?at=${at}`), { method: 'PUT', body: bytes });
  check('a snapshot from the future', (await put(41, zip(10))).status === 400);
  const at12 = zip(1000);
  await put(12, at12);
  await until('told about it', () => b.last('snapshot')?.at === 12);
  check('used from now on', (await get(api(`/${id}/snapshot`))).headers.get('X-Edit-Number') === '12');
  a.send(cmd('u2', 'undo', s.editsSince(id, 0)[4]!.id));
  await until('the undo', () => s.lastNo(id) === 41);
  check('an undo of an earlier edit needs the one before it', (await get(api(`/${id}/snapshot`))).headers.get('X-Edit-Number') === '0');
  const big = zip(9 * 1024 * 1024);
  await put(41, big);
  check('a 9 MB snapshot', big.equals(Buffer.from(await (await get(api(`/${id}/snapshot`))).arrayBuffer())));
  for (let i = 0; i < 25; i++) a.send(cmd(`m${i}`));
  await until('25 more', () => s.lastNo(id) === 66);
  for (let i = 42; i <= 66; i++) await put(i, zip(100));
  check('newest snapshot', s.newestSnapshot(id) === 66);

  const a2 = await join(id, { name: 'A', have: 66, colour: 0 });
  await until('the old connection goes', () => !a.open);
  await until('two again', () => b.last('people')?.count === 2);
  check('the same page again keeps its colour', a2.last('people')!.you === 0 && a2.edits().length === 0);
  a2.send({ type: 'hash', at: 66, hash: 'one' });
  await sleep(100);

  a2.ws.send('ping');
  await until('pong', () => a2.pongs === 1);
  await sleep(0);
  b.send({ type: 'hash', at: 66, hash: 'two' });
  await until('drift', () => a2.last('drift') && b.last('drift'));
  a2.send(cmd('late'));
  await until('an edit after the pause', () => b.edits().includes('late'));
  check('still known after a pause', a2.last('refused') === undefined && s.lastNo(id) === 67);
  b.ws.terminate();
  await until('B left', () => a2.last('people')?.count === 1);

  const port = s.port;
  await s.close();
  s = await startServer({ dir, port });
  const c = await join(id, { name: 'C' });
  check('everything is there after a restart', c.edits().length === 67 && c.last('edits')!.snapshotAt === 66 && c.last('comments')!.all.length === 0, c.last('edits')?.snapshotAt);
  check('an old page', (await join(id, { name: 'D', version: 'old' })).last('refused')?.message === 'Reload the page');
  await guards(check, until, join, s, people, id, get, api, jar, zip, dir);
  // 30 days in the bin: gone for good, and only that one
  const old = (await (await get(api('?title=Old'), { method: 'POST', body: zip(5000) })).json() as { id: string }).id;
  await people.call(`scores/${old}/delete`, {}, jar.A);
  check('one that is too big', (await get(api(), { method: 'POST', body: zip(31 * 1024 * 1024) }).then((r) => r.status, () => 400)) === 400);
  s.dropAll();
  await until('dropped', () => !c.open);
  await s.close();
  const files = () => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.sqlite')).map((f) => path.join(dir, f));
  let aged = 0;
  for (const f of files()) {
    const db = new DatabaseSync(f);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'bin'").get()) aged += Number(db.prepare('UPDATE bin SET since = since - 2592000001 WHERE score = ?').run(old).changes);
    db.close();
  }
  s = await startServer({ dir, port });
  await sleep(300);                                      // fetch has to notice that its connections to the old one are closed
  const kept = s.lastNo(id), late = await people.call(`scores/${old}/restore`, {}, jar.A), seen = (await people.call('scores', null, jar.A)).json as Msg[];
  check('after 30 days it can\'t be taken back', aged === 1 && late.status === 410 && !seen.some((x) => x.id === old) && seen.some((x) => x.id === id), [aged, late.status]);
  check('and nothing of it is left', (await get(api(`/${old}/snapshot`))).status === 403 && s.lastNo(id) === kept && (await get(api(`/${id}/snapshot`))).status === 200);
  await s.close();
  const left = files().filter((f) => { const db = new DatabaseSync(f); try { return ['scores', 'files', 'bin', 'access'].some((t) => db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(t) && db.prepare(`SELECT 1 FROM ${t} WHERE ${t === 'scores' ? 'id' : 'score'} = ?`).get(old)); } finally { db.close(); } });
  check('also not in the databases', !left.length && !fs.existsSync(path.join(dir, 'snapshots', old)), left);
  fs.rmSync(dir, { recursive: true });
}

/** Who may do what, and wrong passwords. */
async function guards(check: any, until: any, join: any, s: any, people: Awaited<ReturnType<typeof crowd>>, id: string, get: any, api: any, jar: Record<string, string>, zip: any, dir: string) {
  const { call, person, share, boss } = people, status = async (p: Promise<{ status: number }>) => (await p).status;
  const live = (cookie: string, origin?: string) => new Promise<number>((ok) => {
    const ws = new WebSocket(api(`/${id}/live`), { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
    ws.on('open', () => { ws.terminate(); ok(101); }); ws.on('unexpected-response', (_, r) => ok(r.statusCode!)); ws.on('error', () => ok(0));
  });
  const nobody = await Promise.all([fetch(api(`/${id}/snapshot`)), fetch(api(), { method: 'POST', body: zip(9) }), fetch(api(`/${id}/snapshot?at=60`), { method: 'PUT', body: zip(9) }), call('me'), call('names'), call('scores'), call('people'), call(`scores/${id}/access`), call('people', { name: 'Eve' })]);
  check('nothing without logging in', nobody.every((r) => r.status === 401) && await live('') === 401 && await live(`login=${'x'.repeat(43)}`) === 401, nobody.map((r) => r.status));
  const e = await person('Eve');
  check('nothing of a score that isn\'t shared', (await fetch(api(`/${id}/snapshot`), { headers: { cookie: e.cookie } })).status === 403 && await live(e.cookie) === 403 && await status(call(`scores/${id}/access`, null, e.cookie)) === 403
    && !(await call('scores', null, e.cookie)).json.length && !(await call('scores', null, boss.cookie)).json.length);
  check('another site can\'t use a login', await live(jar.A!, 'https://evil.example') !== 101 && await status(call('logout', {}, jar.A, { origin: 'https://evil.example' })) === 403 && await live(jar.A!, `http://127.0.0.1:${s.port}`) === 101);
  await share(id, 'Eve', 'view');
  const v = await join(id, { name: 'Eve' }), o = await join(id, { name: 'A', tab: 'x' }), last = s.lastNo(id);
  check('told what one may do', v.last('access').role === 'view' && o.last('access').role === 'owner');
  v.send({ type: 'edit', cmd: { id: 'sneaky', type: 'addNote', target: 'x' } });
  v.send({ type: 'comment', n: 1, change: { do: 'add', id: 'ec', at: ['bar'], text: 'nice', name: 'A' } });
  o.send({ type: 'hash', at: last, hash: 'right' });
  await until('the comment of a viewer', () => o.last('comment')?.comment.name === 'Eve');
  v.send({ type: 'hash', at: last, hash: 'wrong' });
  await until('drift', () => v.last('drift'));
  check('a viewer comments but changes nothing, also not by a snapshot or a wrong hash', s.lastNo(id) === last && !o.last('drift')
    && (await fetch(api(`/${id}/snapshot?at=${last}`), { method: 'PUT', body: zip(9), headers: { cookie: e.cookie } })).status === 403);
  check('only the owner shares', await status(call(`scores/${id}/access`, { person: e.id, role: 'edit' }, e.cookie)) === 403 && await status(call(`scores/${id}/access`, { person: e.id, role: 'edit' }, jar.B)) === 403
    && await status(call(`scores/${id}/access`, { person: (await person('A')).id, role: 'view' }, jar.A)) === 400 && await status(call(`scores/${id}/access`, { person: e.id, role: 'owner' }, jar.A)) === 400);
  await share(id, 'Eve', 'edit');
  await until('may edit', () => v.last('access').role === 'edit');
  v.send({ type: 'edit', cmd: { id: 'allowed', type: 'addNote', target: 'x' } });
  await until('the edit', () => s.lastNo(id) === last + 1);
  await share(id, 'Eve', 'view');
  v.send({ type: 'edit', cmd: { id: 'too late', type: 'addNote', target: 'x' } });
  await until('told again', () => v.got.filter((m: Msg) => m.type === 'access' && m.role === 'view').length === 3);       // at first, by the change, and for the edit
  check('from edit to view while it is open: the next edit is dropped', v.open && s.lastNo(id) === last + 1 && !o.edits().includes('too late'));
  await share(id, 'Eve', null);
  await until('cut off', () => !v.open);
  check('not shared any more: cut off at once', v.last('access').role === null && await live(e.cookie) === 403);
  check('only the administrator manages people', await status(call('people', null, jar.A)) === 403 && await status(call('people', { name: 'Zed' }, jar.A)) === 403 && await status(call(`people/${e.id}/link`, {}, jar.A)) === 403
    && await status(call(`people/${e.id}/remove`, {}, jar.A)) === 403 && await status(call(`people/${boss.id}/remove`, {}, boss.cookie)) === 400);
  check('names: once, and not any', await status(call('people', { name: 'EVE' }, boss.cookie)) === 409 && await status(call('people', { name: '<b>' }, boss.cookie)) === 400);

  // passwords
  const link = async () => (await call(`people/${e.id}/link`, {}, boss.cookie)).json.token as string, one = await link(), two = await link();
  check('one-time links', await status(call('link', { token: one })) === 404 && (await call('link', { token: two })).json.name === 'Eve' && await status(call('password', { token: two, password: 'short' })) === 400
    && await status(call('password', { token: two, password: 'correct horse battery' })) === 200 && await status(call('password', { token: two, password: 'correct horse battery' })) === 404);
  check('a new password ends the old logins', await status(call('me', null, e.cookie)) === 401);
  const good = await call('login', { name: ' eve ', password: 'correct horse battery' });
  check('logging in', good.status === 200 && good.json.name === 'Eve' && good.set.length === 2 && good.set.every((c) => /HttpOnly/.test(c) && /SameSite=Lax/.test(c)), good.text);
  const same = [await call('login', { name: 'Eve', password: 'wrong wrong wrong' }), await call('login', { name: 'Nobody', password: 'wrong wrong wrong' })];
  check('a wrong password and a wrong name look the same', same.every((r) => r.status === 401) && same[0]!.text === same[1]!.text);
  const many = await Promise.all(Array.from({ length: 30 }, () => call('login', { name: 'Eve', password: 'wrong wrong wrong' }))), tried = many.filter((r) => r.status === 401).length;
  check('30 at once: few are tried', tried <= 4 && many.every((r) => [401, 429, 503].includes(r.status)), many.map((r) => r.status));
  check('then not even the right one', await status(call('login', { name: 'Eve', password: 'correct horse battery' })) === 429);
  const out = await call('login', { name: 'Eve', password: 'correct horse battery' }, good.cookie);
  check('but from her own browser', out.status === 200 && await status(call('me', null, out.cookie)) === 200);
  await call('logout', {}, out.cookie);
  check('logging out', await status(call('me', null, out.cookie)) === 401);

  // somebody leaves
  await share(id, 'D', 'view');
  const d = await join(id, { name: 'D' }), D = await person('D'), theirs = await fetch(api('?title=Mine'), { method: 'POST', body: zip(50), headers: { cookie: D.cookie } }).then((r) => r.json()) as { id: string };
  await call(`people/${D.id}/remove`, {}, boss.cookie);
  await until('cut off', () => !d.open);
  check('removed: out at once, and their scores stay with the administrator', await live(D.cookie) === 401 && (await call('scores', null, boss.cookie)).json.some((x: any) => x.id === theirs.id && x.role === 'owner'));

  // the bin
  const list = async (cookie: string) => (await call('scores', null, cookie)).json as Msg[], A = jar.A!;
  await share(id, 'B', 'edit');
  const o2 = await join(id, { name: 'A', tab: 'y' }), b2 = await join(id, { name: 'B', tab: 'z' }), no = s.lastNo(id);
  check('only the owner deletes', await status(call(`scores/${id}/delete`, {}, jar.B)) === 403 && await status(call(`scores/${id}/delete`, {}, boss.cookie)) === 403 && await status(call(`scores/${id}/delete`, {})) === 401 && b2.open);
  check('deleting', await status(call(`scores/${id}/delete`, {}, A)) === 200);
  await until('everybody out', () => !o2.open && !b2.open);
  check('told why', o2.last('access').deleted === true && b2.last('access').role === null);
  check('nobody can open or share it', await live(A) === 410 && await live(jar.B!) === 410 && (await get(api(`/${id}/snapshot`))).status === 410 && await status(call(`scores/${id}/access`, { person: e.id, role: 'edit' }, A)) === 410);
  check('only the owner sees it in the bin', (await list(A)).find((x) => x.id === id)?.days === 30 && !(await list(jar.B!)).some((x) => x.id === id));
  check('only the owner takes it back', await status(call(`scores/${id}/restore`, {}, jar.B)) === 403 && await status(call(`scores/${id}/restore`, {}, A)) === 200);
  const again = await join(id, { name: 'B' });
  check('all there again, and still shared', s.lastNo(id) === no && again.edits().length === no && (await list(A)).find((x) => x.id === id)?.days === undefined);
  again.ws.terminate();

  // what is stored, and what is sent
  const stored = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => /sqlite/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('');
  const key = fs.readFileSync(path.join(dir, 'password-key'), 'utf8').trim();
  check('no password, login, link or key in the databases', stored.length > 1000 && ![key, 'correct horse', 'has a long password', two, out.cookie.split('; ')[0]!.slice(6), e.cookie.split('; ')[0]!.slice(6)].some((x) => stored.includes(x)));
  const answers = await Promise.all(['me', 'names', 'people', 'scores', `scores/${id}/access`, 'nothing'].map((p) => call(p, null, boss.cookie)));
  check('nor in the answers', !answers.some((r) => r.text.includes(key) || /1\$/.test(r.text)));
}

/** Waiting times and expiry, with a clock of our own. */
async function clock() {
  const check = (what: string, ok: boolean, detail: unknown = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} clock: ${what}${ok ? '' : ' ' + JSON.stringify(detail)}`); if (!ok) failed++; };
  let now = 1e12;
  const db = new DatabaseSync(':memory:'), min = 60_000;
  db.exec(ACCOUNT_TABLES);
  const a = new Accounts((q, ...v) => db.prepare(q).all(...v) as any, 'k'.repeat(40), () => now);
  const ask = (path: string, body: object | null, address = '1', cookies = '') => a.request({ method: body ? 'POST' : 'GET', path: `/api/${path}`, cookies, address, secure: true, body: async () => JSON.stringify(body) });
  const t = a.setup('Boss') as { token: string }, set = await ask('password', { token: t.token, password: 'long enough' }), cookie = set.cookies!.map((c) => c.split(';')[0]).join('; ');
  check('only over https', set.cookies!.every((c) => /; Secure/.test(c)));
  const wrong = async (address: string, name = 'Boss') => (await ask('login', { name, password: 'wrong wrong' }, address)).status, right = async (address: string) => (await ask('login', { name: 'Boss', password: 'long enough' }, address)).status;
  const got = [];
  for (let i = 0; i < 6; i++) got.push(await wrong(`a${i}`));                       // from everywhere, for one name
  check('five for a name', got.join() === '401,401,401,401,401,429', got);
  now += min + 1; got.length = 0;
  got.push(await wrong('b1'), await wrong('b2')); now += min + 1; got.push(await right('b3')); now += min; got.push(await right('b3'), await wrong('b4'));
  check('then the wait gets longer, until the right one', got.join() === '401,429,429,200,401', got);
  got.length = 0;
  for (let i = 0; i < 11; i++) got.push(await wrong('c', `name${i}`));                // one computer, many names
  check('ten for an address', got.join() === `${Array(10).fill(401).join()},429`, got);
  now += 16 * min;
  check('a quarter of an hour', await wrong('c', 'other') === 401 && await wrong('c', 'other') === 429);
  for (let i = 0; i < 12; i++) if (await right('d') !== 200) check('right ones don\'t count', false, i);
  now += 20 * 86_400_000;
  const still = await ask('me', null, '1', cookie);
  check('used now and then, a login goes on', still.status === 200 && still.cookies!.length === 1);
  now += 29 * 86_400_000;
  check('for another 30 days', (await ask('me', null, '1', cookie)).status === 200);
  now += 31 * 86_400_000;
  check('unused, it ends', (await ask('me', null, '1', cookie)).status === 401);
  const l = a.setup('boss') as { token: string };
  now += 8 * 86_400_000;
  check('a link ends after a week', (await ask('link', { token: l.token })).status === 404 && 'error' in a.setup('Somebody'));
}

console.log(`${days.length ? 'ok  ' : 'FAIL'} snapshots that can go: ${days.join(' ')}`);
if (days.includes(0) || [31, 32, 33, 34, 35, 36, 37, 38, 39, 40].some((n) => days.includes(n)) || [4, 8, 12, 16, 20, 24, 28].some((n) => days.includes(n)) || days.length !== 23) { console.log('FAIL the wrong ones'); failed++; }
const which = process.argv[2];
await Promise.all([clock(), ...(which ? [which] : ['pc']).map(run)]);
process.exit(failed ? 1 : 0);

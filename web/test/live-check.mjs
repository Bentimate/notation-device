// Usage (Docker): node web/test/live-check.mjs <score.mscz> [--rounds n] [--seed n] [--audio]
// The M4 demo in real browsers: windows with separate storage edit one shared score through the real server, with
// added network delay, a dropped connection and one window working offline. All must end with the same score.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
const { startServer } = await import('../../server/server.ts');
import { crowd } from '../../server/test/crowd.ts';
import { Engine, random, root, Client } from '../../engine/test/replay-lib.mjs';
/** One that is in the menu bar: what its item does. */
const command = async (p, id) => { await p.waitForFunction((id) => !document.querySelector(id).disabled, id); await p.evaluate((id) => document.querySelector(id).click(), id); };

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); if (i >= 0) args.splice(i, 1); return i >= 0; };
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const PART = opt('--part', '');          // sync (two windows, connections, typing), notes (changing notes), undo (and ties), lyrics, marks, ranges (copy and paste), bars, people (coloured cursors), lines (slurs and hairpins), drums, tuplets (and moving a range), palette (its panel, and the right-click menu), times (time signatures), sound (of single notes) or playback (where it starts, speed, metronome); all without
const ROUNDS = +opt('--rounds', 6), rnd = random(+opt('--seed', 1)), AUDIO = flag('--audio');
const file = args[0], name = path.basename(file, '.mscz').trim();
const out = path.join(root, 'build/live');
fs.mkdirSync(out, { recursive: true });
let failed = 0;
const check = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${!ok ? ' ' + detail : ''}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 40000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
        await sleep(50);
    }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mscz-live-'));
const differed = new Set();                       // edits after which the copies differed and were loaded again
const reports = [];                               // {ws, at, hash} from the clients' own drift check
const live = await startServer({ dir, onHash: (ws, at, hash) => reports.push({ ws, at, hash }) });
process.env.MSCZ_LIVE_PORT = String(live.port);
const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: path.join(dir, 'vite'),
    server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}/`;
const accounts = await crowd(live), people = new Map();      // context -> its person
/** For connections of our own. */
const eve = async () => { await accounts.share(id, 'Eve'); return { headers: { cookie: (await accounts.person('Eve')).cookie } }; };
const NAMES = { A: 'Ann', B: 'Kim', C: 'Cat' };
const browser = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });

const errors = [];
/** Each window is another person's browser, unless it gets the `context` of one. */
async function open(who, url, context) {
    context ??= await browser.newContext({ viewport: { width: 1300, height: 950 } });
    if (!people.has(context)) {
        const name = NAMES[who] ?? who.replace(/[^\w ]/g, '').slice(0, 24), score = new URL(url).searchParams.get('score');
        people.set(context, name);
        if (score) await accounts.share(score, name);
        await accounts.enter(context, name, base);
    }
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    page.on('console', (c) => { if (c.type() === 'error' || c.text().startsWith('engine:')) errors.push(`${who}: ${c.text()}`); });
    page.on('dialog', (d) => d.accept());
    // each window would load 51 MB of sounds: only the parts about them load them
    await page.addInitScript((open) => {
        window.__soundLater = true;
        if (open) localStorage.setItem('palette', 'open');
        // what goes to the loudspeaker, to listen to
        const connect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (to, ...rest) {
            if (to instanceof AudioDestinationNode) { const a = window.__tap = this.context.createAnalyser(); a.fftSize = 8192; connect.call(this, a); }
            return connect.call(this, to, ...rest);
        };
    }, !PART || ['marks', 'lines', 'drums', 'palette', 'times'].includes(PART));
    await page.goto(url);
    await page.waitForFunction(() => window.__player);
    page.who = who;
    return page;
}
const status = (p) => p.evaluate(() => window.__player?.live());
const online = (p) => until(`${p.who} online`, async () => (await status(p))?.state === 'online');
/** Everyone has every edit, nothing is pending, and each has reported the hash of that score. */
async function same(what, ...pages) {
    await sleep(400);                             // key presses and clicks still on their way
    let at, hashes = [];
    await until('hashes', async () => {
        at = live.lastNo(id);
        const s = await Promise.all(pages.map(status));
        if (!s.every((x) => x?.state === 'online' && !x.pending && x.confirmed === at)) return false;
        hashes = [...new Map(reports.filter((r) => r.at === at && r.ws.readyState === 1).map((r) => [r.ws, r.hash])).values()];
        if (hashes.length < pages.length || live.lastNo(id) !== at) return false;
        if (new Set(hashes).size === 1) return true;
        differed.add(at);                         // everyone loads the score again; then it must be right
        return false;
    }).catch(() => {});
    check(`${what} (edit ${at})`, hashes.length >= pages.length && new Set(hashes).size === 1, JSON.stringify(hashes));
}

const A = await open('A', base);
await A.setInputFiles('#file', file);
const head = (p) => p.evaluate(() => [document.querySelector('#status').textContent, document.querySelector('#save').textContent]);
const id = await until('shared address', () => new URL(A.url()).searchParams.get('score'), 60000);       // by itself
await online(A);
const opened = await head(A);
const link = `${base}?score=${id}`;
const B = await open('B', link + '&delay=300');
await online(B);
await until('two people', async () => (await status(A)).people === 2);
check('the score is shared and a second window joined', true);

// Where notes are drawn: from an engine of our own that follows the server's log.
const E = await Engine.create('reference'), results = new Map(), apply = E.apply.bind(E);
E.apply = (c) => { const r = apply(c); results.set(c.id, r); return r; };
const ref = new Client(E, live.snapshot(id, 0), 0, { snapshotEvery: 1e9 });
let followed = 0;
const startProblems = JSON.stringify(E.bars().problems);
const applied = [];                                // every edit of the log with its result
function follow() { for (const c of live.editsSince(id, followed)) { ref.receive(c); applied.push({ ...c, r: results.get(c.id) ?? {} }); followed++; } }
const where = (n) => JSON.parse(E.s.noteInfo(n.id));
const notes = E.notes().filter((n) => n.type === 'note').map(where)
    .filter((n) => n.ok && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id);   // not hidden or covered
let clicks = 0, missed = 0;

async function clickNote(p, wanted, again = false) {
    follow();
    const n = where(wanted), seen = await p.evaluate(() => window.__player.noteReplies());
    const at = await p.evaluate((n) => {     // scroll there and give the place in the window
        const c = document.querySelectorAll('#pages canvas')[n.page], r = c.getBoundingClientRect(), k = (r.width / c.clientWidth) * parseFloat(c.style.height) / window.__pageH(n.page);
        document.querySelector('#score').scrollBy(0, r.top + n.y * k - 450);
        const q = c.getBoundingClientRect();
        return { x: q.left + (n.x + n.w / 2) * k, y: q.top + (n.y + n.h / 2) * k };
    }, n);
    await p.mouse.click(at.x, at.y);
    clicks++;
    await until(`${p.who}: answer to a click`, () => p.evaluate((k) => window.__player.noteReplies() > k, seen), 10000);
    const got = await p.evaluate(() => window.__player.note());
    if (got) return got;
    // Browsers lay out afresh when idle, and then a page break can fall elsewhere than after edits alone: do the same, once.
    if (!again) { E.relayout(); clicks--; return clickNote(p, wanted, true); }
    // An offline window has edits that we can't know of, and they may have moved its notes: that is no miss.
    if ((await status(p))?.state === 'offline') clicks--; else missed++;     // it moved in the meantime: an edit of someone else, or one not yet at the server
    return clickNote(p, some());
}
const pageH = JSON.parse(E.s.renderPage(0)).height;
for (const p of [A, B]) await p.evaluate((h) => { window.__pageH = () => h; }, pageH);
const pitchIn = async (p, noteId) => (await p.evaluate(() => window.__player.note()))?.id === noteId ? (await p.evaluate(() => window.__player.note())).pitch : null;

// 1. The same bar at the same moment.
const bar = [...Map.groupBy(notes, (n) => `${n.bar}/${n.staff}`).values()].find((l) => new Set(l.map((n) => Math.round(n.x))).size > 1);
const n1 = await clickNote(A, bar[0]), n2 = await clickNote(B, bar.findLast((n) => n.x !== bar[0].x));
check('a click selects the note under it', n1.id === bar[0].id && n2.id !== n1.id && n2.bar === n1.bar, JSON.stringify([n1, n2]));
const before = live.lastNo(id);
await Promise.all([A.keyboard.press('ArrowUp'), B.keyboard.press('ArrowDown')]);
await until('own edit on screen before the server answers', async () => await pitchIn(B, n2.id) === n2.pitch - 1, 3000);
check('B sees the own edit while it is still unconfirmed', (await status(B)).pending === 1);
await until('both numbered', () => live.lastNo(id) === before + 2);
await same('two edits in one bar at once', A, B);
await A.screenshot({ path: path.join(out, `${name} - A.png`) });
await B.screenshot({ path: path.join(out, `${name} - B.png`) });

// 2. The same note at the same moment: the edit numbered last wins, in both windows.
await clickNote(B, bar[0]);
const p0 = await pitchIn(A, n1.id);
await Promise.all([A.keyboard.press('ArrowUp'), B.keyboard.press('ArrowDown')]);
await until('both numbered', () => live.lastNo(id) === before + 4);
await same('two edits of one note at once', A, B);
check('both windows show the same pitch', await pitchIn(A, n1.id) === await pitchIn(B, n1.id) && await pitchIn(A, n1.id) !== p0, JSON.stringify([p0, await pitchIn(A, n1.id), await pitchIn(B, n1.id)]));

// 3. B works offline while A goes on; then the connection of both drops hard in the middle of editing.
const some = () => notes[rnd(notes.length)];
const edit = async (p) => {
    await clickNote(p, some());
    const key = rnd(2) ? 'ArrowUp' : 'ArrowDown';
    for (let k = 1 + rnd(3); k > 0; k--) await p.keyboard.press(key);
};
if (!PART || PART === 'sync') {
await B.evaluate(() => document.querySelector('#offline').click());
for (let i = 0; i < 3; i++) { await edit(B); await edit(A); }
check('B kept the offline edits', (await status(B)).state === 'offline' && (await status(B)).pending > 0, JSON.stringify(await status(B)));
await B.evaluate(() => document.querySelector('#offline').click());
await same('B worked offline and came back', A, B);
await edit(A); const e3 = edit(B); live.dropAll(); await e3; await edit(A);
await same('the connection dropped while editing', A, B);
}

// 4. Many random edits from both sides, until there is a newer snapshot; then someone joins from it.
if (!PART || PART === 'sync') {
for (let i = 0; i < ROUNDS || live.lastNo(id) < 27; i++) await Promise.all([edit(A), edit(B)]);
await same('random edits from both sides', A, B);
const snap = await until('a snapshot from a browser', () => live.newestSnapshot(id) > 0 && live.newestSnapshot(id)).catch(() => 0);
check(`a browser stored a snapshot (edit ${snap})`, snap > 0);
}
const snapAt = live.newestSnapshot(id);
const C = await open('C', link);
await online(C);
await Promise.all([edit(A), edit(B)]);
await same('a third window joined from the snapshot', A, B, C);

if (!PART || PART === 'sync') {
// An undo that reaches back before the snapshot C started from: C has to start again from an older one.
const startOfC = snapAt, noOf = (cmd) => live.editsSince(id, 0).findIndex((c) => c.id === cmd) + 1;
const deep = () => live.editsSince(id, startOfC).some((c) => c.type === 'undo' && noOf(c.target) <= startOfC);
let steps = 0;
while ((!deep() || steps < 3) && steps++ < 25) { const no = live.lastNo(id); await A.keyboard.press('Control+z'); await until('undone', () => live.lastNo(id) > no, 5000).catch(() => {}); }
check(`undo reaches back before a snapshot (after ${steps})`, deep());
await same('undo from before a snapshot', A, B, C);
const wasAt = live.lastNo(id), t0 = performance.now();
for (let i = 0; i < 3; i++) await A.keyboard.press('Control+y');
await until('redone', () => live.lastNo(id) === wasAt + 3, 15000).catch(() => {});
check(`three redos reach the server (${Math.round(performance.now() - t0)} ms)`, live.lastNo(id) === wasAt + 3, `${live.lastNo(id) - wasAt}, ${await A.evaluate(() => document.querySelector('#status').textContent)}`);
await same('redo from before a snapshot', A, B, C);

// 5. What is on the screen is the edited score: page 1 as our own engine draws it from the log.
follow();
E.relayout();
for (const p of [A, C]) {
    await p.evaluate(() => document.querySelector('#score').scrollTo(0, 0));
    const want = JSON.stringify(JSON.parse(E.s.renderPage(0)).draw);
    const got = await until('page 1 drawn', () => p.evaluate(() => window.__player.pageText(0)), 10000).catch(() => null);
    // C laid the score out after loading, the others edit by edit, so only A is compared strictly
    if (p === A) check('page 1 on screen is the server log, replayed', got === want, `${got?.length} / ${want.length} characters`);
    else if (got !== want) console.log(`note ${name}: page 1 is drawn slightly differently after joining from a snapshot`);
}

// 6. Speed: key press to the page redrawn in one's own window.
await clickNote(A, bar[0]);
const times = [];
for (let i = 0; i < 12; i++) {
    times.push(await A.evaluate(async (key) => {
        const p = window.__player, page = p.note().page, was = p.pageText(page), t = performance.now();
        window.dispatchEvent(new KeyboardEvent('keydown', { code: key, bubbles: true }));
        for (;;) { await new Promise((r) => setTimeout(r, 1)); const now = p.pageText(page); if (now && now !== was) return performance.now() - t; if (performance.now() - t > 5000) return NaN; }
    }, i % 2 ? 'ArrowDown' : 'ArrowUp'));
    await sleep(80);
}
times.sort((x, y) => x - y);
console.log(`     key press to redrawn page: median ${times[6].toFixed(0)} ms, worst ${times.at(-1).toFixed(0)} ms`);
check('every key press was drawn', times.every(Number.isFinite));
}

// 7. Writing notes: both type fast, in the same bar on different staves, while the other's edits keep arriving.
const LETTERS = 'fcgdaeb';                       // circle of fifths from tpc 13
/** The notes and rests that one window typed since `from`: letters as spelled, and whether each follows the last. */
async function written(from) {
    follow();
    const items = new Map(E.notes().map((n) => [n.id, n]));
    const by = {};
    for (const c of applied.slice(from)) {
        if (c.type !== 'addNote' && c.type !== 'addRest') continue;
        (by[c.id.split('-')[0]] ??= []).push({ on: items.get(c.r.created), letter: c.type === 'addRest' ? '0' : LETTERS[(c.tpc - 13 + 70) % 7], chord: !c.duration, length: c.r.length });
    }
    return Object.values(by).map((l) => {
        let next = null, joined = true;
        for (const x of l) {
            if (!x.on) { joined = false; break; }
            if (x.chord) continue;
            if (next !== null && x.on.tick !== next) joined = false;
            const [a, b] = x.length.split('/').map(Number);
            next = x.on.tick + (a / b) * 1920;
        }
        return { text: l.map((x) => (x.chord ? '+' : '') + x.letter).join(''), joined, staff: l[0].on?.staff };
    });
}
const type = async (p, keys) => { for (const k of keys) await p.keyboard.press(k, { delay: 15 }); };
const pitched = notes.filter((n) => JSON.parse(E.s.placeInfo(n.id, '0/1', 0, -1)).staffKind === 'notes');
const spots = [...Map.groupBy(pitched.filter((n) => n.bar >= 3), (n) => n.bar).values()].map((l) => [...Map.groupBy(l, (n) => n.staff).values()].map((s) => s[0])).find((l) => l.length > 1);
let from = live.lastNo(id);
follow();
if (!PART || PART === 'sync') {
await clickNote(A, spots[0]); await clickNote(B, spots[1]);
await A.keyboard.press('n'); await B.keyboard.press('n');
for (const p of [A, B]) await until(`${p.who} writes`, () => p.evaluate(() => !!window.__player.place()?.place), 5000);
await Promise.all([
    type(A, ['4', 'c', 'd', 'e', 'f', '5', 'g', 'Shift+B', '0', 'a', 'ArrowUp', '4', '.', 'c', '3', 'b', '6', 'a']),
    type(B, ['3', 'e', 'f', 'g', 'a', '4', 'b', '0', '5', 'c', 'd', 'Shift+F', '7', 'e', '4', 'd', 'c']),
]);
await same('both write notes in the same bar', A, B, C);
let w = await written(from);
check('what each typed is in the score, in order and without gaps', w.length === 2 && w.some((x) => x.text === 'cdefg+b0acba' && x.joined) && w.some((x) => x.text === 'efgab0cd+fedc' && x.joined), JSON.stringify(w));
await A.screenshot({ path: path.join(out, `${name} - writing.png`) });

// Back over the last note and write another there; a click puts the cursor elsewhere; Escape stops, and again deselects.
from = live.lastNo(id);
await type(A, ['5', 'ArrowLeft', 'g', 'Escape', 'Escape', 'e']);
await same('going back and writing over a note', A, B, C);
w = await written(from);
check('one note was written, none after Escape twice', w.length === 1 && w[0].text === 'g' && await A.evaluate(() => window.__player.place() === null), JSON.stringify(w));

// At the end of the score, as on desktop: no bar is added, a note that is too long is cut, and the next replaces the last one.
await type(B, ['Escape']);
const lastNotes = pitched.map((n) => ({ ...n, now: where(n) })).filter((n) => n.now.ok), end = lastNotes.findLast((n) => n.bar === Math.max(...lastNotes.map((m) => m.bar)));
const barsBefore = E.bars().bars.length;
from = live.lastNo(id);
await clickNote(B, end);
// all at once: the page must not wait for the engine before it takes the keys as notes
await B.evaluate(() => { for (const k of 'n7cdefg') window.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k === '7' ? 'Digit7' : `Key${k.toUpperCase()}`, bubbles: true })); });
await sleep(1500);
await same('writing at the end of the score', A, B, C);
w = await written(from);
const lastOne = E.notes().find((n) => n.id === applied.at(-1).r.created), left = E.notes().filter((n) => lastOne && n.staff === lastOne.staff && n.voice === lastOne.voice && n.tick > lastOne.tick);
check('no bar is added, and each note replaces the one before', E.bars().bars.length === barsBefore && w.length === 1 && w[0].text === 'cdefg' && lastOne?.type === 'note' && !left.length, `${E.bars().bars.length - barsBefore} ${JSON.stringify([w, lastOne, left])}`);
await type(B, ['ArrowLeft', 'ArrowRight', 'c']);
await same('back to the last note and over it', A, B, C);
follow();
check('and still no bar', E.bars().bars.length === barsBefore && [14, 21, 7].includes(applied.at(-1).tpc) && E.notes().find((n) => n.id === applied.at(-1).r.created)?.tick === lastOne?.tick, JSON.stringify(applied.at(-1)));
await B.screenshot({ path: path.join(out, `${name} - end.png`) });
await type(B, ['Escape']);
check('the shared score keeps its title', (await C.title()).startsWith(name), await C.title());
}

// 7b. Changing notes that are there, by key and by button, while the other window edits the same bar.
const selectedIn = (p) => p.evaluate(() => window.__player.note());
/** Do something to the selection of p, and wait until it shows. */
async function edits(p, what, act, ok) {
    await act();
    const n = await until(what, async () => { const n = await selectedIn(p); return ok(n) && n; }, 5000).catch(() => null);
    check(what, !!n, JSON.stringify(await selectedIn(p)));
    return n ?? selectedIn(p);
}
follow();
const plain = [...Map.groupBy(E.notes().filter((n) => n.type === 'note' && n.voice === 0).map(where)
    .filter((n) => n.ok && !n.grace && n.staffKind === 'notes' && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id), (n) => `${n.staff}/${n.tick}`).values()]
    .filter((l) => l.length === 1).map((l) => l[0]).filter((n) => n.base === '1/4' && n.dots === 0 && n.accidental === 'none');
const two = [...Map.groupBy(plain, (n) => n.bar).values()].find((l) => l.length > 1) ?? plain;
check('there are two plain quarter notes to change', two.length > 1);
if (two.length > 1 && (!PART || ['notes', 'undo', 'lyrics', 'marks'].includes(PART))) {
    const cursorTick = () => A.evaluate(() => window.__player.place()?.place?.tick);
    const writing = () => A.evaluate(() => !!window.__player.place());
    // A quarter note on a normal staff, alone at its place, with room behind it in its bar.
    const fresh = () => {
        follow();
        const all = [...new Map(E.notes().map(where).filter((n) => n.ok).map((n) => [n.id, n])).values()];     // a chord is listed besides its notes
        return all.find((n) => n.type === 'note' && n.staffKind === 'notes' && !n.grace && n.voice === 0 && n.base === '1/4' && n.dots === 0 && n.bar > 1
            && all.filter((m) => m.staff === n.staff && m.tick === n.tick).length === 1 && all.some((m) => m.staff === n.staff && m.bar === n.bar && m.voice === 0 && m.tick >= n.tick + 480)
            && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id);
    };
    if (!PART || PART === 'notes') {
    const a = await clickNote(A, two[0]);
    const other = (async () => {
        const b = await clickNote(B, two.at(-1));
        await edits(B, 'B: = puts a natural', () => B.keyboard.press('='), (n) => n?.accidental === 'natural');
        await edits(B, 'B: = again takes it away', () => B.keyboard.press('='), (n) => n?.accidental !== 'natural');
        return b;
    })();
    await edits(A, 'key 4 makes it an eighth', () => A.keyboard.press('4'), (n) => n?.base === '1/8' && n.dots === 0 && n.pitch === a.pitch && n.tick === a.tick);
    check('the toolbar shows its length', await A.evaluate(() => [...document.querySelectorAll('#lengths button')].findIndex((b) => b.getAttribute('aria-pressed') === 'true')) === 3);
    await edits(A, '. adds a dot', () => A.keyboard.press('.'), (n) => n?.base === '1/8' && n.dots === 1);
    await edits(A, '5 and . at once: a dotted quarter', () => A.evaluate(() => { for (const [key, code] of [['5', 'Digit5'], ['.', 'Period']]) window.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true })); }), (n) => n?.base === '1/4' && n.dots === 1);
    await edits(A, 'and back to a dotted eighth', () => type(A, ['4', '.']), (n) => n?.base === '1/8' && n.dots === 1);
    await other;
    await same('lengths and signs in one bar at once', A, B, C);
    await edits(A, 'the double sharp button', () => A.click('#accidentals button:nth-child(4)'), (n) => n?.accidental === 'sharp2');
    await same('a double sharp', A, B, C);
    await edits(A, 'Ctrl+Alt+2 puts it in voice 2', () => A.keyboard.press('Control+Alt+2'), (n) => n?.voice === 1 && n.type === 'note' && n.tick === a.tick);
    await same('another voice', A, B, C);
    await A.screenshot({ path: path.join(out, `${name} - change.png`) });
    await edits(A, 'and the button back in voice 1', () => A.click('#voices button:nth-child(1)'), (n) => n?.voice === 0 && n.type === 'note' && n.tick === a.tick);
    await same('and back', A, B, C);
    const gone = await edits(A, 'Delete leaves a rest, selected', () => A.keyboard.press('Delete'), (n) => n?.type === 'rest' && n.tick === a.tick);
    await same('a deleted note', A, B, C);
    if (gone?.type === 'rest') await edits(A, 'a rest can be made longer or shorter', () => A.keyboard.press('3'), (n) => n?.type === 'rest' && n.base === '1/16');
    await same('a shorter rest', A, B, C);

    // The sign buttons on a selected note.
    follow();
    // The dotted quarter above may have been written over the note behind it: take one that is still as it was.
    const quiet = plain.map((n) => where(n)).find((n) => n.ok && n.base === '1/4' && n.dots === 0 && n.accidental === 'none' && n.id !== two[0].id);
    if (!where(two.at(-1)).ok) console.log(`     ${name}: the second note was written over: ticks ${two[0].tick} and ${two.at(-1).tick}, now there: ${JSON.stringify(E.notes().map(where).filter((n) => n.ok && n.staff === two[0].staff && n.voice === two[0].voice && n.tick >= two[0].tick && n.tick <= two.at(-1).tick + 480).map((n) => [n.type, n.tick, n.base, n.dots]))}`);
    for (const [i, sign] of [[1, 'sharp'], [2, 'flat'], [3, 'natural']]) {
        await clickNote(A, quiet);
        await edits(A, `the ${sign} button`, () => A.click(`#accidentals button:nth-child(${i})`), (n) => n?.accidental === sign);
    }
    await command(A, '#write');
    await until('A writes', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
    await clickNote(A, quiet);
    // As on desktop, signs are for the next note while writing, also after clicking a note.
    const lit = () => A.evaluate(() => [...document.querySelectorAll('#accidentals button')].map((b) => b.getAttribute('aria-pressed') === 'true').indexOf(true));
    from = live.lastNo(id);
    const quietNow = await selectedIn(A);
    await A.click('#accidentals button:nth-child(1)');
    check('writing: the sharp button lights up and says what it is for', await lit() === 0 && /next note/.test(await A.evaluate(() => document.querySelector('#status').textContent)));
    await A.click('#accidentals button:nth-child(1)');
    check('writing: and again puts it out', await lit() === -1);
    await sleep(300);
    check('writing: the clicked note stays as it was', live.lastNo(id) === from && (await selectedIn(A))?.accidental === quietNow.accidental);
    const start = await cursorTick(), first = await selectedIn(A);
    for (const [key, ok] of [['ArrowRight', (t) => t > start], ['ArrowLeft', (t) => t === start]]) {
        await A.keyboard.press(key);
        const moved = await until(key, async () => ok(await cursorTick()) && (await selectedIn(A))?.tick === await cursorTick(), 5000).catch(() => false);
        check(`writing: ${key} moves the cursor and the selection`, moved, JSON.stringify([start, await cursorTick(), await selectedIn(A)]));
    }
    const back = await selectedIn(A);
    check('writing: and back on the first note', back?.id === first.id, JSON.stringify([first, back]));
    from = live.lastNo(id);
    await type(A, ['5', '+', 'g', '+', 'f', 'd', 'Escape']);
    await same('signs for the next note', A, B, C);
    follow();
    const signs = applied.slice(from).map((c) => [c.type, c.tpc]);
    check('writing: + before a letter makes that one sharp, and only that one', signs.length === 3 && signs.every(([t]) => t === 'addNote') && signs[0][1] === 22 && signs[1][1] === 20 && ![23, 22, 20].includes(signs[2][1]), JSON.stringify(signs));

    // Not writing: the arrows select the next and previous note or rest of the voice, a chord's top note.
    follow();
    const line = (n) => E.notes().map(where).filter((m) => m.ok && !m.grace && m.staff === n.staff && m.voice === n.voice);
    const s0 = await clickNote(A, fresh());
    const ticks = [...new Set(line(s0).map((n) => n.tick))].sort((x, y) => x - y), at0 = ticks.indexOf(s0.tick), path0 = [];
    for (const by of [...Array(12).fill(1), ...Array(14).fill(-1)]) {
        const now = path0.at(-1) ?? at0, to = Math.max(0, Math.min(ticks.length - 1, now + by));
        path0.push(to);
        await A.keyboard.press(by > 0 ? 'ArrowRight' : 'ArrowLeft');
        const top = Math.max(...line(s0).filter((n) => n.tick === ticks[to]).map((n) => n.pitch));
        const n = await until('step', async () => { const n = await selectedIn(A); return n?.tick === ticks[to] && n; }, 3000).catch(() => null);
        const seen = await A.evaluate(() => { const r = document.querySelector('#note').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
        if (!n || !seen || n.staff !== s0.staff || n.voice !== s0.voice || (to !== now && n.type === 'note' && n.pitch !== top)) { check('not writing: the arrows step through the voice', false, JSON.stringify([by, ticks[now], ticks[to], top, seen, await selectedIn(A)])); break; }
        if (path0.length === 26) check('not writing: the arrows step through the voice', true);
    }
    check('and nothing was written', !(await A.evaluate(() => window.__player.place())));

    // Not writing: up changes the note and no more; a letter writes there, as long as the note was, and starts writing.
    const before = await clickNote(A, fresh());
    await edits(A, 'not writing: up changes the note', () => A.keyboard.press('ArrowUp'), (n) => n?.pitch === before.pitch + 1 && n.tick === before.tick);
    check('and does not start writing', !(await writing()));
    await edits(A, 'an eighth, for the next check', () => A.keyboard.press('4'), (n) => n?.base === '1/8' && n.tick === before.tick);
    await edits(A, 'not writing: a letter changes the note and keeps its length', () => type(A, ['g']), (n) => n?.pitch % 12 === 7 && n.base === '1/8' && n.dots === 0 && n.tick === before.tick);
    check('and starts writing, with the cursor behind it', await until('cursor', async () => await writing() && await cursorTick() === before.tick + 240, 5000).catch(() => false), String(await cursorTick()));
    await edits(A, '0 writes a rest and selects it', () => A.keyboard.press('0'), (n) => n?.type === 'rest' && n.base === '1/8' && n.tick === before.tick + 240);
    await A.keyboard.press('Escape');
    check('Escape stops writing', await until('stopped', async () => !(await writing()), 5000).catch(() => false));
    await edits(A, 'not writing: 0 starts writing with a rest', () => A.keyboard.press('0'), (n) => n?.type === 'rest' && n.tick === before.tick + 240);
    check('and is writing', await writing());
    await A.keyboard.press('Escape');
    await same('letters and rests that start writing', A, B, C);

    // The same sign twice: drawn both times, though the second note would have it anyway.
    await clickNote(A, fresh());
    await command(A, '#write');
    await until('A writes', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
    from = live.lastNo(id);
    await type(A, ['4', '+', 'g', '+', 'g', 'Escape']);
    await same('the same sign twice', A, B, C);
    follow();
    const twice = applied.slice(from).filter((c) => c.type === 'addNote').map((c) => where({ id: c.r.created }).accidental);
    check('writing: a typed sign is always drawn', twice.length === 2 && twice.every((a) => a === 'sharp'), JSON.stringify(twice));

    // After typing, the cursor is on the next note: the first arrow to the right selects that one, the second moves both.
    await clickNote(A, fresh());
    await command(A, '#write');
    await until('A writes', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
    const t0 = await cursorTick();
    await type(A, ['3', 'e']);
    const t1 = await until('the cursor goes on', async () => { const t = await cursorTick(); return t > t0 && (await selectedIn(A))?.tick === t0 && t; }, 5000).catch(() => 0);
    check('writing: after typing, the selection stays on the new note', t1 > t0);
    for (const [what, key, ok] of [['the first arrow brings the selection to the cursor', 'ArrowRight', (t) => t === t1], ['the second moves both', 'ArrowRight', (t) => t > t1], ['and back', 'ArrowLeft', (t) => t === t1]]) {
        await A.keyboard.press(key);
        const good = await until(what, async () => ok(await cursorTick()) && (await selectedIn(A))?.tick === await cursorTick(), 5000).catch(() => false);
        check(`writing: ${what}`, good, JSON.stringify([t0, t1, await cursorTick(), await selectedIn(A)]));
    }
    await type(A, ['f']);
    await until('typed again', async () => (await cursorTick()) > t1 && (await selectedIn(A))?.tick === t1, 5000).catch(() => check('writing: the next letter goes where the cursor is', false));
    await A.keyboard.press('ArrowLeft');
    check('writing: an arrow to the left goes to the new note', await until('left', async () => await cursorTick() === t1 && (await selectedIn(A))?.tick === t1, 5000).catch(() => false));
    await A.keyboard.press('Escape');
    await same('arrows after typing', A, B, C);

    }
    if (!PART || PART === 'marks') {
    // Articulations and dynamics, on a note, on a range and while writing.
    follow();
    const info = (n) => { follow(); return JSON.parse(E.s.noteInfo(n)); };
    const has = (n) => String(info(n).marks), pressed = (p) => p.evaluate(() => [...document.querySelectorAll('#marks button[aria-pressed=true]')].map((b) => b.getAttribute('aria-label')).join());
    const free = E.notes().filter((n) => n.type === 'note' && n.voice === 0).map(where).filter((n) => n.ok && !n.grace && !n.marks.length && !n.dynamic && n.base !== '1/64' && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id);
    const one = free[0], two = free.find((n) => n.tick !== one.tick && n.bar <= one.bar + 3);
    check('notes without marks', !!one && !!two);
    // two people mark one note at the same moment: both marks stay
    await clickNote(A, one); await clickNote(B, one);
    await Promise.all([A.keyboard.press('Shift+S'), B.keyboard.press('Shift+V')]);
    await same('two marks on one note at once', A, B, C);
    check('both are there', has(one.id) === 'staccato,accent', has(one.id));
    check('the buttons show them', await until('buttons', async () => await pressed(A) === 'accent,staccato', 5000).catch(() => false), await pressed(A));
    await A.click('#marks button[aria-label=marcato]');
    await same('a marcato takes the place of the accent', A, B, C);
    check('accent gone', has(one.id) === 'staccato,marcato', has(one.id));
    await A.keyboard.press('Control+z');
    await same('undone', A, B, C);
    check('accent back', has(one.id) === 'staccato,accent', has(one.id));
    await A.keyboard.press('Shift+S');
    await same('staccato off', A, B, C);
    check('only the accent left', has(one.id) === 'accent', has(one.id));
    // dynamics: typed, clicked, changed, removed
    await A.keyboard.press('Control+d'); await A.keyboard.type('mf');
    await A.screenshot({ path: path.join(out, `${name} - marks.png`) });
    await A.keyboard.press('Enter');
    await same('mf typed', A, B, C);
    check('the note has it', info(one.id).dynamic === 'mf', JSON.stringify(info(one.id)));
    const picks = async (p, text) => { await p.click('#dynamics'); await p.click(`#dynamic-list button[data-text="${text}"]`); };
    await picks(A, 'ff');
    await same('changed to ff', A, B, C);
    check('it is ff now', info(one.id).dynamic === 'ff', JSON.stringify(info(one.id)));
    await A.keyboard.press('Control+d'); await A.keyboard.press('Escape');
    check('Escape closes the list and keeps the note', await A.evaluate(() => document.querySelector('#dynamic-menu').hidden && !!window.__player.note()));
    await picks(A, '');
    await same('removed', A, B, C);
    check('no dynamic', !info(one.id).dynamic, JSON.stringify(info(one.id)));
    // two dynamics on one note at the same moment: the later edit at the server counts, for everyone
    const dynamics = () => { follow(); return (E.xml().match(/<Dynamic>/g) ?? []).length; }, none = dynamics();
    const dynamicEdits = (since) => { follow(); return live.editsSince(id, since).filter((c) => c.type === 'setDynamic'); };
    await clickNote(A, one); await clickNote(B, one);
    let since = live.lastNo(id);
    await A.keyboard.press('Control+d'); await A.keyboard.type('ff'); await B.keyboard.press('Control+d'); await B.keyboard.type('pp');
    await Promise.all([A.keyboard.press('Enter'), B.keyboard.press('Enter')]);
    await same('two dynamics on one note at once', A, B, C);
    let made2 = dynamicEdits(since);
    check('the later one counts', made2.length === 2 && made2[0].text !== made2[1].text && info(one.id).dynamic === made2[1].text, JSON.stringify([made2, info(one.id).dynamic]));
    const added = dynamics() - none;       // one, or two if the instrument has its own part
    check('there is one dynamic, not two', added === (E.xml().match(/<Dynamic>(?:(?!<\/Dynamic>)[\s\S])*?<subtype>(pp|ff)<\/subtype>/g) ?? []).length && [1, 2].includes(added), String(added));
    await picks(A, ''); await same('cleared', A, B, C);
    // A writes p, B makes it mf. The undo of A must not take the p away from under B: the undo of B brings it back.
    const says = (p) => p.evaluate(() => document.querySelector('#toast:not([hidden]).bad')?.textContent ?? '');
    await clickNote(A, one); await clickNote(B, one);
    await picks(A, 'p'); await same('p by A', A, B, C);
    await picks(B, 'mf'); await same('mf by B', A, B, C);
    since = live.lastNo(id);
    await A.keyboard.press('Control+z');
    check('the undo of A is refused, with a message', !!await until('refused', async () => /Can't undo: ./.test(await says(A)), 8000).catch(() => false), await says(A));
    await A.screenshot({ path: path.join(root, 'build/live', `${name} - refused.png`) });
    await same('A undid nothing', A, B, C);
    check('still mf', info(one.id).dynamic === 'mf' && live.lastNo(id) === since, JSON.stringify(info(one.id)));
    await B.keyboard.press('Control+z');
    await until('the undo of B', () => live.lastNo(id) > since, 8000).catch(() => {});
    await same('B undid the mf', A, B, C);
    check('the p of A is back', info(one.id).dynamic === 'p', JSON.stringify(info(one.id)));
    // B adds marks offline while A marks the same note
    await B.evaluate(() => document.querySelector('#offline').click());
    await until('B offline', async () => (await status(B)).state === 'offline', 8000);
    since = live.lastNo(id);
    await picks(B, 'mp'); await B.keyboard.press('Shift+S'); await picks(A, 'f');
    await until('the edit of A', () => dynamicEdits(since).length === 1, 8000);
    check('B waits with two edits', (await status(B)).pending === 2, JSON.stringify(await status(B)));
    await B.evaluate(() => document.querySelector('#offline').click());
    await same('B marked offline and came back', A, B, C);
    check('both edits of B arrived, over the one of A', info(one.id).dynamic === 'mp' && info(one.id).marks.includes('staccato') && dynamics() - none === added, JSON.stringify(info(one.id)));
    await picks(A, ''); await A.keyboard.press('Shift+S');
    await same('cleared', A, B, C);
    // a range
    await clickNote(A, one);
    await A.keyboard.press('Control+Shift+ArrowRight');
    const r = await until('a range', () => A.evaluate(() => window.__player.range()), 8000);
    await A.keyboard.press('Shift+N');
    await same('tenuto on a range', A, B, C);
    const m = () => { follow(); return JSON.parse(E.s.markInfo(r.a, r.b)); };
    check('on every note of it', m().chords > 0 && m().marks.includes('tenuto'), JSON.stringify(m()));
    await A.keyboard.press('Shift+N');
    await same('and off again', A, B, C);
    check('all off', !m().marks.includes('tenuto'), JSON.stringify(m()));
    // while writing: they stay on for the notes to come
    await A.keyboard.press('Escape');
    await clickNote(A, two);
    const from = live.lastNo(id);
    await A.keyboard.press('n');
    await A.keyboard.press('Shift+S');
    await type(A, ['c', 'd']);
    await A.keyboard.press('Shift+S');
    await type(A, ['e']);
    await A.keyboard.press('Control+d'); await A.keyboard.type('p'); await A.keyboard.press('Enter');
    await type(A, ['Escape']);
    await same('written with marks', A, B, C);
    follow();
    const wrote = applied.slice(-(live.lastNo(id) - from)).filter((c) => c.type === 'addNote' && c.r.created).map((c) => info(c.r.created));
    check('two with a dot, one without, and a p', wrote.length === 3 && wrote.map((n) => String(n.marks)).join('/') === 'staccato/staccato/' && wrote[2].dynamic === 'p', JSON.stringify(wrote));
    }
    if (!PART || PART === 'lyrics') {
    // Lyrics: typed as fast as it goes, by two people on the same notes.
    follow();
    const at = (n, verse = 0, by = 0) => JSON.parse(E.s.lyricInfo(n, verse, by));
    const rowFrom = (n, count) => { const l = [at(n)]; while (l.length < count) { const x = at(l.at(-1).ids[0], 0, 1); if (!x.ok) return null; l.push(x); } return l.map((x) => x.ids[0]); };
    const one = E.notes().filter((n) => n.type === 'note' && n.voice === 0).map(where).filter((n) => n.ok && !n.grace && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id)
        .find((n) => rowFrom(n.id, 9));
    check('nine notes to write under', !!one);
    const row = rowFrom(one.id, 9), texts = (verse = 0) => { follow(); return row.map((n) => at(n, verse).text); };
    const field = (p) => p.evaluate(() => window.__player.lyric());
    const ready = (p) => until(`${p.who}: the field is ready`, async () => (await field(p))?.ready, 10000)
        .catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify([await field(p), await p.evaluate(() => [document.querySelector('#status').textContent, document.activeElement?.id, document.hasFocus()]), errors, live.editsSince(id, 0).slice(-8)])}`); });
    const closed = (p) => until(`${p.who}: the field is closed`, async () => !(await field(p)), 10000);
    const old = texts(), old2 = texts(1), before = live.lastNo(id);
    await clickNote(A, one); await clickNote(B, one);
    await Promise.all([
        (async () => { await A.keyboard.press('Control+l'); await A.keyboard.type('Hap-py birth-day to '); await ready(A); await A.screenshot({ path: path.join(out, `${name} - lyrics.png`) }); await A.keyboard.type('you'); await A.keyboard.press('Escape'); })(),
        (async () => { await B.keyboard.press('Control+l'); await B.keyboard.press('Enter'); await B.keyboard.type('one two '); await ready(B); await B.keyboard.press('Escape'); })(),
    ]);
    await same('two verses typed at once', A, B, C);
    check('every syllable at its note', JSON.stringify(texts().slice(0, 6)) === JSON.stringify(['Hap', 'py', 'birth', 'day', 'to', 'you']), JSON.stringify(texts()));
    check('and the second verse', JSON.stringify(texts(1)) === JSON.stringify(['one', 'two', ...old2.slice(2)]), JSON.stringify(texts(1)));
    follow();
    check('nothing else was written', applied.slice(-(live.lastNo(id) - before)).every((c) => c.type === 'setLyric'), JSON.stringify(applied.slice(-9).map((c) => c.type)));
    check('the field closes on its note', !(await field(A)) && at((await selectedIn(A)).id).tick === at(row[5]).tick);
    const beforeUndo = live.lastNo(id);
    await A.keyboard.press('Control+z');
    await until('the undo is numbered', () => live.lastNo(id) > beforeUndo, 10000);
    await same('one syllable undone', A, B, C);
    check('it is as before', texts()[5] === old[5] && texts()[4] === 'to', JSON.stringify(texts()));
    // held, and a sign as text
    await clickNote(A, one);
    await A.keyboard.press('Control+l'); await ready(A);
    check('the field shows what is there', (await field(A)).value === 'Hap', JSON.stringify(await field(A)));
    await A.keyboard.type('ooh__');
    await A.keyboard.type('a'); await A.keyboard.press('Control+Space'); await A.keyboard.type('b');
    // B changes the syllable that A has open
    await A.keyboard.press('Escape'); await closed(A);
    await same('a held syllable', A, B, C);
    check('held up to the third note', JSON.stringify(texts().slice(0, 3)) === JSON.stringify(['ooh', 'py', 'a b']), JSON.stringify(texts()));
    await clickNote(A, one); await A.keyboard.press('Control+l'); await ready(A);
    await clickNote(B, one); await B.keyboard.press('Control+l'); await ready(B); await B.keyboard.type('aah'); await B.keyboard.press('Escape');
    check('a change by B shows in the open field of A', await until('shown', async () => (await field(A))?.value === 'aah', 8000).catch(() => false), JSON.stringify(await field(A)));
    await A.keyboard.press('Backspace'); await A.keyboard.press('Escape'); await closed(A);
    await same('a syllable deleted', A, B, C);
    check('it is gone', texts()[0] === '', JSON.stringify(texts()));
    // several words at once
    await clickNote(A, one); await A.keyboard.press('Control+l'); await ready(A);
    await A.evaluate(() => { const d = new DataTransfer(); d.setData('text', 'Twin-kle twin-kle\nlit-tle star'); document.querySelector('#lyric').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); });
    await ready(A); await A.keyboard.press('Escape'); await closed(A);
    await same('pasted lyrics', A, B, C);
    check('one syllable per note', JSON.stringify(texts().slice(0, 7)) === JSON.stringify(['Twin', 'kle', 'twin', 'kle', 'lit', 'tle', 'star']), JSON.stringify(texts()));
    // Backspace: through the syllable, its hyphen, and on into the one before, as fast as it goes
    await clickNote(A, { id: at(row[3]).ids[1] }); await A.keyboard.press('Control+l'); await ready(A);
    const cover = await A.evaluate(() => { const f = document.querySelector('#lyric'), l = window.__player.lyric().at, c = document.querySelectorAll('#pages canvas')[l.page].getBoundingClientRect(), k = c.height / window.__pageH(l.page), b = f.getBoundingClientRect();
        return { size: parseFloat(getComputedStyle(f).fontSize) / (l.points * 1200 / 72 * k), in: b.left <= c.left + (l.x - l.w / 2) * k && b.right >= c.left + (l.x + l.w / 2) * k && b.top <= c.top + l.y * k && b.bottom >= c.top + (l.y + l.h) * k }; });
    check('the field covers the syllable, in its size', cover.in && Math.abs(cover.size - 1) < 0.02, JSON.stringify(cover));
    await A.screenshot({ path: path.join(out, `${name} - lyrics field.png`) });
    for (let i = 0; i < 4; i++) await A.keyboard.press('Backspace');       // "kle" (selected), the hyphen, then "in"
    await A.keyboard.type('o ');
    await ready(A); await A.keyboard.press('Escape'); await closed(A);
    await same('Backspace over two syllables', A, B, C);
    const word = texts().slice(0, 5);
    check('the first is gone, the second is changed', JSON.stringify(word) === JSON.stringify(['Twin', 'kle', 'two', '', 'lit']), JSON.stringify(word));
    // stopping after a hyphen: it goes away again
    await clickNote(A, { id: at(row[2]).ids[1] }); await A.keyboard.press('Control+l'); await ready(A); await A.keyboard.press('Backspace'); await A.keyboard.press('Escape'); await closed(A);
    await clickNote(A, { id: at(row[4]).ids[1] }); await A.keyboard.press('Control+l'); await ready(A); await A.keyboard.press('Backspace'); await A.keyboard.press('Escape'); await closed(A);
    await clickNote(A, { id: at(row[2]).ids[1] }); await A.keyboard.press('Control+l'); await ready(A); await A.keyboard.type('won-'); await ready(A);
    await same('a hyphen with nothing behind it yet', A, B, C);
    follow();
    const syllable = () => { const x = /<Lyrics>(?:(?!<\/Lyrics>)[\s\S])*?<text>won<\/text>[\s\S]*?<\/Lyrics>/.exec(E.xml())?.[0] ?? ''; return /<syllabic>(.*?)</.exec(x)?.[1] ?? (x ? 'single' : 'gone'); };
    if (!at(row[3]).text && at(row[5]).text !== 'won') check('it is stored', ['begin', 'middle'].includes(syllable()), syllable());
    await A.screenshot({ path: path.join(out, `${name} - hyphen.png`) });
    const hyphenNo = live.lastNo(id); await A.keyboard.press('Escape'); await closed(A);
    await until('the hyphen goes', () => live.lastNo(id) > hyphenNo, 5000).catch(() => {});      // an edit of its own, sent a moment later
    await same('and stopped there', A, B, C);
    follow();
    check('no hyphen left', ['single', 'end'].includes(syllable()), syllable());
    // two people type the same syllable at the same moment: the later edit at the server counts, for everyone
    await clickNote(A, one); await clickNote(B, one);
    await A.keyboard.press('Control+l'); await B.keyboard.press('Control+l'); await ready(A); await ready(B);
    let since = live.lastNo(id);
    await A.keyboard.type('mine'); await B.keyboard.type('yours');
    await Promise.all([A.keyboard.press('Escape'), B.keyboard.press('Escape')]);
    await closed(A); await closed(B);
    await same('the same syllable typed by two', A, B, C);
    const both = live.editsSince(id, since).filter((c) => c.type === 'setLyric');
    check('the later one counts', both.length === 2 && both[0].text !== both[1].text && texts()[0] === both[1].text, JSON.stringify([both, texts()[0]]));
    // B types offline while A types under the same notes
    await B.evaluate(() => document.querySelector('#offline').click());
    await until('B offline', async () => (await status(B)).state === 'offline', 8000);
    since = live.lastNo(id);
    await clickNote(B, one); await B.keyboard.press('Control+l'); await ready(B); await B.keyboard.type('off-line '); await ready(B); await B.keyboard.press('Escape'); await closed(B);
    await A.keyboard.press('Control+l'); await ready(A); await A.keyboard.type('here we '); await ready(A); await A.keyboard.type('go'); await A.keyboard.press('Escape'); await closed(A);
    await until('the edits of A', () => live.lastNo(id) >= since + 3, 8000);
    check('B waits with its syllables', (await status(B)).pending >= 2, JSON.stringify(await status(B)));
    await B.evaluate(() => document.querySelector('#offline').click());
    await same('B typed offline and came back', A, B, C);
    check('the syllables of B, and what A typed behind them', JSON.stringify(texts().slice(0, 3)) === JSON.stringify(['off', 'line', 'go']), JSON.stringify(texts()));
    await clickNote(A, one); await A.keyboard.press('Control+l'); await ready(A); await A.keyboard.type('Twin'); await A.keyboard.press('Escape'); await closed(A);
    await same('typed over', A, B, C);
    // a double click on a syllable
    const l = at(row[0]);
    const spot = await A.evaluate((l) => { const c = document.querySelectorAll('#pages canvas')[l.page], k = parseFloat(c.style.height) / window.__pageH(l.page); document.querySelector('#score').scrollBy(0, c.getBoundingClientRect().top + l.y * k - 450); const q = c.getBoundingClientRect(); return { x: q.left + l.x * k, y: q.top + (l.y + l.h / 2) * k }; }, l);
    await A.mouse.dblclick(spot.x, spot.y);
    check('a double click opens it', await until('open', async () => (await field(A))?.ready && (await field(A)).value === 'Twin', 8000).catch(() => false), JSON.stringify(await field(A)));
    await A.keyboard.press('Escape'); await closed(A);
    const made = live.made(id), people = new Set(made.map((m) => m.who));
    check('every edit has its time and person', made.length > 0 && made.every((m) => m.who && Math.abs(Date.now() - Date.parse(m.at)) < 600000) && people.size >= 2 && people.size <= 3, JSON.stringify(made.slice(0, 2)));
    }
    if (!PART || PART === 'undo') {
    // Ties: T on a note, on a range, and while writing.
    follow();
    const tiedIn = (n) => { follow(); return !!E.notes().find((x) => x.id === n.id)?.tied; };
    const tie1 = await clickNote(A, fresh());
    if (!tie1.tied) {
        await edits(A, 'T ties the note', () => A.keyboard.press('t'), (n) => n?.type === 'note' && n.pitch === tie1.pitch);
        await same('a tie', A, B, C);
        check('it is tied', tiedIn(tie1));
        await A.keyboard.press('Control+z');
        await until('untied', async () => !tiedIn(tie1), 8000).catch(() => {});
        await same('a tie undone', A, B, C);
        check('and no longer', !tiedIn(tie1));
    }
    const tie2 = await clickNote(A, fresh());
    await type(A, ['n', '5', 'c', 't', 't', 'Escape']);     // the voice of the note, quarters
    await same('a note written with two ties', A, B, C);
    follow();
    const chain = E.notes().filter((n) => n.type === 'note' && n.staff === tie2.staff && n.voice === tie2.voice && n.tick >= tie2.tick && n.tick < tie2.tick + 1440);
    check('one note three quarters long', new Set(chain.map((n) => n.pitch)).size === 1 && chain.slice(0, -1).every((n) => n.tied) && chain.at(-1).tick + chain.at(-1).length.split('/').reduce((x, y) => x * 1920 / y) === tie2.tick + 1440, JSON.stringify(chain.map((n) => [n.tick - tie2.tick, n.length, n.pitch, n.tied])));
    const tie3 = await clickNote(A, chain[0]);
    check('the button shows it', tie3.tied && await A.evaluate(() => document.querySelector('#tie').getAttribute('aria-pressed') === 'true'));
    await edits(A, 'T again takes the tie away', () => A.click('#tie'), (n) => n?.id === tie3.id && !n.tied);
    await same('ties taken away', A, B, C);
    // a range: ties where there are none yet, then takes all away
    await A.keyboard.press('Shift+ArrowRight');
    const some = await until('a range', () => A.evaluate(() => window.__player.range()), 5000).catch(() => null);
    const tiedNow = () => { follow(); const l = E.notes(); return chain.slice(0, -1).map((n) => !!l.find((x) => x.id === n.id)?.tied); };
    const sent = async () => { const was = live.lastNo(id); await A.keyboard.press('t'); await until('the edit to arrive', () => live.lastNo(id) > was, 10000).catch(() => check('the edit arrived', false)); };
    await sent();
    await same('T on a range', A, B, C);
    check('ties its notes', !!some && tiedNow()[0], JSON.stringify([some, tiedNow()]));
    await sent();
    await same('and again', A, B, C);
    check('takes them away', !tiedNow()[0], JSON.stringify(tiedNow()));
    await A.keyboard.press('Escape');

    // Undo and redo: only one's own edits, also after somebody else's.
    follow();
    const u1 = await clickNote(A, fresh()), can = (p) => p.evaluate(() => ['undo', 'redo'].map((i) => !document.getElementById(i).disabled));
    await edits(A, 'a note to undo', () => A.keyboard.press('ArrowUp'), (n) => n?.pitch === u1.pitch + 1);
    await same('before undo', A, B, C);
    const u2 = await clickNote(B, E.notes().filter((n) => n.type === 'note').map(where).filter((n) => n.ok && n.staffKind === 'notes' && !n.grace && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id).findLast((n) => n.id !== u1.id && n.tick !== u1.tick));
    await edits(B, 'B edits after that', () => B.keyboard.press('ArrowUp'), (n) => n?.pitch === u2.pitch + 1);
    await same('B edited after that', A, B, C);
    await edits(A, 'Ctrl+Z takes back our own edit and selects it', () => A.keyboard.press('Control+z'), (n) => n?.id === u1.id && n.pitch === u1.pitch);
    check("and not B's", (await selectedIn(B))?.pitch === u2.pitch + 1);
    check('redo is possible now', (await can(A))[1]);
    await same('undo', A, B, C);
    await edits(A, 'Ctrl+Shift+Z puts it back', () => A.keyboard.press('Control+Shift+Z'), (n) => n?.id === u1.id && n.pitch === u1.pitch + 1);
    await edits(A, 'the Undo button', () => command(A, '#undo'), (n) => n?.id === u1.id && n.pitch === u1.pitch);
    await edits(A, 'Ctrl+Y puts it back too', () => A.keyboard.press('Control+y'), (n) => n?.id === u1.id && n.pitch === u1.pitch + 1);
    await same('redo', A, B, C);
    // while writing, the cursor goes back too
    const u3 = await clickNote(A, fresh());
    await type(A, ['a', '0']);
    await until('two written', async () => (await cursorTick()) > u3.tick + 480, 5000).catch(() => check('two written', false));
    await A.keyboard.press('Control+z');
    check('writing: undo takes the cursor back', await until('back', async () => await cursorTick() === u3.tick + 480, 5000).catch(() => false), String([u3.tick, await cursorTick()]));
    await A.keyboard.press('Control+z');
    check('writing: and once more', await until('back', async () => await cursorTick() === u3.tick && (await selectedIn(A))?.pitch === u3.pitch, 5000).catch(() => false), String([u3.tick, await cursorTick()]));
    await A.keyboard.press('Control+y');
    check('writing: redo takes it forward', await until('forward', async () => await cursorTick() === u3.tick + 480, 5000).catch(() => false), String([u3.tick, await cursorTick()]));
    await A.keyboard.press('Escape');
    await same('undo while writing', A, B, C);
    // B builds on an edit of A's: A can't take it away
    const u4 = await clickNote(A, fresh());
    await edits(A, 'a shorter note leaves a rest', () => A.keyboard.press('3'), (n) => n?.base === '1/16');
    await same('a rest to write in', A, B, C);
    follow();
    const gap = E.notes().filter((n) => n.type === 'rest' && n.staff === u4.staff && n.voice === 0 && n.tick > u4.tick && n.tick < u4.tick + 480).map(where)
        .find((n) => n.ok && JSON.parse(E.s.noteAt(n.page, n.x + n.w / 2, n.y + n.h / 2)).id === n.id);
    if (gap) {
        const at = await clickNote(B, gap);
        if (at.id === gap.id) {
            await type(B, ['g', 'Escape']);
            await same('B wrote into it', A, B, C);
            const no = live.lastNo(id);
            await A.keyboard.press('Control+z');
            check("an undo that would lose B's note is refused, with a message", await until('refused', () => A.evaluate(() => /Can't undo: ./.test(document.querySelector('#toast:not([hidden]).bad')?.textContent ?? '')), 5000).catch(() => false) && live.lastNo(id) === no);
            await same('nothing changed', A, B, C);
        }
    }
    const late = await open('D', link);
    await online(late);
    await same('someone who joins after undos has the same score', A, B, C, late);
    await late.close();
    await until('D left', async () => (await status(A)).people === 3);

    // Writing in voice 2, with a sharp for one note.
    from = live.lastNo(id);
    follow();
    const spot = E.notes().filter((n) => n.type === 'note' && n.voice === 0 && n.staff === two.at(-1).staff && n.tick > two.at(-1).tick).map(where)
        .find((n) => n.ok && !n.grace && !E.notes().some((m) => m.voice > 0 && m.staff === n.staff && m.measure === n.bar - 1));
    if (spot) {
        await clickNote(A, spot);
        await A.keyboard.press('n');
        await until('A writes', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
        await A.keyboard.press('Control+Alt+2');
        await until('voice 2', () => A.evaluate(() => window.__player.place()?.place?.track % 4 === 1), 5000).catch(() => check('the cursor goes to voice 2', false));
        await type(A, ['3', '+', 'c', 'd', 'Escape']);
        await same('writing in voice 2', A, B, C);
        follow();
        const wrote = applied.slice(from).filter((c) => c.type === 'addNote').map((c) => ({ tpc: c.tpc, ...where({ id: c.r.created }) }));
        check('a c sharp and a d in voice 2', wrote.length === 2 && wrote.every((n) => n.voice === 1 && n.staff === spot.staff) && wrote[0].tick === spot.tick && wrote[1].tick === spot.tick + 120
            && wrote[0].tpc === 21 && LETTERS[(wrote[1].tpc - 13 + 70) % 7] === 'd', JSON.stringify(wrote));
        await A.screenshot({ path: path.join(out, `${name} - voice 2.png`) });
    }
    }
}

// 7c.
if (!PART || PART === 'ranges' || PART === 'bars') {
    // Ranges: select, copy, paste, cut and delete, while the other window goes on.
    const does = async (act) => { const was = live.lastNo(id); await act(); await until('the edit to arrive', () => live.lastNo(id) > was, 10000).catch(() => check('the edit arrived', false)); };
    const rangeIn = (p) => p.evaluate(() => window.__player.range());
    const untilRange = async (p, what, ok) => check(what, !!await until(what, async () => ok(await rangeIn(p)), 10000).catch(() => false), JSON.stringify([await rangeIn(p), await p.evaluate(() => document.querySelector('#status').textContent)]).slice(0, 400));
    const music = (staff, tick, ticks) => { follow(); return JSON.stringify(E.notes().filter((n) => n.type === 'note' && n.voice === 0 && n.staff === staff && n.tick >= tick && n.tick < tick + ticks).map((n) => [n.tick - tick, n.pitch, n.length])); };
    const barsNow = () => { follow(); return E.bars().bars; }, ticksOf = (bar) => barsNow()[bar - 1][2].split('/').reduce((a, b) => a * 1920 / b);
    follow();
    // a bar with notes in it and a later one just as long
    const from1 = pitched.map(where).find((n) => n.ok && n.voice === 0 && !n.grace && n.bar + 2 < barsNow().length && ticksOf(n.bar) === ticksOf(n.bar + 2) && ticksOf(n.bar) === ticksOf(n.bar + 1));
    if (from1) {
        const T = ticksOf(from1.bar), start = barsNow()[from1.bar - 1][1];
        if (PART !== 'bars') {
        const s1 = await clickNote(A, from1);
        await A.keyboard.press('Shift+ArrowRight');
        await untilRange(A, 'Shift+right selects a range', (r) => r?.bars[0] === s1.bar);
        await A.keyboard.press('Escape');
        await until('nothing selected', async () => !await rangeIn(A));
        // a whole bar: back to its first note, then to its end
        await clickNote(A, from1);
        const first = JSON.parse(E.s.barRange(start, from1.staff));
        await clickNote(A, { id: first.a });
        await A.keyboard.press('Control+Shift+ArrowRight');
        await untilRange(A, 'Ctrl+Shift+right selects to the end of the bar', (r) => r?.tick === start && r.length === first.length && r.staves === 1);
        const boxes = await A.evaluate(() => document.querySelectorAll('.range').length);
        check('and it is drawn', boxes === 1, String(boxes));
        await A.screenshot({ path: path.join(root, 'build/live', `${name} - range.png`) });
        const want = music(from1.staff, start, T);
        await A.keyboard.press('Control+c');
        await until('copied', () => A.evaluate(() => /^Copied$/.test(document.querySelector('#status').textContent)), 5000).catch(() => check('copied', false));
        // B changes a note of the copied bar at the same time: the copy stays as it was
        await clickNote(B, from1);
        const later = () => { follow(); return { id: JSON.parse(E.s.barRange(start + 2 * T, from1.staff)).a }; };
        await clickNote(A, later());
        const old = music(from1.staff, start + 2 * T, T);
        const both = live.lastNo(id) + 2;
        await Promise.all([A.keyboard.press('Control+v'), B.keyboard.press('ArrowDown')]);
        await until('both edits', () => live.lastNo(id) >= both, 10000).catch(() => check('both edits arrived', false));
        await untilRange(A, 'the pasted bar is selected', (r) => r?.tick === start + 2 * T && r.length === first.length);
        await same('a paste while the other edits', A, B, C);
        check('the pasted bar has the copied notes', music(from1.staff, start + 2 * T, T) === want, `${want}\n${music(from1.staff, start + 2 * T, T)}`);
        await does(() => A.keyboard.press('Control+z'));
        await same('paste undone', A, B, C);
        check('and the old notes are back', music(from1.staff, start + 2 * T, T) === old, `${old}\n${music(from1.staff, start + 2 * T, T)}`);
        await does(() => A.keyboard.press('Control+y'));
        await untilRange(A, 'redo selects it again', (r) => r?.tick === start + 2 * T);
        // cut it, twice as wide, and paste it in the other window: the clipboard belongs to the browser, not the window
        await does(() => A.keyboard.press('Control+x'));
        await same('a cut', A, B, C);
        check('the bar is empty', music(from1.staff, start + 2 * T, T) === '[]', music(from1.staff, start + 2 * T, T));
        await untilRange(A, 'and still selected', (r) => r?.tick === start + 2 * T);
        await does(() => A.keyboard.press('Control+v'));              // at once, without the selection being clicked again
        await same('pasted back', A, B, C);
        check('it is back', music(from1.staff, start + 2 * T, T) === want, music(from1.staff, start + 2 * T, T));
        // Shift+click over staves and bars, then Delete, undo and redo
        await clickNote(A, later());
        const other = pitched.map(where).find((n) => n.ok && n.bar === from1.bar && n.staff !== from1.staff && n.voice === 0) ?? where({ id: first.a });
        await A.keyboard.down('Shift');
        const p2 = await A.evaluate((n) => { const c = document.querySelectorAll('#pages canvas')[n.page], k = (c.getBoundingClientRect().width / c.clientWidth) * parseFloat(c.style.height) / window.__pageH(n.page); let q = c.getBoundingClientRect(); document.querySelector('#score').scrollBy(0, q.top + n.y * k - 450); q = c.getBoundingClientRect(); return { x: q.left + (n.x + n.w / 2) * k, y: q.top + (n.y + n.h / 2) * k }; }, other);
        await A.mouse.click(p2.x, p2.y);
        await A.keyboard.up('Shift');
        await untilRange(A, 'Shift+click selects over bars and staves', (r) => r && r.bars[0] === other.bar && r.bars[1] === from1.bar + 2 && r.staves === Math.abs(other.staff - from1.staff) + 1);
        await does(() => A.keyboard.press('Delete'));
        await same('a deleted range', A, B, C);
        check('nothing is left in it', music(from1.staff, start + T, T) === '[]', music(from1.staff, start + T, T));
        await does(() => command(A, '#undo'));
        await same('its undo', A, B, C);
        check('and everything is back', music(from1.staff, start + 2 * T, T) === want);
        // a delete that can't be undone, because somebody wrote there: its music can be copied from a popup
        await clickNote(A, later());
        await A.keyboard.press('Control+Shift+ArrowRight');
        await untilRange(A, 'the bar again', (r) => r?.tick === start + 2 * T && r.length === first.length);
        await A.evaluate(() => localStorage.clear());
        await does(() => A.keyboard.press('Delete'));
        await same('deleted, to be undone', A, B, C);
        await clickNote(B, later());
        await does(() => type(B, ['g', 'Escape']));
        await same('B wrote there', A, B, C);
        const theirs = music(from1.staff, start + 2 * T, T), numbered = live.lastNo(id);
        await A.keyboard.press('Control+z');
        check('a popup says that it cannot be undone', await until('popup', () => A.evaluate(() => document.querySelector('#lost').open), 8000).catch(() => false));
        await A.screenshot({ path: path.join(root, 'build/live', `${name} - popup.png`) });
        await A.click('#lost-copy');
        const told = await A.evaluate(() => [document.querySelector('#lost').open, document.querySelector('#toast').matches('[hidden], .bad'), document.querySelector('#toast').textContent, !!localStorage.length]);
        check('its music is copied, and we are told', !told[0] && !told[1] && told[2] === 'Copied to clipboard' && told[3], JSON.stringify(told));
        check("B's note is still there", live.lastNo(id) === numbered && theirs !== '[]' && music(from1.staff, start + 2 * T, T) === theirs);
        const free = { id: JSON.parse(E.s.barRange(start + T, from1.staff)).a };
        await clickNote(A, free);
        await does(() => A.keyboard.press('Control+v'));
        await same('pasted somewhere else', A, B, C);
        check('it is all there', music(from1.staff, start + T, T) === want && music(from1.staff, start + 2 * T, T) === theirs, music(from1.staff, start + T, T));
        // past the end: bars are added
        const count = barsNow().length, lastBar = JSON.parse(E.s.barRange(barsNow()[count - 1][1], from1.staff));
        await clickNote(A, { id: first.a });
        await A.keyboard.press('Control+Shift+ArrowRight');
        await A.keyboard.press('Control+Shift+ArrowRight');
        await untilRange(A, 'two bars', (r) => r?.bars[1] === from1.bar + 1);
        await A.keyboard.press('Control+c');
        await clickNote(A, { id: lastBar.a });
        await does(() => A.keyboard.press('Control+v'));
        await until('a longer score', () => { follow(); return barsNow().length > count; }, 10000).catch(() => check('bars were added for the paste', false));
        await untilRange(A, 'pasted over the end', (r) => r?.bars[0] === count && r.bars[1] >= count + 1);
        await same('a paste that needed new bars', A, B, C);
        const grown = barsNow().length;
        await does(() => A.keyboard.press('Control+z'));
        await same('undone, with the bars it added', A, B, C);
        check('one undo takes the bars away too', grown > count && barsNow().length === count, `${count} ${grown} ${barsNow().length}`);
        await does(() => A.keyboard.press('Control+y'));
        await same('and redone', A, B, C);
        check('one redo brings them back', barsNow().length === grown);
        // everything, copied in A and not pasted
        await A.keyboard.press('Control+a');
        await untilRange(A, 'Ctrl+A selects all', (r) => r?.bars[0] === 1 && r.bars[1] === barsNow().length);
        await A.keyboard.press('Escape');
        const A2 = await open('A2', link, A.context());
        await online(A2);
        await A2.evaluate((h) => { window.__pageH = () => h; }, pageH);
        await clickNote(A2, later());
        await does(() => command(A2, '#paste'));
        await same('pasted in another window of the same browser', A, B, C, A2);
        await A2.close();
        await until('A2 left', async () => (await status(A)).people === 3);
        }
        if (PART !== 'ranges') {
        const first = JSON.parse(E.s.barRange(start, from1.staff));
        // Bars: A deletes one, B puts a new one in its place and writes in it, A undoes.
        const idsNow = () => { follow(); return barsNow().map((b) => b[0]); };
        const at = from1.bar - 1, was = idsNow(), next = where({ id: JSON.parse(E.s.barRange(barsNow()[at + 1][1], from1.staff)).a });
        await clickNote(A, { id: first.a });
        await does(() => A.keyboard.press('Control+Delete'));
        await same('a deleted bar', A, B, C);
        check('it is gone', idsNow().length === was.length - 1 && !idsNow().includes(was[at]));
        await clickNote(B, next);
        await does(async () => { await B.keyboard.press('Insert'); await B.keyboard.press('Enter'); });
        await same('a new bar in its place', A, B, C);
        const fresh = idsNow()[at];
        check('before the bar that B had selected', !was.includes(fresh) && idsNow()[at + 1] === was[at + 1]);
        await clickNote(B, { id: JSON.parse(E.s.barRange(barsNow()[at][1], from1.staff)).a });
        await does(() => type(B, ['g', 'Escape']));
        await same('B wrote in the new bar', A, B, C);
        const theirBar = music(from1.staff, barsNow()[at][1], T);
        await does(() => A.keyboard.press('Control+z'));
        await untilRange(A, 'the bar that is back is selected', (r) => r?.bars[0] === at + 1 && r.bars[1] === at + 1);
        await same('a deleted bar is back', A, B, C);
        check('ours has its old place, theirs comes after it', idsNow()[at] === was[at] && idsNow()[at + 1] === fresh && idsNow()[at + 2] === was[at + 1]);
        check("with B's note", theirBar !== '[]' && music(from1.staff, barsNow()[at + 1][1], T) === theirBar, theirBar);
        // an added bar: undone alone, but not once B has written in it
        const addBars = async () => {              // from the menu, on what is selected
            await A.keyboard.press('Escape'); await clickNote(A, from1, true);
            await A.evaluate(() => document.querySelector('#note').scrollIntoView({ block: 'center' }));
            const b = await A.locator('#note').boundingBox();
            await A.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: 'right' });
            await A.locator('[role=menuitem]', { hasText: 'Add bars' }).click();
        };
        await does(async () => { await addBars(); await A.click('#bars-ok'); });
        await same('a bar at the end', A, B, C);
        const n = idsNow().length;
        await does(() => A.keyboard.press('Control+z'));
        await same('taken back', A, B, C);
        check('one bar less', idsNow().length === n - 1);
        await addBars(); await A.keyboard.press('Escape');
        check('Esc adds nothing', !await A.locator('#bars').isVisible());
        await does(async () => { await addBars(); await A.keyboard.type('3'); await A.keyboard.press('Enter'); });
        await same('three bars in one go', A, B, C);
        check('three more', idsNow().length === n + 2);
        await does(() => A.keyboard.press('Control+z'));
        await same('one undo takes them back', A, B, C);
        check('three less', idsNow().length === n - 1);
        await does(() => A.keyboard.press('Control+y'));
        await untilRange(A, 'the three that are back are selected', (r) => r?.bars[0] === n && r.bars[1] === n + 2);
        await does(() => A.keyboard.press('Control+z'));
        await does(() => A.keyboard.press('Control+b'));
        await same('a bar at the end again', A, B, C);
        follow();
        await clickNote(B, { id: JSON.parse(E.s.barRange(barsNow().at(-1)[1], from1.staff)).a });
        await does(() => type(B, ['a', 'Escape']));
        await same('B wrote in it', A, B, C);
        const no = live.lastNo(id);
        await A.keyboard.press('Control+z');
        check('then its undo is refused', await until('refused', () => A.evaluate(() => /Can't undo: ./.test(document.querySelector('#toast:not([hidden]).bad')?.textContent ?? '')), 8000).catch(() => false) && live.lastNo(id) === no && idsNow().length === n,
            JSON.stringify([await A.evaluate(() => document.querySelector('#status').textContent), live.lastNo(id) - no, idsNow().length - n, live.editsSince(id, no - 3)]).slice(0, 900));
        }
        const problems = E.bars().problems.filter((q) => !JSON.parse(startProblems).includes(q));
        check('bars are intact', !problems.length, problems.slice(0, 4).join('\n'));
    } else console.log(`note ${name}: no bars to copy between`);
}

if (!PART || PART === 'people') {
    // Coloured cursors: where the others are.
    const others = (p) => p.evaluate(() => window.__player.others());
    const named = async (p, who) => (await others(p)).find((o) => o.name === who);
    const sees = async (what, p, who, ok) => {
        const v = await until(what, async () => { const o = await named(p, who); return ok(o) && (o ?? true); }, 10000).catch(() => null);
        check(what, !!v, JSON.stringify(await others(p)).slice(0, 500));
        return v;
    };
    /** That box is drawn around this note, give or take what a fresh layout may move. */
    const at = (o, n) => { const b = o?.boxes[0]; return !!b && b.page === n.page && Math.abs(b.x - n.x) < 30 && Math.abs(b.y - n.y) < 30; };
    for (const [p, who] of [[A, 'Kim'], [B, 'Ann'], [C, 'Ann']]) await sees(`${p.who} sees the name ${who}`, p, who, (o) => !!o);
    const colours = await Promise.all([A, B, C].map(async (p) => (await status(p)).colour));
    check('everyone has another colour', new Set(colours).size === 3, String(colours));

    const n = await clickNote(A, spots[0]);
    follow();
    await sees('B sees the note that A selected', B, 'Ann', (o) => o?.kind === 'select' && at(o, where(n)));
    check('it is drawn with the name', await until('drawn', () => B.evaluate(() => [...document.querySelectorAll('.other.select span')].some((e) => e.textContent === 'Ann')), 5000).catch(() => false));
    await clickNote(B, spots[0]);
    await B.screenshot({ path: path.join(out, `${name} - people.png`) });
    check('one is not told about oneself', !await named(A, 'Ann'));
    const D = await open('D', link);
    await online(D);
    await D.evaluate((h) => { window.__pageH = () => h; }, pageH);
    await sees('someone who joins later sees it too', D, 'Ann', (o) => o?.kind === 'select' && o.boxes.length === 1);
    await sees('and is there under the account\'s name', A, 'D', (o) => !!o);
    await D.close();
    await sees('who leaves is gone', A, 'D', (o) => !o);

    await clickNote(B, spots[1]);
    await B.keyboard.press('Insert'); await B.keyboard.press('Enter');
    await same('B inserted a bar before it', A, B, C);
    follow();
    await sees('the cursor stays on its note', B, 'Ann', (o) => at(o, where(n)));
    await A.keyboard.press('Shift+ArrowRight');
    await until('a range in A', () => A.evaluate(() => !!window.__player.range()), 5000);
    const box = await A.evaluate(() => window.__player.range().boxes[0]);
    await sees('B sees a range', B, 'Ann', (o) => o?.kind === 'select' && at(o, box) && Math.abs(o.boxes[0].w - box.w) < 30);
    await A.keyboard.press('Escape');
    await sees('and nothing when nothing is selected', B, 'Ann', (o) => o?.kind === null);

    await clickNote(A, spots[0]);
    const typedFrom = live.lastNo(id);
    await type(A, ['n', '5', 'c', 'd']);
    const place = await until('the entry cursor', async () => live.lastNo(id) === typedFrom + 2 && (await status(A)).pending === 0 && (await A.evaluate(() => window.__player.place()?.place)), 10000);
    await sees('B sees where A writes, behind the last note', B, 'Ann', (o) => o?.kind === 'write' && at(o, place));
    await type(A, ['Escape']);
    await A.keyboard.press('Control+l');
    await sees('B sees where A types lyrics', B, 'Ann', (o) => o?.kind === 'lyric' && o.boxes.length === 1);
    await A.keyboard.press('Escape');
    await same('writing with cursors', A, B, C);

    // the note under A's cursor is written over by B
    const m = await A.evaluate(() => window.__player.note());
    await clickNote(B, m);
    await B.keyboard.press('Delete');
    await same('B deleted the note that A has selected', A, B, C);
    follow();
    check('the note is gone', !where(m).ok);
    const left = await A.evaluate(() => window.__player.note());
    await sees('its cursor goes with it', B, 'Ann', (o) => (left ? at(o, left) : !!o && !o.boxes.length));

    // no more than a few messages a second
    await clickNote(A, spots[1]);
    await sleep(600);
    const { VERSION } = await import('../src/protocol.ts');
    const w = new WebSocket(`ws://127.0.0.1:${live.port}/api/scores/${id}/live`, await eve()), heard = [];
    w.onmessage = (e) => { const x = JSON.parse(e.data); if (x.type === 'here' && x.person.name === 'Ann') heard.push(x); };
    await new Promise((r) => { w.onopen = r; });
    w.send(JSON.stringify({ type: 'hello', version: VERSION, have: live.lastNo(id) }));
    await sleep(300);
    const t = performance.now();
    for (let i = 0; i < 30; i++) await A.keyboard.press('ArrowRight', { delay: 20 });
    await sleep(600);
    const most = Math.ceil((performance.now() - t) / 250) + 1;
    check(`30 steps are sent as ${heard.length} positions, at most ${most}`, heard.length > 1 && heard.length <= most);
    w.send(JSON.stringify({ type: 'here', name: 'x'.repeat(500), at: { kind: 'select', a: {} } }));
    await sees('the name is the account\'s, and a wrong place ignored', A, 'Eve', (o) => o?.kind === null);
    w.close();

    live.dropAll();
    await sleep(300);
    for (const p of [A, B, C]) await online(p);
    await sees('after a dropped connection the others are back', B, 'Ann', (o) => o?.kind === 'select' && o.boxes.length === 1);
    await until('three people', async () => (await status(A)).people === 3, 10000).catch(() => {});
    check('each once', (await others(A)).length === 2, JSON.stringify(await others(A)));
    const now = await Promise.all([A, B, C].map(async (p) => (await status(p)).colour));
    check('in their own colours', String(now) === String(colours), `${colours} / ${now}`);
    await B.evaluate(() => document.querySelector('#offline').click());
    await sees('who goes offline is gone', A, 'Kim', (o) => !o);
    check('and sees nobody', (await others(B)).length === 0);
    await B.evaluate(() => document.querySelector('#offline').click());
    await sees('and is back after', A, 'Kim', (o) => !!o);
    await clickNote(A, spots[1]);
    await A.keyboard.press('ArrowUp');            // the new connections report their hashes only after an edit
    await same('cursors change nothing in the score', A, B, C);
}

if (!PART || PART === 'lines') {
    // Slurs, hairpins, cresc. and dim.: on a note and on a range, by key and by button, while the other window marks the same place.
    const has = (a, b = '') => { follow(); return JSON.parse(E.s.lineInfo(a, b)); };
    const does = async (p, act) => { const was = live.lastNo(id); await act(); await until('the edit', () => live.lastNo(id) > was, 10000).catch(() => check(`${p.who}: the edit arrived`, false)); };
    follow();
    const n = pitched.map(where).find((x) => x.ok && !x.grace && x.voice === 0 && ((l) => l.canSlur && !l.slur && !l.lines.length)(has(x.id)));
    check('there is a note to slur from', !!n);
    if (n) {
        await clickNote(A, n); await clickNote(B, n);
        await does(A, () => A.keyboard.press('s'));
        await same('S on a note', A, B, C);
        check('a slur to the next note', has(n.id).slur);
        await does(A, () => A.keyboard.press('s'));
        await same('S again', A, B, C);
        check('and it is gone', !has(n.id).slur);
        const both = live.lastNo(id) + 2;
        await Promise.all([A.keyboard.press('s'), B.keyboard.press('s')]);
        await until('both', () => live.lastNo(id) >= both, 3000).catch(() => {});
        await same('S in both windows at once', A, B, C);
        check('there is one slur, not none', has(n.id).slur);
        await does(B, () => B.keyboard.press('<'));
        await same('< on a note', A, B, C);
        check('a hairpin', has(n.id).lines.includes('cresc'), JSON.stringify(has(n.id)));
        await does(B, () => B.click('#lines [data-line=dimText]'));
        await same('dim. in its place', A, B, C);
        check('only the dim. is left', String(has(n.id).lines) === 'dimText', JSON.stringify(has(n.id)));
        await does(B, () => B.keyboard.press('Control+z'));
        await same('dim. undone', A, B, C);
        check('the hairpin is back', String(has(n.id).lines) === 'cresc', JSON.stringify(has(n.id)));
        await clickNote(A, n);
        await A.keyboard.press('Control+Shift+ArrowRight');
        await A.keyboard.press('Control+Shift+ArrowRight');
        const r = await until('a range', () => A.evaluate(() => window.__player.range()), 5000);
        const was = has(r.a, r.b);
        await does(A, () => A.keyboard.press('>'));
        await same('> over a range', A, B, C);
        check('it has a hairpin', !was.lines.includes('dim') && has(r.a, r.b).lines.includes('dim'), JSON.stringify([was, has(r.a, r.b)]));
        if (was.canSlur && !was.slur) {
            await does(A, () => A.click('#slur'));
            await same('a slur over a range', A, B, C);
            check('it has a slur', has(r.a, r.b).slur);
        }
        await A.screenshot({ path: path.join(out, `${name} - lines.png`) });
        // the note at the start of the slur is deleted while the other goes on
        await clickNote(B, n);
        await does(B, () => B.keyboard.press('Delete'));
        await same('a slurred note deleted', A, B, C);
        const at = live.lastNo(id);
        await B.keyboard.press('Control+z');
        await until('undone', () => live.lastNo(id) > at, 10000).catch(() => {});
        await same('and back', A, B, C);
        check('with its slur', has(n.id).slur);
    }
}

if (!PART || PART === 'drums') {
    // Drum staves: letters and buttons write drums; the other window writes on another staff of the same bar.
    follow();
    const drumsAt = (x) => JSON.parse(E.s.drumInfo(x.id)), any = E.notes().find((x) => x.type === 'note' && drumsAt(x).ok);
    const sung = pitched.map(where).find((x) => x.ok && !x.grace);
    await clickNote(A, sung);
    const h0 = live.lastNo(id);
    await A.click('#cross');
    await until('a cross', () => live.lastNo(id) > h0, 10000).catch(() => {});
    await same('a cross notehead', A, B, C);
    follow();
    check('the note has it', JSON.parse(E.s.headInfo(sung.id, '', 'cross')).all);
    if (any) {
        const drums = drumsAt(any).drums, pitch = (k) => drums.find((d) => d.key === k).pitch;
        const clear = (x) => x.ok && !x.grace && JSON.parse(E.s.noteAt(x.page, x.x + x.w / 2, x.y + x.h / 2)).id === x.id;
        const at = E.notes().filter((x) => x.staff === any.staff && x.voice === 0 && x.measure > 1).map(where).find((x) => clear(x) && E.bars().bars[x.bar - 1][1] === x.tick);
        check('there is a drum or rest at the start of a bar', !!at);
        await clickNote(A, at); await clickNote(B, spots[0]);
        const from = live.lastNo(id);
        const wrote = (async () => { await type(A, ['n', '4']); await until('the drum buttons', () => A.evaluate(() => !document.querySelector('#drums').hidden), 5000);
            await type(A, ['c', 'Shift+A', 'c', '5', 'b', 'h']); await A.click(`#drums [data-pitch="${pitch('E')}"]`); })();
        await Promise.all([wrote, type(B, ['n', '4', 'e', 'f', 'g', 'a'])]);
        await until('all hits', () => live.editsSince(id, from).filter((c) => c.drum).length >= 6, 10000).catch(() => {});
        await same('drums and notes in one bar at once', A, B, C);
        follow();
        const mine = applied.slice(from).filter((c) => c.drum), ticks = mine.map((c) => E.notes().find((x) => x.id === c.r.created)?.tick - at.tick);
        check('the drums typed are there, in time', String(mine.map((c) => c.pitch)) === String([...'CACBHE'].map(pitch)) && String(ticks) === '0,0,240,480,960,1440', JSON.stringify([mine, ticks]));
        // the page itself, not only the data: the cursor stands in the next bar, and the picture has changed
        const moved = await until('the cursor behind the last drum', () => A.evaluate((t) => window.__player.place()?.place?.tick === t, at.tick + 1920), 10000).catch(() => false);
        check('the cursor is in the next bar', moved, JSON.stringify(await A.evaluate(() => window.__player.place())));
        const page = where({ id: mine.at(-1).r.created }).page, want = JSON.stringify(JSON.parse(E.s.renderPage(page)).draw);
        const drawn = await until('the new drums drawn', async () => (await A.evaluate((i) => window.__player.pageText(i), page)) === want, 10000).catch(() => false);
        check('the page on screen has them', drawn);
        await A.screenshot({ path: path.join(out, `${name} - drums.png`) });
        await type(A, ['Escape']);
        check('the drum buttons go away', await until('hidden', () => A.evaluate(() => document.querySelector('#drums').hidden), 5000).catch(() => false));
        await type(B, ['Escape']);
        const was = await A.evaluate(() => window.__player.note());
        await A.keyboard.press('ArrowUp');
        await until('another drum', () => A.evaluate((p) => window.__player.note()?.pitch !== p, was.pitch), 5000).catch(() => {});
        const now = await A.evaluate(() => window.__player.note());
        check('the arrow goes to the next drum', now.pitch === drums[drums.findIndex((d) => d.pitch === was.pitch) + 1]?.pitch, JSON.stringify([was.pitch, now.pitch]));
        await same('a drum changed', A, B, C);
        const problems = E.bars().problems.filter((q) => !JSON.parse(startProblems).includes(q));
        check('bars are intact', !problems.length, problems.slice(0, 4).join('\n'));
    } else console.log(`note ${name}: no drums`);
}

if (!PART || PART === 'tuplets') {
    // Triplets typed by one while the other moves a range up in the same bars.
    follow();
    const inBars = pitched.map(where).filter((x) => x.ok && !x.grace), bars = E.bars().bars;
    const at = inBars.find((x) => x.bar > 1 && bars[x.bar - 1][3] === '4/4' && bars[x.bar - 1][1] === x.tick && !E.notes().some((y) => y.type === 'note' && y.staff === x.staff && y.tick === x.tick && y.id !== x.id));
    check('there is a note at the start of a bar', !!at);
    const other = inBars.filter((x) => x.staff !== at.staff && x.bar === at.bar), first = other[0], last = other.filter((x) => x.staff === first?.staff).at(-1);
    await clickNote(A, at);
    if (first) { await clickNote(B, first); if (last.id !== first.id) { for (let i = 0; i < 2; i++) await B.keyboard.press('Shift+ArrowRight'); } else await B.keyboard.press('Shift+ArrowRight'); }
    await sleep(300);
    const from = live.lastNo(id), tabs = A.url();
    // no waiting between the keys: the length of the triplet's notes must be known at once
    const wrote = (async () => { await A.keyboard.press('n'); await until('A writes', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
        await type(A, ['5', 'Control+3', 'c', 'd', 'e', 'f']); })();
    await Promise.all([wrote, first ? B.keyboard.press('Control+ArrowUp') : null]);
    await until('the triplet', () => live.editsSince(id, from).filter((c) => c.type === 'addNote').length >= 4, 10000).catch(() => {});
    await same('a triplet and a range moved at once', A, B, C);
    follow();
    const mine = applied.slice(from).filter((c) => c.type === 'addNote'), ticks = mine.map((c) => E.notes().find((x) => x.id === c.r.created)?.tick - at.tick);
    check('three in a quarter, and on behind it', String(ticks) === '0,160,320,480', JSON.stringify([mine, ticks]));
    check('the page is still ours', A.url() === tabs && await A.evaluate(() => document.visibilityState) === 'visible');
    const up = applied.slice(from).filter((c) => c.type === 'movePitch');
    if (first) check('the range went up an octave', up.length === 1 && up[0].by === 12 && up[0].r.ok, JSON.stringify(up));
    const page = where({ id: mine.at(-1).r.created }).page, want = JSON.stringify(JSON.parse(E.s.renderPage(page)).draw);
    check('the page on screen has it', await until('drawn', async () => (await A.evaluate((i) => window.__player.pageText(i), page)) === want, 10000).catch(() => false));
    await A.screenshot({ path: path.join(out, `${name} - tuplets.png`) });
    await type(A, ['Escape']);
    if (first) { await B.keyboard.press('Control+z'); await until('undone', () => live.editsSince(id, from).some((c) => c.type === 'undo'), 10000).catch(() => {}); }
    await same('the move undone', A, B, C);
    follow();
    if (first) check('its notes are back', where(first).pitch === first.pitch, JSON.stringify(where(first)));
    // on a selected note, without writing
    const t0 = live.lastNo(id), single = pitched.map(where).filter((x) => x.ok && !x.grace && x.base === '1/4' && !x.dots && x.bar > at.bar)[0];
    if (single) {
        await clickNote(A, single);
        await command(A, '#tuplet');
        await until('a tuplet', () => live.lastNo(id) > t0, 10000).catch(() => {});
        await same('a selected note made a triplet', A, B, C);
        check('it is still selected', (await A.evaluate(() => window.__player.note()))?.pitch === single.pitch);
    }
    const problems = E.bars().problems.filter((q) => !JSON.parse(startProblems).includes(q));
    check('bars are intact', !problems.length, problems.slice(0, 4).join('\n'));
}

if (!PART || PART === 'palette' || PART === 'times') {
    // The panel at the side and the right-click menu. Bars and notes by their place, as a new time makes new ones.
    const barsNow = () => { follow(); return E.bars().bars; }, info = (a, b = '') => { follow(); return JSON.parse(E.s.symbolInfo(a, b)); };
    const does = async (p, act) => { const was = live.lastNo(id); await act(); await until('the edit', () => live.lastNo(id) > was, 10000).catch(() => check(`${p.who}: the edit arrived`, false)); };
    const title = (t) => `#palette button[aria-label="${t}"]`;
    const x = pitched.map(where).find((n) => n.ok && !n.grace && n.voice === 0 && n.bar > 2 && n.bar < barsNow().length - 2 && !info(n.id).tempo && !info(n.id).startRepeat && !info(n.id).keyHere);
    check('there is a note to work at', !!x);
    if (x) {
        const bar = () => barsNow()[x.bar - 1][0], k0 = info(x.id).key;
        const sizes = () => barsNow().map((b) => b[2]).join();
        const spot = async (p, page, px, py) => p.evaluate(([i, x0, y0]) => { const c = document.querySelectorAll('#pages canvas')[i], q = c.getBoundingClientRect(), k = q.height / window.__pageH(i); document.querySelector('#score').scrollBy(0, q.top + y0 * k - 450); const z = c.getBoundingClientRect(); return { x: z.left + x0 * k, y: z.top + y0 * k }; }, [page, px, py]);
        let at;
        if (PART !== 'times') {
        await clickNote(A, x); await clickNote(B, x);
        check('the palette shows the key', await until('pressed', () => A.evaluate(() => document.querySelectorAll('#p-keys button[aria-pressed=true]').length === 1), 5000).catch(() => false));
        await does(A, () => A.click(title(k0 === 2 ? 'A major, F♯ minor' : 'D major, B minor')));
        await same('a new key', A, B, C);
        check('it is there', info(bar()).key === (k0 === 2 ? 3 : 2) && info(bar()).keyHere, JSON.stringify(info(bar())));
        await does(A, () => A.keyboard.press('Control+z'));
        await same('the key undone', A, B, C);
        check('the old key is back', info(bar()).key === k0 && !info(bar()).keyHere);
        // typing in a field is not writing notes; the other one works at the same place
        await A.fill('#tempo-words', 'Swing'); await A.fill('#tempo-bpm', '144');
        await Promise.all([does(A, () => A.press('#tempo-bpm', 'Enter')), B.click('#p-texts button[data-style=staff]').then(() => B.keyboard.type('gab & c')).then(() => B.keyboard.press('Enter'))]);
        await until('both', () => { follow(); return info(x.id).texts.staff; }, 8000).catch(() => {});
        await same('a tempo and a text at once', A, B, C);
        const t = info(x.id);
        check('both are there', t.tempo?.words === 'Swing' && t.tempo.bpm === 144 && t.texts.staff === 'gab & c', JSON.stringify(t));
        await C.evaluate((h) => { window.__pageH = () => h; }, pageH);
        await clickNote(C, x);
        check('the fields show them in another window', await until('shown', () => C.evaluate(() => document.querySelector('#tempo-bpm').value === '144'), 5000).catch(() => false));
        await does(C, async () => { await C.click('#p-texts button[data-style=rehearsal]'); await until('the letter', () => C.evaluate(() => document.querySelector('#text-box').value), 8000); await C.keyboard.press('Enter'); });
        await same('a rehearsal mark', A, B, C);
        check('with a text', info(x.id).texts.rehearsal?.length > 0, JSON.stringify(info(x.id)));
        await until('it is selected', () => B.evaluate(() => window.__player.text()), 8000).catch(() => check('the new text is selected', false));
        await does(B, () => B.keyboard.press('Delete'));
        await same('Delete takes the text away', A, B, C);
        check('it is gone', info(x.id).texts.staff === undefined);
        // repeats over two bars
        await clickNote(A, x);
        await A.keyboard.press('Control+Shift+ArrowRight'); await A.keyboard.press('Control+Shift+ArrowRight');
        const r = await until('two bars', () => A.evaluate(() => { const q = window.__player.range(); return q?.bars[1] > q?.bars[0] && q; }), 5000);
        await does(A, () => A.click(title('Start repeat; again takes it away')));
        await does(A, () => A.click(title('End repeat; again takes it away')));
        await does(A, () => A.click(title('Ending 1, over the selected bars; again takes it away')));
        await same('repeats and an ending', A, B, C);
        const both = info(r.barIds[0], r.barIds[1]);
        check('over both bars', both.startRepeat && both.endRepeat && both.ending === 1, JSON.stringify(both));
        await does(A, () => A.click(title('Ending 1, over the selected bars; again takes it away')));
        const seg = await clickNote(B, x);
        await does(B, () => B.click(title('Segno; again takes it away')));
        await same('the ending off, a segno', A, B, C);
        check('so it is', info(r.barIds[0], r.barIds[1]).ending === 0 && info(seg.id).jumps.includes('segno'), JSON.stringify([seg, x, info(seg.id)]));
        // a grace note, and the arrows for it
        await clickNote(B, x);
        await does(B, () => B.click(title('Acciaccatura')));
        const g = await until('the grace note is selected', () => B.evaluate(() => { const n = window.__player.note(); return n?.grace && n; }), 5000).catch(() => null);
        check('a grace note, selected', !!g);
        if (g) await does(B, () => B.keyboard.press('ArrowUp'));
        await same('a grace note, moved', A, B, C);
        follow();
        check('one half step up', !g || where(g).pitch === g.pitch + 1, JSON.stringify([g, g && where(g)]));
        // a new time while the other changes a note further on; then taken back
        const s0 = sizes(), time = barsNow()[x.bar - 1][3] === '3/4' ? '2/4' : '3/4';
        await clickNote(A, x);
        await does(A, () => A.click(title(time)));
        await same('a new time', A, B, C);
        check('the bars have it', barsNow()[x.bar - 1][3] === time && barsNow()[x.bar - 1][2] === time, JSON.stringify(barsNow()[x.bar - 1]));
        const fresh = JSON.parse(E.s.barRange(barsNow()[x.bar][1], x.staff)).a;
        await clickNote(B, { id: fresh });
        await does(B, () => B.keyboard.press('g').then(() => B.keyboard.press('Escape')));
        await same('B wrote in a new bar', A, B, C);
        await does(B, () => B.keyboard.press('Control+z'));
        await does(A, () => A.keyboard.press('Control+z'));
        await same('both undone', A, B, C);
        check('the old bars are back', sizes() === s0);
        await A.evaluate(() => { document.querySelector('#palette').scrollTop = 0; });
        await A.screenshot({ path: path.join(out, `${name} - palette.png`) });
        // the right-click menu: on a note, and on an empty spot
        const items = (p) => until('the menu', () => p.evaluate(() => { const m = document.querySelector('#menu:not([hidden])'); return m && [...m.querySelectorAll('button')].map((b) => b.firstChild.textContent); }), 5000).catch(() => []);
        const y = pitched.map((n) => where(n)).find((n) => n.ok && !n.grace && n.voice === 0 && n.staff === x.staff && n.bar !== x.bar && ((l) => l.canSlur && !l.slur)(JSON.parse(E.s.lineInfo(n.id, '')))) ?? where(x);
        at = await spot(A, y.page, y.x + y.w / 2, y.y + y.h / 2);
        await A.mouse.click(at.x, at.y, { button: 'right' });
        const onNote = await items(A);
        await A.screenshot({ path: path.join(out, `${name} - menu.png`) });
        check('right click on a note', ['Cut', 'Tie', 'Slur', 'Cross notehead'].every((q) => onNote.includes(q)) && !onNote.includes('Insert bar'), onNote.join());
        check('selects it', (await A.evaluate(() => window.__player.note()))?.id === y.id);
        const slur = JSON.parse(E.s.lineInfo(y.id, '')).slur;
        await does(A, () => A.click('#menu button:has-text("Slur")'));
        await same('a slur from the menu', A, B, C);
        check('it is there', JSON.parse((follow(), E.s.lineInfo(y.id, ''))).slur !== slur);
        await A.mouse.click(at.x, at.y, { button: 'right' });
        await items(A);
        await A.keyboard.press('Escape');
        check('Escape closes it, and the note stays', await A.evaluate(() => document.querySelector('#menu').hidden && !!window.__player.note()));
        const b = JSON.parse(E.s.barRange(where(y).tick, y.staff)).boxes[0];
        let empty = null;
        for (let i = 1; i < 40 && !empty; i++) { const q = [b.page, b.x + b.w * i / 40, b.y + b.h * .06]; if (!JSON.parse(E.s.noteAt(...q)).ok && JSON.parse(E.s.hitTest(...q)).ok) empty = q; }
        if (empty) {
            at = await spot(A, ...empty);
            await A.mouse.click(at.x, at.y, { button: 'right' });
            const onBar = await items(A), n = barsNow().length;
            check('right click on an empty spot', ['Paste', 'Clear', 'Insert bars...', 'Delete bar'].every((q) => onBar.includes(q)) && !onBar.includes('Slur'), onBar.join());
            await does(A, async () => { await A.click('#menu button:has-text("Insert bar")'); await A.keyboard.press('Enter'); });
            await same('a bar from the menu', A, B, C);
            check('one bar more', barsNow().length === n + 1);
        } else console.log(`note ${name}: no empty spot`);
        // no formatting in any field, at any bar with a tempo
        const odd = barsNow().map((b) => info(b[0])).flatMap((i) => [i.tempo?.words, ...Object.values(i.texts ?? {})]).filter((t) => /<\/?\w+[^>]*>/.test(t ?? ''));
        check('texts come without their formatting', !odd.length, odd.join(' | '));
        }
        if (PART !== 'palette') {
        for (const p of [A, B, C]) await p.evaluate((h) => { window.__pageH = () => h; }, pageH);
        // a triplet as long as its bar is in the way of 3/4: said with the bar's number
        const tl = barsNow().findIndex((b, i) => i > x.bar && b[3] === '4/4');
        if (tl > 0) {
            const w = JSON.parse(E.s.barRange(barsNow()[tl][1], x.staff)), v = E.apply({ id: 'probe1', ids: 2, type: 'deleteRange', target: w.a, last: w.b });
            E.undo();
            const p = v.ok && where({ id: w.a });
            if (p?.ok) {
                await clickNote(A, p);
                await A.keyboard.press('Control+Shift+ArrowRight');
                await does(A, () => A.keyboard.press('Delete'));
                await same('an empty bar', A, B, C);
                const e0 = JSON.parse(E.s.barRange(barsNow()[tl][1], x.staff)).a;
                await clickNote(A, { id: e0 });
                await does(A, () => A.keyboard.press('Control+3'));
                await same('a triplet over the bar', A, B, C);
                await clickNote(A, { id: JSON.parse(E.s.barRange(barsNow()[tl][1], x.staff)).a });
                const sz = sizes();
                const no0 = live.lastNo(id);
                await A.click(title('3/4'));
                check('why the time is refused', await until('said', () => A.evaluate(() => document.querySelector('#toast:not([hidden])')?.textContent === 'Cannot split tuplet'), 6000).catch(() => false), await A.evaluate(() => document.querySelector('#toast').textContent));
                check('and it is not in the log', live.lastNo(id) === no0, `${live.lastNo(id) - no0}`);
                await same('a refused time', A, B, C);
                check('the bars are as before', sizes() === sz);
                for (let i = 0; i < 2; i++) await does(A, () => A.keyboard.press('Control+z'));
                await same('triplet and deletion undone', A, B, C);
            }
        } else console.log(`note ${name}: no 4/4 bar for the triplet`);
        // with a bar selected, one new time after the other, slowly and at once; the bar stays selected
        const timeAt = (i) => barsNow()[i]?.[3], bi = Math.min(x.bar, barsNow().length - 2);
        for (const [quick, times] of [[false, barsNow().length > 100 ? ['5/4', '3/4'] : ['5/4', '3/4', '6/8', '4/4']], [true, ['5/4', '3/4']], [true, ['2/4', '7/8', '4/4']]]) {
            const r0 = JSON.parse(E.s.barRange(barsNow()[bi][1], x.staff)), q = r0.boxes[0];
            await A.evaluate(() => { document.querySelector('#toast').hidden = true; });
            if (!quick || times[0] === '5/4') {
                let sp = null;
                for (let i = 1; i < 40 && !sp; i++) { const u = [q.page, q.x + q.w * i / 40, q.y + q.h * .06]; if (!JSON.parse(E.s.noteAt(...u)).ok && JSON.parse(E.s.hitTest(...u)).ok) sp = u; }
                if (!sp) { console.log(`note ${name}: no empty spot for the times`); break; }
                at = await spot(A, ...sp);
                await A.mouse.click(at.x, at.y);
                await until('the bar', () => A.evaluate(() => !!window.__player.range()), 5000).catch(() => check('a bar is selected', false));
            }
            for (const t of times) {
                await A.click(title(t));
                if (!quick) check(`selected bar: ${t}`, await until('the time', () => timeAt(bi) === t, 8000).catch(() => false), JSON.stringify([timeAt(bi), await A.evaluate(() => [document.querySelector('#toast').textContent, window.__player.range()?.bars])]));
                if (!quick) await same(`${t} for a selected bar`, A, B, C);
            }
            check(`quick or not, the last one stays: ${times}`, await until('the last time', () => timeAt(bi) === times.at(-1), 12000).catch(() => false), JSON.stringify([timeAt(bi), await A.evaluate(() => document.querySelector('#toast').textContent)]));
            await same(`${times} at once`, A, B, C);
            check('the bar is still selected', await until('selected', () => A.evaluate((n) => window.__player.range()?.bars[0] === n, bi + 1), 5000).catch(() => false), JSON.stringify(await A.evaluate(() => window.__player.range()?.bars)));
        }
        // slow edits say so, quick ones don't, and it goes away
        await A.evaluate(() => { window.__said = []; new MutationObserver(() => { const t = document.querySelector('#toast'); window.__said.push(t.hidden ? '' : t.textContent); }).observe(document.querySelector('#toast'), { attributes: true, childList: true }); });
        const tb = timeAt(bi);
        if (tb === '4/4') {
            await does(A, () => A.keyboard.press('Control+z'));
            await same('the last time undone', A, B, C);
            check('and the bar is selected still', timeAt(bi) !== tb && await until('selected', () => A.evaluate((n) => window.__player.range()?.bars[0] === n, bi + 1), 5000).catch(() => false), JSON.stringify([timeAt(bi), await A.evaluate(() => window.__player.range()?.bars)]));
        }
        await sleep(700);
        const said = await A.evaluate(() => window.__said);
        console.log(`note ${name}: said while undoing a time: ${JSON.stringify(said)}`);
        check('"Working..." goes away', (said.at(-1) ?? '') === '', JSON.stringify(said));
        }
        await A.keyboard.press('F9');
        check('F9 closes the palette', await A.evaluate(() => document.querySelector('#palette').hidden));
    }
}
// ---- signs: a click selects one, Delete takes it away ----
if (!PART || PART === 'signs') {
    const soon = async (f) => { try { return !!await until('', f, 12000); } catch { return false; } };
    const signs = () => { follow(); return JSON.parse(E.s.listSigns()); }, info = (k) => { follow(); return JSON.parse(E.s.signInfo(k)); };
    const chosen = (p) => p.evaluate(() => window.__player.sign()?.key ?? null);
    const does = async (what, act) => { const was = live.lastNo(id); await act(); check(what, await soon(() => live.lastNo(id) > was)); };
    /** A point of it where a click means it, scrolled into view. */
    const spotOf = async (p, key) => {
        const [part] = info(key).parts;
        let at = null;
        for (let i = 0; i < 81 && !at; i++) { const q = [part.page, part.x + part.w * (i % 9 + .5) / 9, part.y + part.h * (Math.floor(i / 9) + .5) / 9]; if ([[0, 0], [9, 0], [-9, 0], [0, 9], [0, -9]].every(([dx, dy]) => JSON.parse(E.s.signAt(q[0], q[1] + dx, q[2] + dy)).key === key)) at = q; }        // a click is at a whole pixel
        return at && p.evaluate(([page, x, y]) => {
            const c = document.querySelectorAll('#pages canvas')[page], k = c.getBoundingClientRect().height / window.__pageH(page), s = document.querySelector('#score');
            s.scrollBy(0, c.getBoundingClientRect().top + y * k - 450);
            const r = c.getBoundingClientRect();
            s.scrollBy(Math.max(0, r.left + x * k - innerWidth + 100), 0);
            const q = c.getBoundingClientRect();
            return { x: q.left + x * k, y: q.top + y * k };
        }, at);
    };
    // a score of its own may have few of them
    await clickNote(A, spots[0]);
    await does('a dynamic to begin with', async () => { await A.keyboard.press('Control+d'); await A.keyboard.type('sfz'); await A.keyboard.press('Enter'); });
    await does('and a hairpin', () => A.keyboard.press('<'));
    await does('and an accent', () => A.keyboard.press('Shift+V'));
    const kinds = new Map();
    for (const s of signs()) { const k = s.key.startsWith('sign:') ? s.type : s.key.split(':')[0]; if (!kinds.has(k) && !(k === 'time' && s.measure === 0) && k !== 'time') kinds.set(k, s.key); }
    check('there are several kinds', kinds.size >= 4, [...kinds.keys()].join());
    for (const [kind, key] of kinds) {
        const at = await spotOf(A, key);
        if (!at) { console.log(`note ${name}: ${kind} is under something else`); continue; }
        await A.mouse.click(at.x, at.y);
        check(`${kind}: a click selects it`, await soon(async () => await chosen(A) === key), JSON.stringify([key, await chosen(A)]));
        const seen = await A.evaluate(() => ({ note: window.__player.note(), range: window.__player.range(), clear: [...document.querySelectorAll('.sign')].every((c) => getComputedStyle(c).backgroundColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(c).boxShadow === 'none'), blue: [...document.querySelectorAll('.sign')].map((c) => {
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let blue = 0, other = 0;
            for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 120) { if (d[i + 2] > 180 && d[i] < 80) blue++; else other++; }
            return [blue, other]; }) }));
        check(`${kind}: it is drawn in blue, and nothing else is selected`, !seen.note && !seen.range && seen.clear && seen.blue.length > 0 && seen.blue.every(([b, o]) => b > 3 && o === 0), JSON.stringify(seen));
        await A.screenshot({ path: path.join(out, `${name}-sign-${kind}.png`) });
        await does(`${kind}: Delete`, () => A.keyboard.press('Delete'));
        check(`${kind}: it is gone`, !info(key).ok && await soon(async () => await chosen(A) !== key), key);
        await same(`${kind} deleted`, A, B);
        await does(`${kind}: undone`, () => A.keyboard.press('Control+z'));
        check(`${kind}: it is back${key.startsWith('sign:') ? ', and selected' : ''}`, info(key).ok && (!key.startsWith('sign:') || await soon(async () => await chosen(A) === key)), JSON.stringify([key, await chosen(A)]));
    }
    // the other one deletes it, from the menu, while it is selected here
    const dyn = kinds.get('Dynamic');
    let at = await spotOf(A, dyn);
    await A.mouse.click(at.x, at.y); await soon(async () => await chosen(A) === dyn);
    at = await spotOf(B, dyn);
    await B.mouse.click(at.x, at.y, { button: 'right' });
    await does('deleted from the menu', () => B.locator('[role=menuitem]', { hasText: 'Delete' }).click());
    check('nobody has it selected', await soon(async () => !await chosen(A) && !await chosen(B)) && await soon(() => A.evaluate(() => !document.querySelector('.sign'))));
    await does('undone', () => B.keyboard.press('Control+z'));
    at = await spotOf(A, dyn);
    await A.mouse.click(at.x, at.y); await soon(async () => await chosen(A) === dyn);
    await A.keyboard.press('Escape');
    check('Escape lets go of it', await soon(async () => !await chosen(A)));
    await same('signs at the end', A, B);
    // the playback cursor is only seen while it plays
    const cursor = () => A.evaluate(() => getComputedStyle(document.querySelector('#cursor')).visibility);
    check('no playback cursor before', await cursor() === 'hidden');
    await A.click('#play'); await soon(() => A.evaluate(() => window.__player.audio().isRunning));
    check('there while it plays', await soon(async () => await cursor() === 'visible'));
    await A.click('#play');
    check('and not after a pause', await soon(async () => await cursor() === 'hidden'));
    await A.click('#play'); await soon(async () => await cursor() === 'visible'); await A.click('#stop');
    check('or after Stop', await soon(async () => await cursor() === 'hidden'));
}

// The continuous view in one window, pages in the other; and several notes picked with Ctrl+click.
if (!PART || PART === 'texts') {
    const soon = async (f) => { try { return !!await until('', f, 12000); } catch { return false; } };
    const list = () => { follow(); return JSON.parse(E.s.listTexts()); }, info = (t) => { follow(); return JSON.parse(E.s.textInfo(t)); };
    const chosen = (p) => p.evaluate(() => window.__player.text()), box = (p) => p.evaluate(() => { const b = document.querySelector('#text-box'); return b.style.display === 'none' ? null : { value: b.value, mine: document.activeElement === b }; });
    const does = async (what, act) => { const was = live.lastNo(id); await act(); check(what, await soon(() => live.lastNo(id) > was)); };
    const quiet = async (what, act) => { const was = live.lastNo(id); await act(); await sleep(400); check(what, live.lastNo(id) === was); };
    /** Where that is drawn, scrolled into view. */
    const spotOf = (p, t) => p.evaluate((t) => {
        const c = document.querySelectorAll('#pages canvas')[t.page], q = c.getBoundingClientRect(), k = q.height / window.__pageH(t.page);
        document.querySelector('#score').scrollBy(0, q.top + t.y * k - 450);
        const z = c.getBoundingClientRect();
        return { x: z.left + (t.x + t.w / 2) * k, y: z.top + (t.y + t.h / 2) * k };
    }, t);
    if (await A.evaluate(() => document.querySelector('#palette').hidden)) await A.keyboard.press('F9');
    const button = (style) => A.click(`#p-texts button[data-style=${style}]`), n = spots[0], were = list().length;
    await clickNote(A, n);
    await quiet('typing writes nothing yet', async () => { await button('staff'); check('it starts with words to type over', (await box(A))?.value === 'Staff text'); await A.keyboard.type('gab dolce'); await A.keyboard.press('Shift+Enter'); await A.keyboard.type('2nd line'); });
    check('a box is open on the page', (await box(A))?.value === 'gab dolce\n2nd line', JSON.stringify(await box(A)));
    await A.screenshot({ path: path.join(out, `${name}-texts.png`) });
    await does('Enter saves it', () => A.keyboard.press('Enter'));
    const [t] = list().filter((x) => x.text === 'gab dolce\n2nd line');
    check('it is in the score, on two lines', !!t && t.style === 'staff' && list().length === were + 1, JSON.stringify(list()).slice(0, 300));
    check('and selected', await soon(async () => (await chosen(A))?.id === t.id));
    await same('a text', A, B);
    await A.screenshot({ path: path.join(out, `${name}-texts-2.png`) });
    // the other one changes it
    let at = await spotOf(B, info(t.id));
    await B.mouse.click(at.x, at.y);
    check('a click selects it', await soon(async () => (await chosen(B))?.id === t.id), JSON.stringify(await chosen(B)));
    await B.mouse.dblclick(at.x, at.y);
    check('a double click opens it', await soon(async () => { const b = await box(B); return b?.mine && b.value === 'gab dolce\n2nd line'; }), JSON.stringify(await box(B)));
    await quiet('Enter without a change: no edit', () => B.keyboard.press('Enter'));
    await B.keyboard.press('F2'); await soon(async () => (await box(B))?.mine);
    await quiet('Esc cancels', async () => { await B.keyboard.type('oops'); await B.keyboard.press('Escape'); });
    check('and the box is closed', !(await box(B)));
    await B.keyboard.press('F2');
    check('F2 opens it too', await soon(async () => (await box(B))?.mine));
    await B.keyboard.type('sotto voce');
    const else_ = spots[1], e = await where(else_), q = await spotOf(B, e);
    await does('a click elsewhere keeps it', () => B.mouse.click(q.x, q.y));
    check('it has the new words', info(t.id).text === 'sotto voce', JSON.stringify(info(t.id)));
    check('and what was clicked is selected', await soon(async () => !(await chosen(B)) && !!(await B.evaluate(() => window.__player.note() ?? window.__player.range()))));
    await same('changed by the other one', A, B);
    await does('undone', () => B.keyboard.press('Control+z'));
    check('the old words are back', info(t.id).text === 'gab dolce\n2nd line');
    // deleted while somebody is writing in it
    at = await spotOf(A, info(t.id));
    await A.mouse.dblclick(at.x, at.y);
    check('open again', await soon(async () => (await box(A))?.mine));
    at = await spotOf(B, info(t.id));
    await B.mouse.click(at.x, at.y, { button: 'right' });
    await does('deleted from the menu', async () => { await B.locator('[role=menuitem]', { hasText: 'Delete' }).click(); });
    check('it is gone', !info(t.id).ok);
    check('so the box closes', await soon(async () => !(await box(A))));
    await does('undone', () => B.keyboard.press('Control+z'));
    check('it is back', info(t.id).ok);
    // nothing typed
    await clickNote(A, n);
    await quiet('Esc and an empty box write nothing', async () => { await button('expression'); await A.keyboard.press('Escape'); await button('expression'); await A.keyboard.press('Delete'); await A.keyboard.press('Enter'); });
    await clickNote(A, n);
    await button('rehearsal');
    check('a mark counts on', await soon(async () => (await box(A))?.value.length > 0), JSON.stringify(await box(A)));
    await does('and is kept as it is', () => A.keyboard.press('Enter'));
    await clickNote(A, n);
    await does('expression beside them', async () => { await button('expression'); await A.keyboard.type('espr.'); await A.keyboard.press('Enter'); });
    await clickNote(A, n);
    await does('another staff text there', async () => { await button('staff'); await A.keyboard.type('div.'); await A.keyboard.press('Enter'); });
    check('all four are there', list().length === were + 4, JSON.stringify(list()).slice(0, 400));
    const last = await soon(async () => (await chosen(A))?.text === 'div.');
    check('the last one is selected', last);
    await does('emptied, it goes', async () => { await A.keyboard.press('F2'); await soon(async () => (await box(A))?.mine); await A.keyboard.press('Delete'); await A.keyboard.press('Enter'); });
    check('only that one', list().length === were + 3);
    await same('texts at the end', A, B);
    // the menu bar
    const top = (t) => A.locator('#menubar button', { hasText: t }), entry = (t) => A.locator('.menu [role=menuitem]', { hasText: t }), open = () => A.evaluate(() => [...document.querySelectorAll('.menu:not([hidden])')].map((m) => m.innerText.split('\n')[0]));
    await A.keyboard.press('Escape'); await A.keyboard.press('Escape');
    await soon(async () => !(await A.evaluate(() => window.__player.note())));
    await top('Add').click(); await entry('Text').hover();
    check('nothing selected: no staff text', await entry('Staff text').isDisabled());
    await A.keyboard.press('Escape'); await A.keyboard.press('Escape'); await A.keyboard.press('Escape');
    check('Esc closes the menus', !(await open()).length, JSON.stringify(await open()));
    await clickNote(A, n);
    await top('File').click();
    check('File has the scores first', (await open())[0] === 'Your scores', JSON.stringify(await open()));
    await A.screenshot({ path: path.join(out, `${name}-menu-file.png`) });
    await top('Edit').hover();
    check('pointing at Edit opens that one', await soon(async () => (await open())[0] === 'Undo'), JSON.stringify(await open()));
    await A.keyboard.press('ArrowRight');
    check('the right arrow opens View', (await open())[0] === 'Palettes', JSON.stringify(await open()));
    check('what is on is ticked', await entry('Palettes').getAttribute('aria-current') === 'true');
    await top('Add').hover(); await entry('Measures').hover();
    check('Measures opens beside it', await soon(() => entry('Insert bars...').isVisible()));
    await entry('Text').hover(); await soon(() => entry('Staff text').isVisible());
    await A.screenshot({ path: path.join(out, `${name}-menu-add.png`) });
    await entry('Staff text').click();
    check('Staff text opens the box', await soon(async () => (await box(A))?.mine));
    await does('and writes one', async () => { await A.keyboard.type('from the menu'); await A.keyboard.press('Enter'); });
    await soon(async () => (await chosen(A))?.text === 'from the menu');
    await does('Edit, Delete takes it away', async () => { await top('Edit').click(); await entry('Delete').click(); });
    await does('Edit, Undo brings it back', async () => { await top('Edit').click(); await entry('Undo').click(); });
    await same('by menu', A, B);
    // the title and the others at the top
    for (const [style, name] of [['title', 'Title'], ['subtitle', 'Subtitle'], ['composer', 'Composer']]) {
        const had = list().find((x) => x.style === style);
        await top('Add').click(); await entry('Text').hover(); await A.locator('.menu [role=menuitem]', { hasText: new RegExp(`^${name}$`) }).click();
        check(`${name} opens the box`, await soon(async () => (await box(A))?.mine && (await box(A)).value === (had?.text ?? name)), JSON.stringify([had, await box(A)]));
        await does(`the ${style} is written`, async () => { await A.keyboard.press('Control+a'); await A.keyboard.type(`Our ${style}`); if (style === 'title') await A.screenshot({ path: path.join(out, `${name}.png`) }); await A.keyboard.press('Enter'); });
        check(`and there is one ${style}`, list().filter((x) => x.style === style).map((x) => x.text).join() === `Our ${style}`, JSON.stringify(list()).slice(0, 300));
    }
    await same('title, subtitle and composer', A, B);
    const title = list().find((x) => x.style === 'title');
    await soon(async () => (await chosen(A))?.style === 'composer');
    await A.evaluate(() => document.querySelector('#score').scrollTo(0, 0)); await A.screenshot({ path: path.join(out, `${name}-title.png`) });
    let pt = await spotOf(B, info(title.id));
    await B.mouse.dblclick(pt.x, pt.y);
    check('a double click opens the title', await soon(async () => (await box(B))?.value === 'Our title'), JSON.stringify(await box(B)));
    await does('the other one changes it', async () => { await B.keyboard.type('Their title'); await B.keyboard.press('Enter'); });
    await does('and deletes it', async () => { await soon(async () => (await chosen(B))?.text === 'Their title'); await B.keyboard.press('Delete'); });
    check('no title now', !list().some((x) => x.style === 'title'));
    await does('undone', () => B.keyboard.press('Control+z'));
    await same('the title is back', A, B);
    // the header: what is saved, and the menu of Share
    check('an opened file is saved at once', opened[1] === 'Saved' && opened[0].length > 0, JSON.stringify(opened));
    check('and then Saved', await soon(async () => (await head(A))[1] === 'Saved'), JSON.stringify(await head(A)));
    const share = async (text) => { await A.click('#share'); await A.locator('.menu [role=menuitem]', { hasText: new RegExp(`^${text}$`) }).click(); };
    await A.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await share('Copy link');
    check('Copy link', await soon(async () => (await A.textContent('#toast')) === 'Link copied') && /\/\?score=[\w-]+$/.test(await A.evaluate(() => navigator.clipboard.readText())));
    await command(A, '#offline'); check('offline, it says so', await soon(async () => (await head(A))[1] === 'Offline'), JSON.stringify(await head(A)));
    await command(A, '#offline'); check('and online again', await soon(async () => (await head(A))[1] === 'Saved'), JSON.stringify(await head(A)));
    await A.click('#comments-open'); check('the comments open', await A.isVisible('#comments')); await A.click('#comments-open'); check('and close', !(await A.isVisible('#comments')));
    // offline
    await A.evaluate(() => document.querySelector('#offline').click()); await clickNote(A, n); await button('system'); await A.keyboard.type('offline'); await A.keyboard.press('Enter');
    check('offline it is drawn at once', await soon(async () => (await chosen(A))?.text === 'offline'));
    await does('and sent later', () => A.evaluate(() => document.querySelector('#offline').click()));
    await same('after going online', A, B);
}

if (!PART || PART === 'view') {
    // Ctrl+wheel zooms the score around the mouse, not the browser
    {
        const at = () => A.evaluate(() => { const c = document.querySelectorAll('#pages canvas')[0], r = c.getBoundingClientRect(); return { zoom: window.__player.zoom(), fy: (400 - r.top) / r.height, dpr: devicePixelRatio, width: innerWidth }; });
        await A.evaluate(() => document.querySelector('#score').scrollTo(0, 150)); await A.mouse.move(650, 400);
        const a = await at();
        await A.keyboard.down('Control'); await A.mouse.wheel(0, -100); await A.keyboard.up('Control');
        await until('zoomed in', async () => (await at()).zoom > a.zoom, 5000).catch(() => {}); await sleep(200);
        const b = await at();
        check('Ctrl+wheel zooms in, and what is under the mouse stays there', b.zoom > a.zoom * 1.1 && b.zoom < a.zoom * 1.4 && Math.abs(b.fy - a.fy) < .005 && b.dpr === a.dpr && b.width === a.width, JSON.stringify([a, b]));
        check('the footer says so', (await A.textContent('#zoom')).includes(`${Math.round(b.zoom * 100)}%`));
        await A.mouse.move(650, 20); await A.keyboard.down('Control'); await A.mouse.wheel(0, 100); await A.keyboard.up('Control');
        await until('zoomed out', async () => Math.abs((await at()).zoom - a.zoom) < .01, 5000).catch(() => {});
        check('and out again, also over the top bar', Math.abs((await at()).zoom - a.zoom) < .01, JSON.stringify(await at()));
        await A.evaluate(() => document.querySelector('#score').scrollTo(0, 0));
    }
    const R = await Engine.create('line');
    R.load(live.snapshot(id, 0));
    const lineRef = new Client(R, live.snapshot(id, 0), 0, { snapshotEvery: 1e9 });
    let seen = 0;
    const at = (n, line) => { for (const c of live.editsSince(id, seen)) { lineRef.receive(c); seen++; } R.s.setView(line); R.relayout(); return JSON.parse(R.s.noteInfo(n)); };
    const isLine = (p) => p.evaluate(() => window.__player.line());
    /** Clicks a note where it should be drawn. */
    async function press(p, n, modifiers = []) {
        const line = !!(await isLine(p)), i = at(n, line), before = await p.evaluate(() => window.__player.noteReplies());
        const spot = await p.evaluate((i) => {
            const c = document.querySelectorAll('#pages canvas')[i.page], k = .08 * window.__player.zoom(), r = () => c.getBoundingClientRect();
            document.querySelector('#score').scrollBy(r().left + i.x * k - 600, r().top + i.y * k - 450);
            return { x: r().left + (i.x + i.w / 2) * k, y: r().top + (i.y + i.h / 2) * k };
        }, i);
        await p.keyboard.down('Shift').then(() => p.keyboard.up('Shift'));
        await p.mouse.move(spot.x, spot.y);
        for (const m of modifiers) await p.keyboard.down(m);
        await p.mouse.click(spot.x, spot.y);
        for (const m of modifiers) await p.keyboard.up(m);
        await until('answer to a click', () => p.evaluate((k) => window.__player.noteReplies() > k, before), 10000);
    }
    const noteOf = (p) => p.evaluate(() => window.__player.note()?.id), severalOf = (p) => p.evaluate(() => window.__player.several().map((n) => n.id));
    const settled = (p) => until('sent', async () => !(await status(p)).pending);
    const soon = async (f) => { try { await until('', f, 15000); return true; } catch { return false; } };
    const last = () => live.editsSince(id, live.lastNo(id) - 1)[0];

    check('it starts with pages', !(await isLine(A)) && !(await isLine(B)));
    await command(B, '#line');
    await until('the line', () => isLine(B));
    const wheel = async (shift) => {         // zoomed in, so that there is somewhere to go both ways
        const at = () => B.evaluate(() => { const s = document.querySelector('#score'); return [s.scrollLeft, s.scrollTop, s.scrollHeight - s.clientHeight]; });
        await B.evaluate(() => document.querySelector('#score').scrollTo(0, 0)); await B.mouse.move(700, 400);
        if (shift) await B.keyboard.down('Shift'); await B.mouse.wheel(0, 200); await sleep(300); if (shift) await B.keyboard.up('Shift');
        return at();
    };
    for (let i = 0; i < 3; i++) await command(B, '#zoom-in');
    await sleep(300);
    const along = await wheel(false), upDown = await wheel(true);
    check('the wheel goes along the line, with Shift up and down', along[0] > 100 && along[1] === 0 && upDown[0] === 0 && (upDown[1] > 0 || upDown[2] < 1), JSON.stringify([along, upDown]));
    for (let i = 0; i < 3; i++) await command(B, '#zoom-out');
    await B.evaluate(() => document.querySelector('#score').scrollTo(0, 0)); await sleep(500);
    const strips = await B.evaluate(() => [...document.querySelectorAll('#pages canvas')].map((c) => { const r = c.getBoundingClientRect(); return [r.left, r.right, r.top, r.height]; }));
    check('one line without gaps', strips.length > 1 && strips.every((s, i) => !i || (Math.abs(s[0] - strips[i - 1][1]) < .02 && s[2] === strips[0][2] && s[3] === strips[0][3])), JSON.stringify(strips.slice(0, 4)));
    check('only for oneself', !(await isLine(A)));
    // notes that can be clicked in both views
    const all = R.notes().filter((n) => n.type === 'note' && !n.tied), clear = (n, line) => { const i = at(n.id, line); return i.ok && i.staffKind === 'notes' && JSON.parse(R.s.noteAt(i.page, i.x + i.w / 2, i.y + i.h / 2)).id === n.id; };
    const chords = [...new Map(all.map((n) => [`${n.tick}/${n.staff}/${n.voice}`, n])).values()];
    const near = chords.filter((n) => n.measure < 12).slice(0, 60), inLine = near.filter((n) => clear(n, true)), ok = inLine.filter((n) => clear(n, false));
    const far = chords.slice(-30).filter((n) => clear(n, true)).at(-1);
    for (const n of [ok[0], far, ok[1]]) { await press(B, n.id); check(`a note in bar ${n.measure + 1} is where it is drawn`, await noteOf(B) === n.id, JSON.stringify([n.id, await noteOf(B)])); }
    await B.screenshot({ path: path.join(out, `${name}-line.png`) });

    const picks = [ok[0], ok[2], ok[3]].map((n) => n.id), were = picks.map((n) => at(n, false).pitch);
    await press(B, picks[0]); await press(B, picks[1], ['Control']); await press(B, picks[2], ['Control']);
    check('three notes picked', JSON.stringify(await severalOf(B)) === JSON.stringify(picks), JSON.stringify([picks, await severalOf(B)]));
    await until('the other window shows them', () => A.evaluate(() => window.__player.others().some((o) => o.boxes.length === 3)), 5000).then(() => check('the other person sees all three', true), () => check('the other person sees all three', false));
    await B.screenshot({ path: path.join(out, `${name}-picked.png`) });
    let n0 = live.lastNo(id);
    await B.keyboard.press('ArrowUp'); 
    check('the arrow moves them all, in one edit', await soon(() => live.lastNo(id) === n0 + 1 && picks.every((n, i) => at(n, false).pitch === were[i] + 1)), JSON.stringify([were, picks.map((n) => at(n, false).pitch), last()]));
    check('they stay picked', (await severalOf(B)).length === 3);
    await B.keyboard.press('Shift+KeyS'); 
    check('all get a staccato dot', await soon(() => picks.every((n) => at(n, false).marks?.includes('staccato'))), JSON.stringify(last()));
    await same('an edit in each view', A, B);
    await B.keyboard.press('Control+z'); await B.keyboard.press('Control+z'); 
    check('one undo each', await soon(() => picks.every((n, i) => at(n, false).pitch === were[i] && !at(n, false).marks?.includes('staccato'))));
    await press(B, picks[0]); await press(B, picks[1], ['Control']); await press(B, picks[1], ['Control']);
    check('Ctrl+click again takes it out', !(await severalOf(B)).length && await noteOf(B) === picks[0], JSON.stringify(await severalOf(B)));
    // the same with pages, while the other one changes something
    await press(A, picks[0]); await press(A, picks[1], ['Control']); await press(A, picks[2], ['Control']);
    await press(B, ok[1].id); await B.keyboard.press('ArrowDown');
    await A.keyboard.press('Delete'); 
    check('Delete takes them all', await soon(() => picks.every((n) => !at(n, false).ok)), JSON.stringify(last()));
    await same('deleted in one, changed in the other', A, B);
    await A.keyboard.press('Control+z'); 
    check('and undo brings them back', await soon(() => picks.every((n, i) => at(n, false).pitch === were[i])));

    // the playback cursor, and the way back
    await same('and back again', A, B);
    await press(B, far.id);
    check('the last note is selected', await soon(async () => await noteOf(B) === far.id), JSON.stringify([far.id, await noteOf(B)]));
    const box = await B.evaluate(() => { const r = document.querySelector('#cursor').getBoundingClientRect(), n = document.querySelector('#note').getBoundingClientRect(); return [r.left, n.left, r.height]; });
    check('the playback cursor stands at the note', Math.abs(box[0] - box[1]) < 40 && box[2] > 20, JSON.stringify(box));
    await command(B, '#line'); await until('pages', async () => !(await isLine(B))); await sleep(800);
    const seenNote = await B.evaluate(() => { const r = document.querySelector('#note').getBoundingClientRect(); return [r.top, window.innerHeight]; });
    check('back to pages, still at the same music', seenNote[0] > 0 && seenNote[0] < seenNote[1], JSON.stringify(seenNote));
    await command(B, '#line'); await until('the line', () => isLine(B));
    await B.reload(); await online(B);
    if (await B.evaluate(() => !!window.__player.line())) { const f = await B.evaluate(() => { const s = document.querySelector('#score'); return [window.__player.zoom(), s.scrollHeight - s.clientHeight, s.clientHeight - document.querySelector('#pages canvas').offsetHeight]; }); check('the line opens as high as the window, from 100% to 150%', f[0] >= 1 && f[0] <= 1.5 && (f[0] === 1 || f[1] <= 1) && (f[0] === 1.5 || f[2] < 60), JSON.stringify(f)); }
    check('the view is remembered', !!(await isLine(B)));
    await same('at the end', A, B);
}

// Comments: attached to the music, gone with it, edited only by who wrote them.
if (!PART || PART === 'comments') {
    const soon = async (f) => { try { await until('', f, 15000); return true; } catch { return false; } };
    const cards = (p) => p.evaluate(() => [...document.querySelectorAll('#comment-list li')].map((l) => ({ id: l.dataset.id, where: l.querySelector('.where').textContent, texts: [...l.querySelectorAll('.words')].map((w) => w.textContent), by: [...l.querySelectorAll('.by b')].map((w) => w.textContent), edits: [...l.querySelectorAll('button')].filter((b) => b.textContent === 'Edit').length })));
    const marks = (p) => p.evaluate(() => [...document.querySelectorAll('.comment-mark')].map((m) => m.dataset.id));
    const press = (p, text, n = 0) => p.locator('#comments button', { hasText: new RegExp(`^${text}$`) }).nth(n).click();
    const type = async (p, text) => { await p.locator('#comments textarea').fill(text); await p.keyboard.press('Enter'); };
    const blur = (p) => p.evaluate(() => document.activeElement.blur());
    const one = spots[0], n1 = await clickNote(A, one);
    await command(A, '#comment');
    await A.waitForSelector('#comments textarea');
    const typed = live.lastNo(id);
    await A.keyboard.type('Too high for <b>Sarah</b>? abc');          // letters write no notes here
    await A.keyboard.press('Enter');
    check('the comment is in the list', await soon(async () => (await cards(A))[0]?.texts[0] === 'Too high for <b>Sarah</b>? abc'), JSON.stringify(await cards(A)));
    check('typing it changed no music', live.lastNo(id) === typed);
    check('the other one sees its marker', await soon(async () => (await marks(B)).length === 1));
    check('and the count', await B.textContent('#comments-open') === '1');
    await B.locator('.comment-mark').first().click();
    const [b1] = await cards(B);
    check('a click on the marker opens it', b1?.by[0] === 'Ann' && b1.where.startsWith(`Bar ${n1.bar}, `), JSON.stringify(b1));
    check('only who wrote it can edit it', b1?.edits === 0 && (await cards(A))[0].edits === 1);
    await press(B, 'Reply'); await type(B, 'Fine for me');
    check('a reply arrives', await soon(async () => (await cards(A))[0]?.texts[1] === 'Fine for me'), JSON.stringify(await cards(A)));
    await press(A, 'Edit'); await type(A, 'Too high?');
    check('an edit arrives', await soon(async () => (await cards(B))[0]?.texts[0] === 'Too high?'));
    await A.screenshot({ path: path.join(out, `${name}-comments.png`) });
    // the server doesn't take an edit under another name
    const { VERSION } = await import('../src/protocol.ts'), ws = new WebSocket(`ws://127.0.0.1:${live.port}/api/scores/${id}/live`, await eve()), got = [];
    ws.onmessage = (d) => got.push(JSON.parse(String(d.data)));
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ type: 'hello', version: VERSION, have: live.lastNo(id), name: 'Eve' }));
    ws.send(JSON.stringify({ type: 'comment', n: 1, change: { do: 'edit', id: b1.id, text: 'no', name: 'Eve' } }));
    check('nor does the server allow it', await soon(() => got.some((m) => m.type === 'commented')) && got.find((m) => m.type === 'comments').all.length === 2 && !got.some((m) => m.type === 'comment'));
    ws.close();

    await press(B, 'Resolve');
    check('anybody can resolve it, then its marker goes', await soon(async () => !(await marks(A)).length && !(await cards(A)).length));
    await A.check('#comments-resolved');
    check('resolved ones can be shown', (await cards(A)).length === 1);
    await press(A, 'Reopen');
    check('and reopened', await soon(async () => (await marks(B)).length === 1));

    // on a bar: it stays when a note is written there, and moves with the music
    await clickNote(B, one);
    follow();
    const bar = E.notes().filter((x) => x.measure === 2 && x.staff === 0)[0], r = JSON.parse(E.s.barRange(bar.tick, 0)).boxes[0];
    const free = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((fx) => [-0.05, 0.1, 0.3, 0.6].map((fy) => [r.x + r.w * fx, r.y + r.h * fy])).find(([x, y]) => !JSON.parse(E.s.noteAt(r.page, x, y)).ok && JSON.parse(E.s.hitTest(r.page, x, y)).ok);
    const to = await B.evaluate(({ page, x, y }) => { const c = document.querySelectorAll('#pages canvas')[page], k = .08 * window.__player.zoom(), q = () => c.getBoundingClientRect(); document.querySelector('#score').scrollBy(0, q().top + y * k - 450); return { x: q().left + x * k, y: q().top + y * k }; }, { page: r.page, x: free[0], y: free[1] });
    await B.mouse.click(to.x, to.y, { button: 'right' });
    await B.locator('.menu button', { hasText: 'Comment...' }).click();
    await B.waitForSelector('#comments textarea');
    await type(B, 'This whole bar');
    check('a comment on a bar', await soon(async () => (await cards(A)).some((c) => c.texts[0] === 'This whole bar' && c.where.startsWith('Bar 3, '))), JSON.stringify(await cards(A)));
    const ofBar = async (p) => (await cards(p)).find((c) => c.texts[0] === 'This whole bar'), ofNote = async (p) => (await cards(p)).find((c) => c.texts[0] === 'Too high?');
    await clickNote(A, one); await A.keyboard.press('Insert');
    await A.locator('#bars-ok').click();
    check('both move when a bar comes before them', await soon(async () => (await ofBar(B))?.where.startsWith(n1.bar > 3 ? 'Bar 3, ' : 'Bar 4, ') && (await ofNote(B))?.where.startsWith(`Bar ${n1.bar + 1}, `)), JSON.stringify(await cards(B)));

    // gone with its note, back with undo
    const again = await clickNote(A, one);
    check('it is the same note', again.id === n1.id);
    await A.keyboard.press('Delete');
    check('it goes with its note', await soon(async () => !(await ofNote(A)) && !(await ofNote(B)) && !!(await ofBar(B))), JSON.stringify(await cards(B)));
    await A.keyboard.press('Control+z');
    check('and undo brings it back', await soon(async () => !!(await ofNote(A)) && (await ofNote(B))?.texts[1] === 'Fine for me'));
    // another voice gives the note another id
    await clickNote(A, one); await A.keyboard.press('Control+Alt+Digit2');
    await sleep(600);
    check('it follows its note to another voice', await soon(async () => !!(await ofNote(A)) && !!(await ofNote(B))), JSON.stringify([await cards(A), applied.at(-1)]));
    await A.keyboard.press('Control+z'); await sleep(600);
    check('and back', await soon(async () => !!(await ofNote(A)) && !!(await ofNote(B))));
    await same('the scores agree', A, B);

    // offline: kept and sent later
    await A.evaluate(() => document.querySelector('#offline').click());
    await A.locator('#comment-list li', { hasText: 'This whole bar' }).getByRole('button', { name: 'Reply' }).click(); await type(A, 'Written offline');
    check('offline it is shown at once', await soon(async () => (await ofBar(A))?.texts[1] === 'Written offline') && !(await ofBar(B)).texts[1]);
    await A.evaluate(() => document.querySelector('#offline').click()); await online(A);
    check('and sent once there is a connection', await soon(async () => (await ofBar(B))?.texts[1] === 'Written offline'));
    await B.reload(); await online(B);
    check('comments are there after a reload', await soon(async () => (await marks(B)).length === 2));
    await command(B, '#comments-open');
    await B.locator('#comment-list li', { hasText: 'Too high?' }).getByRole('button', { name: 'Delete' }).first().click();
    check('Delete asks once more', !!(await ofNote(B)));
    await press(B, 'Really delete\\?');
    check('anybody can delete, with the replies', await soon(async () => !(await ofNote(A)) && (await marks(A)).length === 1));
    await B.screenshot({ path: path.join(out, `${name}-comments-2.png`) });
    await clickNote(A, one); await A.keyboard.press('ArrowUp');       // so that everybody compares once more
    await same('at the end', A, B);
}

if (!PART || PART === 'sound') {
    // Notes sound when A selects, moves or types them. Listens for a while and tells the loudness and the half steps from `midi`.
    const hear = (p, midi, ms = 700) => p.evaluate(async ({ midi, ms }) => {
        const a = window.__tap; if (!a) return { loud: 0, off: null };
        const d = new Float32Array(a.fftSize), rate = a.context.sampleRate, t0 = performance.now(); let loud = 0, best = null, first = null;
        for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 25))) {
            a.getFloatTimeDomainData(d);
            const rms = Math.hypot(...d.subarray(0, 4096)) / 64;
            if (rms > 1e-3) first ??= Math.round(performance.now() - t0);
            if (rms > loud) { loud = rms; best = d.slice(); }
        }
        if (!best || loud < 1e-4) return { loud, off: null };
        // autocorrelation at the periods of the pitches around the expected one
        const like = (m) => { const lag = rate / (440 * 2 ** ((m - 69) / 12)), i = Math.floor(lag), f = lag - i; let s = 0, e = 0;
            for (let k = 0; k + i + 1 < best.length; k++) { const y = best[k + i] * (1 - f) + best[k + i + 1] * f; s += best[k] * y; e += y * y; } return s / Math.sqrt(e || 1); };
        const steps = [-3, -2, -1, 0, 1, 2, 3];
        return { loud, first, off: steps.reduce((x, y) => (like(midi + y) > like(midi + x) ? y : x)) };
    }, { midi, ms });
    follow();
    const own = pitched.map(where).filter((x) => x.ok && !x.grace && x.pitch > 52 && x.pitch < 80), one = own[0], two = own.find((x) => x.pitch !== one.pitch) ?? own[1];
    const quiet = async () => { await sleep(1800); };
    await A.evaluate(() => { window.__soundLater = false; });
    await clickNote(A, one);
    check('the sounds load by themselves', !!await until('ready', () => A.evaluate(() => window.__player.audio().isReady), 60000).catch(() => false));
    check('nothing says so, and nothing plays', await A.evaluate(() => document.querySelector('#play').getAttribute('aria-label') === 'Play' && !/Loading/.test(document.querySelector('#status').textContent)));
    await quiet();
    let h = hear(A, two.pitch, 3000); await clickNote(A, two); h = await h;
    console.log(`     selecting a note: heard ${h.first} ms after the test began to click`);
    const row = []; for (let i = 0; i < 6; i++) { await sleep(700); const n = [one, two][i % 2], q = hear(A, n.pitch, 900); await clickNote(A, n); row.push((await q).loud); }
    check('one after the other they all sound', row.every((x) => x > 1e-3), JSON.stringify(row));
    check('a selected note sounds, at its pitch', h.loud > 1e-3 && h.off === 0, JSON.stringify([two.pitch, h]));
    await quiet();
    const now = (await A.evaluate(() => window.__player.note())).pitch;
    h = hear(A, now + 1); await A.keyboard.press('ArrowUp'); h = await h;
    check('moved up it sounds a half step higher', h.loud > 1e-3 && h.off === 0, JSON.stringify([now, h]));
    await quiet();
    await type(A, ['n']); await until('writing', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
    const n0 = live.lastNo(id); await type(A, ['5', 'g']); await until('typed', () => live.lastNo(id) > n0, 5000).catch(() => {});
    follow();
    await quiet();
    const typedNote = applied.at(-1), pitchAt = typedNote.pitch;
    h = hear(A, pitchAt, 3000); await A.keyboard.press('g'); h = await h;       // on a big score some edits take a second
    check('a typed note sounds', h.loud > 1e-3 && h.off === 0, JSON.stringify([pitchAt, h]));
    await type(A, ['Escape']);
    await quiet();
    h = await hear(A, 60, 300);
    check('then it is quiet', h.loud < 1e-3, JSON.stringify(h));
    check('B hears nothing of it', await B.evaluate(() => window.__player.audio().state) === 'off');
    // edited since the sounds were made: Play makes the tracks again, and then a selected note keeps quiet
    await A.evaluate(() => { window.__old = window.__player.audio().prepared; });
    await A.click('#play');
    check('Play after that uses new tracks', !!await until('plays', () => A.evaluate(() => { const a = window.__player.audio(); return a.isRunning && a.prepared !== window.__old; }), 20000).catch(() => false));
    await A.click('#play');
    await same('sounds change nothing in the score', A, B, C);
}

if (!PART || PART === 'playback') {
    // Where Play starts. The position of a tick is asked from our own copy: E has the same score.
    follow();
    const tl = () => JSON.parse(E.s.timeline()).entries, st = () => A.evaluate(() => ({ ms: window.__player.state().posMs, tick: window.__player.startTick(), y: document.querySelector('#score').scrollTop }));
    // of a bar, the first time it is played, and of the one played after it
    const msOf = (tick) => tl().find((x) => x.tick === tick).ms, msAfter = (tick) => { const l = tl(); return l[l.findIndex((x) => x.tick === tick) + 1]?.ms ?? Infinity; };
    const own = pitched.map(where).filter((x) => x.ok && !x.grace && x.bar > 2), one = own.find((x) => E.bars().bars[x.bar - 1][1] < x.tick) ?? own[0];
    const bars = E.bars().bars;
    await clickNote(A, one); await sleep(200);
    let s = await st();
    check('a selected note is where Play starts', s.tick === one.tick && s.ms > msOf(bars[one.bar - 1][1]) - 1 && s.ms < msAfter(bars[one.bar - 1][1]) + 1, JSON.stringify([s, one.tick]));
    await A.keyboard.press('ArrowRight'); await sleep(200);
    const next = await A.evaluate(() => window.__player.note());
    s = await st();
    check('the arrow takes it along', next.tick > one.tick && s.tick === next.tick, JSON.stringify([s, next]));
    // an empty spot: just inside the bar line at the end of the bar, above the notes' heads
    const spot = await A.evaluate((n) => { const c = document.querySelectorAll('#pages canvas')[n.page], r = c.getBoundingClientRect(), k = (r.width / c.clientWidth) * parseFloat(c.style.height) / window.__pageH(n.page); return { x: r.left + (n.x + n.w * 1.6) * k, y: r.top + (n.y + n.h / 2) * k }; }, where(one)).catch(() => null);
    if (spot) {
        await A.mouse.click(spot.x, spot.y); await sleep(300);
        const r = await A.evaluate(() => window.__player.range());
        s = await st();
        if (r) check('an empty spot in a bar starts at the start of the bar', s.tick === r.tick && bars.some((b) => b[1] === s.tick) && Math.abs(s.ms - msOf(s.tick)) < 2, JSON.stringify([s, r.tick, msOf(s.tick)]));
        else console.log(`note ${name}: no empty spot beside the note`);
    }
    await clickNote(A, one); await sleep(200);
    // somebody adds a bar at the front: the start stays on the note
    const n0 = live.lastNo(id), before = await st();
    await B.keyboard.press('Escape'); await clickNote(B, own.find((x) => x.bar <= one.bar) ?? one);
    await B.keyboard.press('Insert'); await B.keyboard.press('Enter'); await until('a bar', () => live.lastNo(id) > n0, 8000).catch(() => {});
    await same('a bar inserted before it', A, B, C); await sleep(700);
    follow(); s = await st();
    const now = where(one);
    check('the start stays on its note', s.tick === now.tick && s.tick > before.tick && s.ms > before.ms, JSON.stringify([before, s, now.tick]));
    // while writing
    await type(A, ['n']); await until('writing', () => A.evaluate(() => !!window.__player.place()?.place), 5000);
    await clickNote(A, one); await sleep(200);
    s = await st();
    check('also while writing', s.tick === where(one).tick, JSON.stringify(s));
    const n1 = live.lastNo(id), oneTick = where(one).tick; await type(A, ['5', 'g']); await until('typed', () => live.lastNo(id) > n1, 5000).catch(() => {});
    await type(A, ['g']); await until('typed', () => live.lastNo(id) > n1 + 1, 8000).catch(() => {});
    await sleep(800); follow(); s = await st();
    const typedAt = E.notes().find((x) => x.id === applied.at(-1).r.created)?.tick;
    check('and typing takes it along', s.tick === typedAt && typedAt > oneTick, JSON.stringify([s, typedAt]));
    await type(A, ['Escape']);

    // speed: A only, and nothing in the score. What was typed may have replaced the note.
    await clickNote(A, own.find((x) => where(x).ok && where(x).tick > oneTick + 1920) ?? own.find((x) => where(x).ok)); await sleep(300);
    const slow = await st(), total = await A.evaluate(() => window.__player.state().totalMs);
    const tempo0 = await A.textContent('#tempo');
    check('the tempo is shown', /^= \d+$/.test(tempo0), tempo0);
    await A.evaluate(() => { const e = document.querySelector('#speed'); e.value = '50'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await until('half speed', () => A.evaluate(() => window.__player.speed() === 0.5), 5000).catch(() => {});
    s = await st();
    const t2 = await A.evaluate(() => window.__player.state().totalMs);
    const shown = await A.textContent('#tempo');
    check('the tempo is half as fast', Math.abs(Number(shown.slice(2)) - Number(tempo0.slice(2)) / 2) <= 1, `${tempo0} / ${shown}`);
    check('at half speed everything takes twice as long, at the same place', Math.abs(t2 / total - 2) < 0.01 && Math.abs(s.ms / slow.ms - 2) < 0.02 && s.tick === slow.tick, JSON.stringify([slow, s, total, t2]));
    const m0 = live.lastNo(id); await A.keyboard.press('ArrowUp'); await until('moved', () => live.lastNo(id) > m0, 5000).catch(() => {});
    await same('an edit at half speed', A, B, C); await sleep(700);
    check('it stays at half speed', Math.abs(await A.evaluate(() => window.__player.state().totalMs) / total - 2) < 0.05 && await B.evaluate(() => window.__player.speed()) === 1);
    // Play, with sound: from the note, at half speed, and on through another change
    await A.evaluate(() => { window.__soundLater = false; });
    const from = await st();
    await A.click('#play');
    check('Play starts at the note', !!await until('runs', () => A.evaluate(() => window.__player.audio().isRunning), 60000).catch(() => false));
    const p0 = await st(), w0 = Date.now(); await sleep(1500);
    const p1 = await st(), w1 = Date.now();
    check('and runs from there', p0.ms >= from.ms - 1 && p0.ms < from.ms + 1500 && Math.abs((p1.ms - p0.ms) / (w1 - w0) - 1) < 0.2, JSON.stringify([from, p0, p1, w1 - w0]));
    await A.evaluate(() => { const w = window.__watch = { on: true, texts: new Set(), xs: new Set(), silent: 0, longest: 0 }, a = window.__tap, d = new Float32Array(1024); let last = performance.now();
        const t = setInterval(() => { if (!w.on) return clearInterval(t); w.texts.add(document.querySelector('#play').getAttribute('aria-label')); w.xs.add(Math.round(document.querySelector('#tempo').getBoundingClientRect().x));
            a.getFloatTimeDomainData(d); const now = performance.now(); if (d.some((x) => Math.abs(x) > 1e-5)) w.silent = 0; else w.longest = Math.max(w.longest, w.silent += now - last); last = now; }, 5); });
    const c0 = Date.now();
    await A.click('#tempo'); await A.screenshot({ path: path.join(out, `${name}-speed.png`) }); await A.click('#speed-reset'); await A.keyboard.press('Escape');
    check('the popup closes', await A.locator('#speed-popup').isHidden());
    await until('full speed', () => A.evaluate(() => window.__player.speed() === 1 && window.__player.audio().isRunning && window.__player.state().playing), 30000).catch(() => {});
    const p2 = await st();
    check('back at 100% while playing: it goes on at the same place', p2.ms > p1.ms / 2 - 100 && p2.ms < p1.ms / 2 + 2500, JSON.stringify([p1, p2]));
    const took = Date.now() - c0; await sleep(700);
    const w = await A.evaluate(() => { const w = window.__watch; w.on = false; return { texts: [...w.texts], xs: [...w.xs], longest: Math.round(w.longest) }; });
    console.log(`     change of speed while playing: ${took} ms, longest silence ${w.longest} ms`);
    check('a change of speed shows nothing on the button and moves nothing', w.texts.join() === 'Pause' && w.xs.length === 1, JSON.stringify(w));
    // the metronome: loudness of its track alone
    const tracks = await A.evaluate(() => window.__player.audio().prepared.tracks.map((t) => [t.index, t.metronome, t.notes]));
    check('there is a metronome track', tracks.filter((t) => t[1]).length === 1 && tracks.find((t) => t[1])[2] > 0, JSON.stringify(tracks));
    const loud = () => A.evaluate(async () => { const a = window.__tap, d = new Float32Array(a.fftSize); let m = 0; for (const end = performance.now() + 1600; performance.now() < end; await new Promise((r) => setTimeout(r, 60))) { a.getFloatTimeDomainData(d); m = Math.max(m, Math.hypot(...d.subarray(0, 4096)) / 64); } return m; });
    // the mixer: the score's own levels first, then each part muted
    const open = () => A.evaluate(() => !document.querySelector('#mixer').hidden);
    await A.keyboard.press('F10'); const o1 = await open(); await A.keyboard.press('F10'); const o2 = await open(); await A.keyboard.press('F10');
    check('F10 opens and closes the mixer', o1 && !o2 && await open());
    const rows = () => A.evaluate(() => [...document.querySelectorAll('.strip')].map((r) => ({ key: r.dataset.key ?? null, db: Number(r.querySelector('input').value), mute: r.querySelector('.mute')?.getAttribute('aria-pressed'), solo: r.querySelector('.solo')?.getAttribute('aria-pressed') })));
    const saved = JSON.parse(E.s.audioSettings() || '{}'), r0 = await rows();
    check('the mixer has the master, each part and the metronome', r0.length === tracks.length + 1 && r0[0].key === null, JSON.stringify(r0));
    check('and starts with the levels saved in the score', Math.abs(r0[0].db - (saved.master?.volumeDb ?? 0)) < 0.06 && r0.slice(1).every((r) => Math.abs(r.db - (saved.tracks?.find((t) => `${t.partId}/${t.instrumentId}` === r.key)?.out?.volumeDb ?? 0)) < 0.06), JSON.stringify([r0, saved.tracks?.map((t) => [t.partId, t.out?.volumeDb])]));
    const setDb = (key, db) => A.evaluate(([key, db]) => { const e = [...document.querySelectorAll('.strip')].find((r) => (r.dataset.key ?? null) === key).querySelector('input'); e.value = String(db); e.dispatchEvent(new Event('input', { bubbles: true })); }, [key, db]);
    const all = await loud(); await setDb(null, -40); await sleep(400); const quietly = await loud(); await setDb(null, r0[0].db); await sleep(400);
    check('the master turns everything down', all > 1e-3 && quietly < all / 10, JSON.stringify([all, quietly]));
    await A.screenshot({ path: path.join(out, `${name} - mixer.png`) });
    for (const m of await A.$$('.strip .mute')) await m.click();
    await sleep(2500);
    const off = await loud(); await A.click('#metronome'); await sleep(300); const on = await loud(); await A.click('#metronome'); await sleep(1500); const off2 = await loud();
    check('the metronome is heard only when it is on', await A.evaluate(() => window.__player.state().playing) && on > 10 * Math.max(off, off2, 1e-5), JSON.stringify([off, on, off2]));
    // solo of one part: the others silent, muted or not; after an edit the tracks are new and the levels the same
    for (const m of await A.$$('.strip .mute')) await m.click();
    const part = tracks.filter((t) => !t[1] && t[2] > 0)[0][0];
    await (await A.$$('.strip .solo'))[part].click(); await setDb(r0[part + 1].key, -60); await sleep(2500);
    const hush = await loud(); await setDb(r0[part + 1].key, 6); await sleep(300);
    check('a solo part at the bottom of its slider: next to nothing is heard', hush < all / 20, JSON.stringify([hush, all]));
    await A.click('#stop'); const m1 = live.lastNo(id);
    await clickNote(A, own.find((x) => where(x).ok)); await A.keyboard.press('ArrowUp'); await until('moved', () => live.lastNo(id) > m1, 5000).catch(() => {});
    await same('an edit with the mixer open', A, B, C); await A.click('#play');
    await until('plays again', () => A.evaluate(() => window.__player.audio().isRunning), 30000).catch(() => {});
    const r1 = await rows();
    check('the levels stay after an edit', r1[part + 1].db === 6 && r1[part + 1].solo === 'true', JSON.stringify(r1));
    await setDb(r0[part + 1].key, -60); await sleep(2500);
    const hush2 = await loud();
    check('and are still what is heard', hush2 < all / 20, JSON.stringify([hush2, all]));
    check('they are kept in this browser', await A.evaluate((id) => JSON.parse(localStorage.getItem(`mixer:${id}`) ?? 'null')?.tracks, id).then((t) => t?.[r0[part + 1].key]?.db === -60));
    await A.click('#mixer-reset'); const r2 = await rows();
    check('Reset goes back to the levels of the score', JSON.stringify(r2) === JSON.stringify(r0) && await A.evaluate((id) => localStorage.getItem(`mixer:${id}`), id) === null, JSON.stringify([r0, r2]));
    await A.click('#mixer-open');
    await A.click('#stop'); await sleep(300); s = await st();
    check('Stop goes back to the start', s.ms === 0 && s.tick === null, JSON.stringify(s));
    await A.screenshot({ path: path.join(out, `${name} - playback.png`) });
    // a range plays only its parts, a note everything
    const parts = await A.evaluate(() => window.__player.audio().prepared.tracks.map((t) => ({ key: t.key, staff: t.staff, staves: t.staves, metronome: t.metronome })));
    const heard = () => A.evaluate(() => Object.entries(window.__player.mix().tracks).filter(([k, t]) => !t.muted && !k.startsWith('999/')).map(([k]) => k).sort());
    const partsOf = (from, n) => parts.filter((t) => !t.metronome && t.staff < from + n && t.staff + t.staves > from).map((t) => t.key).sort();
    follow(); const v = where(own.find((x) => where(x).ok));
    await clickNote(A, v); await sleep(200); const everyone = await heard(); const vMs = (await st()).ms;
    check('with a note selected everyone plays', everyone.length === parts.filter((t) => !t.metronome).length, JSON.stringify(everyone));
    await A.keyboard.press('Shift+ArrowRight'); await until('a range', () => A.evaluate(() => !!window.__player.range()), 5000).catch(() => {}); await sleep(200);
    let g = await A.evaluate(() => window.__player.range());
    check('with a range only its part plays', JSON.stringify(await heard()) === JSON.stringify(partsOf(g.staff, g.staves)) && partsOf(g.staff, g.staves).length < everyone.length, JSON.stringify([g.staff, g.staves, await heard()]));
    await setDb(partsOf(g.staff, g.staves)[0], -60);
    await A.click('#play'); await until('plays', () => A.evaluate(() => window.__player.audio().isRunning), 20000).catch(() => {}); await sleep(1000);
    const alone = await loud();
    // a click while it plays only jumps there, as on desktop: the range stays, and still only its part plays
    const p3 = await st(), spot2 = await A.evaluate((n) => { const c = document.querySelectorAll('#pages canvas')[n.page]; let r = c.getBoundingClientRect(); const k = (r.width / c.clientWidth) * parseFloat(c.style.height) / window.__pageH(n.page); document.querySelector('#score').scrollBy(0, r.top + n.y * k - 450); r = c.getBoundingClientRect(); return { x: r.left + (n.x + n.w / 2) * k, y: r.top + (n.y + n.h / 2) * k }; }, v);
    await A.mouse.click(spot2.x, spot2.y); await sleep(250);
    const p4 = await st(), g2 = await A.evaluate(() => window.__player.range());
    check('a click while it plays jumps there and selects nothing', p4.ms < p3.ms && Math.abs(p4.ms - vMs) < 900 && g2?.a === g.a && g2?.b === g.b && JSON.stringify(await heard()) === JSON.stringify(partsOf(g.staff, g.staves)) && await A.evaluate(() => window.__player.state().playing), JSON.stringify([p3, p4, vMs, g2]));
    const bars2 = tl().map((x) => x.ms), hop = async (key) => { const from = (await st()).ms; await A.keyboard.press(key); await sleep(120); return [from, (await st()).ms]; };
    const [f1, t1] = await hop('Control+ArrowRight'), nextBar = bars2.find((x) => x > f1 + 1), [f2, t3] = await hop('ArrowRight');
    check('the arrows move the music by a bar or a beat, not the selection', Math.abs(t1 - nextBar) < 400 && t3 > f2 + 120 && t3 < nextBar + (bars2.find((x) => x > nextBar + 1) ?? 1e9) - nextBar + 400 && (await A.evaluate(() => window.__player.range()))?.a === g.a, JSON.stringify([f1, t1, nextBar, f2, t3]));
    await A.click('#play'); await clickNote(A, v); await A.click('#play'); await until('plays', () => A.evaluate(() => window.__player.audio().isRunning), 20000).catch(() => {}); await sleep(1000);
    const together = await loud();
    check('the others were silent, and play when a note is selected', together > 1e-4 && alone < together / 20, JSON.stringify([alone, together]));
    await A.click('#play'); await clickNote(A, v); await A.evaluate(() => document.querySelector('#mixer-reset').click());
    await A.keyboard.press('Shift+ArrowRight'); await sleep(200);
    for (const key of ['Shift+ArrowDown', 'Shift+ArrowUp']) {
        await A.keyboard.press(key); await sleep(300); g = await A.evaluate(() => window.__player.range());
        check(`${key}: the parts of ${g.staves} staves play`, JSON.stringify(await heard()) === JSON.stringify(partsOf(g.staff, g.staves)), JSON.stringify([g.staff, g.staves, await heard()]));
    }
    // played, paused, and the range made longer at its end: from its start again
    await A.keyboard.press('Shift+ArrowRight'); await sleep(200); const s0 = await st(), g3 = await A.evaluate(() => window.__player.range());
    await A.click('#play'); await until('plays', () => A.evaluate(() => window.__player.audio().isRunning), 20000).catch(() => {}); await sleep(900); await A.click('#play'); await sleep(200);
    const s1 = await st(), end = where(own.findLast((x) => where(x).ok && where(x).page === v.page && where(x).staff === v.staff) ?? v);
    const at2 = await A.evaluate((n) => { const c = document.querySelectorAll('#pages canvas')[n.page]; let r = c.getBoundingClientRect(); const k = (r.width / c.clientWidth) * parseFloat(c.style.height) / window.__pageH(n.page); document.querySelector('#score').scrollBy(0, r.top + n.y * k - 450); r = c.getBoundingClientRect(); return { x: r.left + (n.x + n.w / 2) * k, y: r.top + (n.y + n.h / 2) * k }; }, end);
    await A.keyboard.down('Shift'); await A.mouse.click(at2.x, at2.y); await A.keyboard.up('Shift'); await sleep(300);
    const s2 = await st(), g4 = await A.evaluate(() => window.__player.range());
    check('Shift+click after a pause: Play starts at the start of the range', s1.ms > s0.ms + 500 && s2.tick === g4.tick && (g4.tick !== g3.tick || Math.abs(s2.ms - s0.ms) < 2), JSON.stringify([s0, s1, s2, g3.tick, g4.tick]));
    await clickNote(A, v); await sleep(200);
    check('and everyone again after that', (await heard()).length === everyone.length);
    // only the score scrolls: between the bars and the panels
    {
        const area = () => A.evaluate(() => { const s = document.querySelector('#score'), r = s.getBoundingClientRect(), p = document.querySelector('#palette'); return { top: s.scrollTop, end: s.scrollHeight - s.clientHeight, screen: s.clientHeight, room: [Math.round(r.top) - document.querySelector('header').offsetHeight, Math.round(r.bottom - document.querySelector('footer').getBoundingClientRect().top), Math.round(r.left) - p.offsetWidth], page: [scrollX, scrollY, document.documentElement.scrollHeight - innerHeight] }; });
        const a0 = await area();
        check('the score area ends at the toolbar, the footer and the palette, and the window does not scroll', a0.room.every((x) => Math.abs(x) <= 1) && a0.page.every((x) => x === 0), JSON.stringify(a0));
        const press = async (k) => { await A.keyboard.press(k); await sleep(100); return area(); };
        const home = await press('Home'), down = await press('PageDown'), end = await press('End'), up = await press('PageUp');
        check('Home, Page Down, End and Page Up', home.top === 0 && Math.abs(down.top - Math.min(home.end, home.screen * 0.9)) < 2 && Math.abs(end.top - end.end) < 2 && (end.end < 2 || up.top < end.top), JSON.stringify([home, down, end, up]));
    }
    // pages side by side
    const pages = () => A.evaluate(() => { const c = [...document.querySelectorAll('#pages canvas')].slice(0, 3).map((x) => x.getBoundingClientRect()), h = document.querySelector('header').getBoundingClientRect();
        return { n: c.length, x: c.map((r) => Math.round(r.left)), y: c.map((r) => Math.round(r.top)), header: [Math.round(h.left), Math.round(h.top), Math.round(h.width)], width: document.documentElement.clientWidth, sx: Math.round(document.querySelector('#score').scrollLeft) }; });
    await command(A, '#sideways'); await sleep(300);
    const beside = await pages();
    if (beside.n > 1) {
        check('the pages are side by side, the toolbar stays', beside.x[1] > beside.x[0] && beside.y[1] === beside.y[0] && beside.header.join() === [0, 0, beside.width].join(), JSON.stringify(beside));
        const seen = () => A.evaluate(() => { const r = document.querySelector('#cursor').getBoundingClientRect(); const top = document.querySelector('header').offsetHeight, bottom = document.querySelector('#score').getBoundingClientRect().bottom;
            return r.left >= 0 && r.right <= innerWidth && r.top >= top && (r.bottom <= bottom || r.height > bottom - top - 40 && r.top < top + 40); });      // a system can be taller than the window: then from its top
        await A.evaluate(() => window.__player.seekTo(window.__player.state().totalMs * 0.9)); await A.click('#play'); await until('plays', () => A.evaluate(() => window.__player.audio().isRunning), 20000).catch(() => {}); await sleep(500);
        const last = await pages();
        check('playing scrolls sideways to the page', await seen() && last.sx > 0 && last.header[0] === 0, JSON.stringify(last));
        await A.click('#play');
        await A.screenshot({ path: path.join(out, `${name} - sideways.png`) });
        follow(); const some = own.filter((x) => where(x).ok && where(x).page > 0)[0];
        if (some) { await A.evaluate((n) => { const c = document.querySelectorAll('#pages canvas')[n.page], r = c.getBoundingClientRect(); document.querySelector('#score').scrollBy(r.left - 40, 0); }, where(some));
            const got = await clickNote(A, some); check('a click hits its note there too', got?.id === some.id, JSON.stringify([got?.id, some.id])); }
        for (let i = 0; i < 4; i++) await command(A, '#zoom-out');
        await A.mouse.move(600, 400); const x0 = await A.evaluate(() => { document.querySelector('#score').scrollTo(0, 0); return document.querySelector('#score').scrollLeft; }); await A.mouse.wheel(0, 300); await sleep(300);
        const w1 = await A.evaluate(() => [document.querySelector('#score').scrollLeft, document.querySelector('#score').scrollWidth > document.querySelector('#score').clientWidth, document.querySelector('#score').scrollHeight > document.querySelector('#score').clientHeight + 1]);
        if (w1[1] && !w1[2]) check('the wheel goes sideways', w1[0] > x0, JSON.stringify(w1)); else console.log(`note ${name}: no room to try the wheel`);
        for (let i = 0; i < 4; i++) await command(A, '#zoom-in');
    }
    await command(A, '#sideways'); await sleep(200);
    const below = await pages();
    check('and below each other again', below.n < 2 || (below.y[1] > below.y[0] && below.x[1] === below.x[0]), JSON.stringify(below));
    await same('nothing of it is in the score', A, B, C);
}

// 8. The drift check itself: a client with a wrong hash is told.
const ws = new WebSocket(`ws://127.0.0.1:${live.port}/api/scores/${id}/live`, await eve()), got = [];
ws.onmessage = (e) => got.push(JSON.parse(e.data));
await new Promise((r) => { ws.onopen = r; });
await same('still the same at the end', A, B, C);
ws.send(JSON.stringify({ type: 'hello', version: 'other', have: 0 }));
await until('refused', () => got.some((m) => m.type === 'refused'));
const { VERSION } = await import('../src/protocol.ts');
ws.send(JSON.stringify({ type: 'hello', version: VERSION, have: live.lastNo(id) }));
ws.send(JSON.stringify({ type: 'hash', at: live.lastNo(id), hash: 'wrong' }));
check('another version is refused and a differing copy is noticed', await until('drift', () => got.some((m) => m.type === 'drift'), 5000).catch(() => false));
ws.close();
await sleep(1000);
reports.length = 0;
follow();
const end2 = E.notes().filter((n) => n.type === 'note' && n.staff === spots[0].staff).map(where).find((n) => n.ok);
await same('everyone reloaded after that and agrees', A, B, C);
await clickNote(A, end2); await A.keyboard.press('ArrowUp');
await same('and goes on editing', A, B, C);

if (AUDIO) {
    await A.click('#play');
    await until('sound', () => A.evaluate(() => window.__player.audio().isReady && window.__player.audio().isRunning), 60000);
    await A.click('#play');
    await clickNote(A, bar[0]); await A.keyboard.press('ArrowUp'); await sleep(300);
    const old = await A.evaluate(() => { window.__old = window.__player.audio().prepared; return !!window.__old; });
    await A.click('#play');
    check('playing after an edit uses new tracks', old && await until('new tracks', () => A.evaluate(() => { const a = window.__player.audio(); return a.isReady && a.isRunning && a.prepared !== window.__old; }), 20000).catch(() => false));
}
check(`clicks hit their notes (${missed} of ${clicks} missed)`, missed <= clicks * 0.1);
if (differed.size) console.log(`note ${name}: copies differed and were loaded again after edits ${[...differed].join(', ')}`);
check('no errors in any window', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close(); await vite.close(); await live.close();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

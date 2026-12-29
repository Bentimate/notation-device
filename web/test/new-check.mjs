// The New score window in a real browser: choose instruments, create, write the first note, a second person joins.
// Usage (Docker): node --no-warnings web/test/new-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { crowd } from '../../server/test/crowd.ts';
import { createServer } from 'vite';
const { startServer } = await import('../../server/server.ts');
import { Client, Engine, root } from '../../engine/test/replay-lib.mjs';
/** One that is in the menu bar: what its item does. */
const command = async (p, id) => { await p.waitForFunction((id) => !document.querySelector(id).disabled, id); await p.evaluate((id) => document.querySelector(id).click(), id); };

const out = path.join(root, 'build/live');
fs.mkdirSync(out, { recursive: true });
let failed = 0;
const check = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} new score: ${what}${ok ? '' : ' ' + detail}`); if (!ok) failed++; };
const until = async (what, f, ms = 30000) => {
    for (const end = Date.now() + ms; ;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mscz-new-'));
const live = await startServer({ dir });
process.env.MSCZ_LIVE_PORT = String(live.port);
const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: path.join(dir, 'vite'), server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}/`;
const browser = await chromium.launch({ args: ['--no-sandbox'] }), errors = [], accounts = await crowd(live);
async function open(url, picks = true, name = 'Ann') {
    const context = await browser.newContext({ viewport: { width: 1300, height: 950 } }), score = new URL(url).searchParams.get('score');
    if (score) await accounts.share(score, name);
    await accounts.enter(context, name, base);
    const p = await context.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (c) => { if (c.type() === 'error' || c.text().startsWith('engine:')) errors.push(c.text()); });
    // the "Save as" window can't be clicked from here: a stand-in, or none, as in Firefox
    await p.addInitScript((picks) => {
        window.__soundLater = true;
        window.__saved = []; window.__pick = 'ok';
        window.showSaveFilePicker = picks ? async (o) => {
            window.__asked = o;
            if (window.__pick === 'cancel') throw new DOMException('cancelled', 'AbortError');
            const parts = [];
            return { createWritable: async () => { if (window.__pick === 'full') throw new Error('no room'); return { write: async (b) => { parts.push(...new Uint8Array(await b.arrayBuffer())); }, close: async () => { window.__saved.push(parts); } }; } };
        } : undefined;
    }, picks);
    await p.goto(url);
    await p.waitForFunction(() => window.__player);
    return p;
}
const online = (p, people = 1) => until('online', () => p.evaluate((n) => { const s = window.__player?.live(); return s?.state === 'online' && !s.pending && s.people === n; }, people));
const chosen = (p) => p.locator('#new-chosen span').allTextContents();
const idOf = (p) => new URL(p.url()).searchParams.get('score');
/** The score as an engine of our own sees it. */
async function onServer(id) {
    const e = await Engine.create('check'), c = new Client(e, live.snapshot(id, 0), 0, { snapshotEvery: 1e9 });
    for (const cmd of live.editsSince(id, 0)) c.receive(cmd);
    return e;
}

const A = await open(base);
await until('engine', () => A.locator('#new').isEnabled(), 60000);
await command(A, '#new');
await until('instruments', () => A.locator('#new-found button').count());
const texts = (q) => A.locator(q).allTextContents(), categories = () => texts('#new-categories button'), found = () => texts('#new-found button');
const marked = () => A.locator('#new-categories [aria-pressed=true]').textContent();
check('it opens on Common, at our own category', await A.inputValue('#new-family') === 'common' && await marked() === 'Acapella' && (await categories())[0] === 'Acapella'
    && (await found()).join() === 'Soprano,Mezzo-soprano,Alto,Tenor,Baritone,Bass,Drum Kit (large),Piano', JSON.stringify(await found()));
await A.screenshot({ path: path.join(out, 'new-family.png') });
for (const i of ['Drum Kit (large)', 'Piano', 'Bass', 'Soprano', 'Alto']) await A.locator('#new-found').getByRole('button', { name: i, exact: true }).click();
check('voices go on top, then piano, then drums', (await chosen(A)).join() === 'Soprano,Alto,Bass,Piano,Drum Kit (large)', JSON.stringify(await chosen(A)));
for (let i = 5; i--;) await A.locator('#new-chosen li').nth(0).getByTitle('Remove').click();
await A.selectOption('#new-order', { label: 'Orchestra' });
await A.locator('#new-categories button', { hasText: 'Woodwinds' }).click();
check('the next one is Woodwinds', (await found()).length === 10 && !(await found()).includes('Piano'), JSON.stringify(await found()));
const common = await categories();
await A.locator('#new-categories button', { hasText: 'Vocals' }).click();
check('a category shows only its instruments', (await found()).includes('Alto') && !(await found()).includes('Flute') && await marked() === 'Vocals', JSON.stringify(await found()));
await A.selectOption('#new-family', { label: 'Jazz' });
check('another family has its own categories', JSON.stringify(await categories()) !== JSON.stringify(common) && (await categories()).includes('Woodwinds'), JSON.stringify(await categories()));
check('ours is only in Common', !(await categories()).includes('Acapella'));
await A.locator('#new-categories button', { hasText: 'Woodwinds' }).click();
await A.selectOption('#new-family', { label: 'All instruments' });
check('all of them', (await categories()).length === 12 && await marked() === 'Woodwinds' && (await found()).length > 150, String((await found()).length));
await A.focus('#new-search');
await A.keyboard.type('n');                          // N writes notes, but not from here
check('typing goes to the search field', await A.inputValue('#new-search') === 'n');
await A.click('#new-create');
check('no instrument: says so', await A.textContent('#new-error') === 'Choose an instrument' && await A.locator('#new-score').isVisible());
for (const t of ['violoncello', 'piano', 'violin', 'violin', 'bb clarinet']) { await A.fill('#new-search', t); await A.press('#new-search', 'Enter'); }
check('each goes to its place in the order', JSON.stringify(await chosen(A)) === JSON.stringify(['Clarinet in B♭', 'Piano', 'Violin 1', 'Violin 2', 'Violoncello']), JSON.stringify(await chosen(A)));
await A.locator('#new-chosen li').nth(1).getByTitle('Move down').click();
await A.keyboard.press('Enter');                     // the focus moved along
check('moved by hand', (await chosen(A)).indexOf('Piano') === 3, JSON.stringify(await chosen(A)));
await A.selectOption('#new-order', { label: 'Choir' });
await A.selectOption('#new-order', { label: 'Orchestra' });
await A.locator('#new-chosen li').nth(0).getByTitle('Remove').click();
check('sorted again, and one removed', JSON.stringify(await chosen(A)) === JSON.stringify(['Piano', 'Violin 1', 'Violin 2', 'Violoncello']), JSON.stringify(await chosen(A)));
await A.fill('#new-search', '');
await A.fill('#new-title', 'First "song"');
await A.fill('#new-composer', 'Somebody');
await A.selectOption('#new-key', '-3');
await A.selectOption('#new-time', 'other');
await A.fill('#new-time-other', '11/9');
await A.fill('#new-bpm', '96');
await A.fill('#new-bars', '12');
await A.screenshot({ path: path.join(out, 'new-window.png') });
await A.click('#new-create');
check('a wrong time signature: says so', await A.textContent('#new-error') === 'Not a time signature');
await A.selectOption('#new-time', '3/4');
const t0 = Date.now();
await A.click('#new-create');
const id = await until('the address', () => idOf(A), 10000).catch(async (x) => { console.log(errors, await A.textContent('#new-error'), await A.textContent('#status')); await A.screenshot({ path: path.join(out, 'new-failed.png') }); throw x; });
await online(A);
await until('drawn', () => A.locator('#pages canvas').count());
console.log(`     created and open in ${Date.now() - t0} ms`);
await A.waitForTimeout(800);
await A.screenshot({ path: path.join(out, 'new-score.png') });
const e = await onServer(id), first = JSON.parse(e.s.noteInfo(e.notes()[0].id)), info = JSON.parse(e.s.symbolInfo(first.id, ''));
check('the title is in view', await A.evaluate(() => document.querySelector('#score').scrollTop) === 0);
check('as chosen', e.bars().bars.length === 12 && info.key === -3 && info.time === '3/4' && info.tempo?.bpm === 96, JSON.stringify(info));
check('title in the app and in the score', (await A.textContent('#status')) === 'First "song"' && e.xml().includes('Somebody'), await A.textContent('#status'));

// the first notes, by mouse and keyboard
const box = await A.locator('#pages canvas').first().boundingBox(), page = JSON.parse(e.s.renderPage(0));
await A.mouse.click(box.x + (first.x + first.w / 2) * box.width / page.width, box.y + (first.y + first.h / 2) * box.height / page.height);
await until('selected', async () => /bar 1/.test(await A.textContent('#note-name')));
await A.keyboard.press('n');
await A.keyboard.type('5ceg');
await A.keyboard.press('Escape');
const B = await open(`${base}?score=${id}`, false, 'Kim');
await online(B, 2); await online(A, 2);
await B.waitForTimeout(500);
const after = await onServer(id), sung = after.notes().filter((n) => n.type === 'note').map((n) => n.pitch);
check('the first notes are written, in the key', JSON.stringify(sung.map((p) => p % 12)) === JSON.stringify([0, 3, 7]), JSON.stringify(sung));
check('the second person has the same title', (await B.textContent('#status')) === 'First "song"');

// a copy on one's own computer: the same score as on the server, by the button and by Ctrl+S, also with a syllable half typed
const downloaded = async (p, how) => {
    const [d] = await Promise.all([p.waitForEvent('download'), how()]), f = await Engine.create('file'), bytes = fs.readFileSync(await d.path());
    f.load(bytes);
    return { name: d.suggestedFilename(), xml: f.xml(), bytes };
};
const d1 = await downloaded(B, () => command(B, '#download'));
check('the downloaded file is named after the score', d1.name === 'First _song_.mscz', d1.name);
after.load(after.save());
check('and holds the same as the server', d1.xml === after.xml() && d1.xml.includes('<pitch>'));
await A.mouse.click(box.x + (first.x + first.w / 2) * box.width / page.width, box.y + (first.y + first.h / 2) * box.height / page.height);
await until('selected', () => A.evaluate(() => window.__player.note() || window.__player.range()));
await A.keyboard.press('Control+l');
await until('lyrics', () => A.evaluate(() => document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA'));
await A.keyboard.type('la');
const toastIs = (t) => until(t, () => A.evaluate((x) => document.querySelector('#toast:not([hidden])')?.textContent === x, t));
await A.evaluate(() => { window.__pick = 'cancel'; });
await A.keyboard.press('Control+s'); await A.waitForTimeout(500);
check('Save as cancelled: nothing is saved', await A.evaluate(() => window.__asked.suggestedName) === d1.name && await A.evaluate(() => window.__saved.length) === 0);
await A.evaluate(() => { window.__pick = 'full'; });
await command(A, '#download'); await toastIs("Can't save there");
await A.evaluate(() => { window.__pick = 'ok'; });
await A.keyboard.press('Control+s'); await toastIs('Saved');
const f2 = await Engine.create('file2'), bytes2 = Buffer.from(await A.evaluate(() => window.__saved[0]));
f2.load(bytes2);
const d2 = { xml: f2.xml(), bytes: bytes2 };
check('Save as with Ctrl+S, with the syllable that was being typed', d2.xml.includes('<text>la</text>') && !d1.xml.includes('<text>la</text>'));
await online(A, 2); await online(B, 2);
const then = await onServer(id); then.load(then.save());
check('which the others get as well', d2.xml === then.xml());
await A.keyboard.press('Control+z'); await online(A, 2);
fs.writeFileSync(path.join(out, 'downloaded.mscz'), d2.bytes);

// ---- the instruments of the open score, with a second person in it ----
const partsOf = async () => JSON.parse((await onServer(id)).s.partList()).parts, namesOf = async () => (await partsOf()).map((p) => p.name).join();
const row = (p, name) => p.locator('#new-chosen li').filter({ has: p.locator('span', { hasText: name }) }).first();
const settled = async () => { await A.waitForTimeout(100); await online(A, 2); await online(B, 2); };
const toastOf = (p) => p.evaluate(() => document.querySelector('#toast:not([hidden])')?.textContent ?? '');
await settled();
await command(A, '#instruments');
await until('its instruments', async () => (await chosen(A)).length === 4 && await A.locator('#new-found button').count());
check('the window shows what is there', (await chosen(A)).join() === 'Piano,Violin 1,Violin 2,Violoncello' && await A.textContent('#new-heading') === 'Instruments' && !await A.locator('#new-title').isVisible()
    && !await A.locator('#new-order').isVisible() && await A.textContent('#new-create') === 'OK', JSON.stringify(await chosen(A)));
const no0 = live.lastNo(id);
await A.click('#new-create'); await settled();
check('OK without a change sends nothing', live.lastNo(id) === no0 && !await A.locator('#new-score').isVisible());
await command(A, '#instruments'); await until('open', () => A.locator('#new-score').isVisible());
await A.fill('#new-search', 'oboe'); await A.press('#new-search', 'Enter');
await row(A, 'Violoncello').getByTitle('Remove').click();
await row(A, 'Violin 1').getByRole('button', { name: /^Replace/ }).click();
check('asks what replaces it', await A.textContent('#new-error') === 'Choose what replaces Violin 1');
await A.fill('#new-search', 'drum kit'); await A.press('#new-search', 'Enter');
check('not by drums', await A.textContent('#new-error') === 'Not by drums');
await A.fill('#new-search', 'bb clarinet'); await A.press('#new-search', 'Enter');
await A.screenshot({ path: path.join(out, 'instruments.png') });
await A.click('#new-create');
await until('changed', () => live.lastNo(id) > no0); await settled();
const names1 = await namesOf();
check('added, removed and replaced in one edit', live.lastNo(id) === no0 + 1 && names1.split(',').sort().join() === 'Clarinet in B♭,Oboe,Piano,Violin 2', names1);
await A.screenshot({ path: path.join(out, 'instruments-score.png') });

// B writes on the piano, and A takes it away
await B.reload(); await online(B, 2); await until('drawn', () => B.locator('#pages canvas').count()); await B.waitForTimeout(800);
const e3 = await onServer(id), sung3 = e3.notes().find((n) => n.type === 'note'), at = JSON.parse(e3.s.noteInfo(sung3.id)), bb = await B.locator('#pages canvas').nth(at.page).boundingBox();
await B.mouse.click(bb.x + (at.x + at.w / 2) * bb.width / page.width, bb.y + (at.y + at.h / 2) * bb.height / page.height);
await until('selected', async () => /bar 1/.test(await B.textContent('#note-name')));
await B.keyboard.press('n');
await until('writing', async () => await B.getAttribute('#write', 'aria-pressed') === 'true');
await settled();
await command(A, '#instruments'); await until('open again', async () => (await chosen(A)).length === 4);
await row(A, 'Piano').getByTitle('Remove').click();
await A.click('#new-create');
check('its music goes: asks first', await A.textContent('#new-error') === 'Remove Piano and its music?' && await A.textContent('#new-create') === 'Remove' && await A.locator('#new-score').isVisible());
await A.screenshot({ path: path.join(out, 'instruments-remove.png') });
await A.click('#new-create');
await until('told', async () => await toastOf(B) === 'Piano was removed');
await settled();
check('the other one is told, and writes no longer', await B.getAttribute('#write', 'aria-pressed') === 'false' && !(await namesOf()).includes('Piano') && !await toastOf(A), await toastOf(A));
await B.keyboard.type('c'); await settled();
await A.keyboard.press('Control+z'); await settled();
const back = await onServer(id);
check('undone: it is back with its notes', (await namesOf()) === names1 && back.notes().filter((n) => n.type === 'note').map((n) => n.pitch).join() === sung.join(), await namesOf());
check('no errors with instruments', !errors.length, errors.join('\n'));

// another one, from inside an open score; and the way back
await command(B, '#new');
await until('instruments', () => B.locator('#new-found button').count());
check('the window starts empty again', (await chosen(B)).length === 0 && await B.inputValue('#new-title') === 'Untitled score');
await B.keyboard.press('Escape');
check('Esc closes it', !await B.locator('#new-score').isVisible());
await command(B, '#new');
await B.fill('#new-search', 'drum kit'); await B.press('#new-search', 'Enter');
await B.fill('#new-title', '');
await B.press('#new-title', 'Enter');               // Enter in a field creates
const second = await until('another address', () => { const x = idOf(B); return x && x !== id ? x : null; });
await online(B); await online(A);
check('a score of its own', (await onServer(second)).bars().bars.length === 32 && live.lastNo(second) === 0);
// the server is gone: the score is here all the same
await B.route('**/api/scores?*', (r) => r.abort());
check('no errors so far', !errors.length, errors.join('\n')); errors.length = 0;
await command(B, '#new');
await B.fill('#new-search', 'flute'); await B.press('#new-search', 'Enter');
await B.click('#new-create');
await until('sharing failed', async () => (await B.textContent('#status')) === 'Not saved');
check('not on the server: open here, to share later', !idOf(B) && await B.locator('#share').isEnabled() && await B.locator('#pages canvas').count() > 0);
await B.unroute('**/api/scores?*');
await command(B, '#share');
check('and says so', /Click Share/.test(await B.textContent('#toast')));
const third = await until('shared later', () => idOf(B));
await online(B);
check('shared later', (await onServer(third)).bars().bars.length === 32);
for (let i = errors.length; i--;) if (/ERR_FAILED|Failed to fetch/.test(errors[i])) errors.splice(i, 1);
check('no errors', !errors.length, errors.join('\n'));
await browser.close(); await vite.close(); await live.close();
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);

// Usage (Docker): node --no-warnings web/test/sound-check.mjs <score.mscz>
// The mixer's sound menu, by ear: records what is heard with the instruments' own sounds, with another sound from the start, with
// a change while it plays, and after Reset. About 40 s.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { root } from '../../engine/test/replay-lib.mjs';
const file = process.argv[2], name = path.basename(file, '.mscz').trim();
let failed = 0;
const check = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ' ' + detail}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-'));
const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: tmp, server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const b = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const p = await b.newPage({ viewport: { width: 1300, height: 950 } }), errors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (c) => { if (c.location().url.endsWith('/api/me')) return;        // there is no server here
    if (c.type() === 'error' || c.text().startsWith('[audio')) errors.push(c.text()); });
await p.addInitScript(() => { const W = window.AudioWorkletNode; window.AudioWorkletNode = class extends W { constructor(...a) { super(...a); window.__node = this; } }; });
await p.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`); await p.waitForFunction(() => window.__player);
await p.setInputFiles('#file', file);
await p.waitForFunction(() => window.__player?.state().spans > 0, null, { timeout: 60000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await p.click('#mixer-open');
const menus = p.locator('.strip .sound');
await p.waitForFunction(() => document.querySelector('.strip .sound:enabled'), null, { timeout: 60000 });
const list = await p.evaluate(() => window.__player.audio().sounds.map((g) => [g.name, g.sounds.map((x) => [x.id, x.name])]));
const parts = await menus.count(), all = list.flatMap((g) => g[1]);
console.log(`     ${parts} parts; ${all.length} sounds in ${list.length} groups: ${list.map((g) => `${g[0]} ${g[1].length}`).join(', ')}`);
check('the sounds have names and groups', all.length > 100 && all.every((x) => /^\d+\/\d+$/.test(x[0]) && x[1]));
const organ = all.find((x) => /church organ|pipe organ|drawbar/i.test(x[1])) ?? all.find((x) => x[0] === '0/19');
const column = (n) => p.locator('.menu').nth(n), entry = (n, text) => column(n).getByRole('menuitem', { name: text, exact: true });
/** As with the mouse: the button, over its categories, a click on the sound. */
async function pick(button, id) {
    await button.click();
    if (!id) return entry(0, 'Automatic').click();
    const [group, sounds] = list.find((g) => g[1].some((x) => x[0] === id)), path = group.split(': ');
    for (const [n, text] of path.entries()) { await entry(n, text).hover(); await column(n + 1).waitFor(); }
    await entry(path.length, sounds.find((x) => x[0] === id)[1]).first().click();
}
const choose = async (id) => { for (let i = 0; i < parts; i++) await pick(menus.nth(i), id); };
/** From the first note: 4 s of sound, as energy per band of the spectrum. `during`: after 2 s of playing, before recording. */
const from = await p.evaluate(() => window.__player.noteTimes()[0] ?? 0);
async function hear(during) {
    await p.evaluate((ms) => window.__player.seekTo(ms), from); await sleep(200);
    await p.click('#play');
    await p.waitForFunction(() => window.__player.audio().isReady && window.__player.audio().isRunning, null, { timeout: 60000, polling: 20 });
    await sleep(2000);
    let jump = 0;
    if (during) {
        const at = () => p.evaluate(() => [window.__player.audio().positionNow(), performance.now()]);
        const x = await at(); await during(); await sleep(300); const y = await at();
        jump = (y[0] - x[0]) - (y[1] - x[1]);
    }
    await p.evaluate(() => window.__node.port.postMessage({ type: 'record' })); await sleep(3000);
    const r = await p.evaluate(async () => {
        const n = window.__node, rec = await new Promise((res) => { n.port.addEventListener('message', (e) => { if (e.data.type === 'recording') res(e.data); }); n.port.start(); n.port.postMessage({ type: 'stopRecord' }); });
        const rate = window.__player.audio().ctx.sampleRate, ctx = new OfflineAudioContext(1, rec.l.length, rate), buf = ctx.createBuffer(1, rec.l.length, rate);
        buf.copyToChannel(new Float32Array(rec.l), 0);
        let quiet = 0, longest = 0; for (const v of rec.l) { quiet = Math.abs(v) < 1e-5 ? quiet + 1 : 0; longest = Math.max(longest, quiet); }
        // bands a third of an octave wide, 60 Hz to 12 kHz, by Goertzel over windows
        const bands = [], W = 4096, l = rec.l;
        for (let f = 60; f < 12000; f *= 2 ** (1 / 12)) { const c = 2 * Math.cos(2 * Math.PI * f / rate); let e = 0;
            for (let s = 0; s + W <= l.length; s += W * 2) { let a = 0, q = 0; for (let k = 0; k < W; k++) { const t = l[s + k] * (0.5 - 0.5 * Math.cos(2 * Math.PI * k / W)) + c * a - q; q = a; a = t; } e += a * a + q * q - c * a * q; }
            bands.push(Math.log10(e + 1e-6)); }
        return { bands, silence: longest / rate, loud: l.reduce((m, v) => Math.max(m, Math.abs(v)), 0) };
    });
    await p.click('#play'); await sleep(300);
    return { ...r, jump };
}
const apart = (x, y) => { const m = (a) => a.reduce((s, v) => s + v, 0) / a.length, mx = m(x.bands), my = m(y.bands); return Math.sqrt(m(x.bands.map((v, i) => (v - mx - y.bands[i] + my) ** 2))); };
const own = await hear(), again = await hear();
await choose(organ[0]);
const organs = await hear();
await choose('');
const live = await hear(() => choose(organ[0]));
await p.click('#mixer-reset');
const reset = await hear();
const d = { again: apart(own, again), organs: apart(own, organs), liveToOrgan: apart(live, organs), liveToOwn: apart(live, own), reset: apart(own, reset) };
console.log(`     difference of the spectrum, ${organ[1]}: ${JSON.stringify(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, +v.toFixed(2)])))}; clock ${live.jump.toFixed(0)} ms off after the change`);
check('something is heard', [own, organs, live, reset].every((x) => x.loud > 0.005), JSON.stringify([own, organs, live, reset].map((x) => x.loud)));
check('another sound is another sound', d.organs > 3 * d.again && d.organs > 0.2);
check('also when it is changed while playing', d.liveToOrgan < d.liveToOwn / 2);
check('and the music goes on at its place', Math.abs(live.jump) < 150, String(live.jump));
check('Reset brings back the own sounds', d.reset < d.organs / 3 && (await menus.first().textContent()) === 'Automatic');
await pick(menus.first(), organ[0]);
check('kept by part', Object.values((await p.evaluate(() => window.__player.mix())).tracks).filter((t) => t.sound === organ[0]).length === 1);
check('the button says which', (await menus.first().textContent()) === organ[1]);
// the lists: one beside the other, inside the window, and by keyboard
const texts = (n) => column(n).locator('button span').allTextContents(), focused = () => p.evaluate(() => document.activeElement.querySelector('span')?.textContent);
await menus.first().click();
check('categories first', (await texts(0)).join() === ['Automatic', ...new Set(list.map((g) => g[0].split(': ')[0]))].join(), String(await texts(0)));
check('the one in use is marked', await column(0).locator('[aria-current] span').allTextContents().then((t) => t.join() === 'Organ'));
await entry(0, 'Strings').hover(); await p.waitForFunction(() => document.querySelectorAll('.menu')[1]?.querySelectorAll('button').length > 30);
const boxes = await p.evaluate(() => [...document.querySelectorAll('.menu')].map((m) => m.getBoundingClientRect().toJSON()));
check('the sounds are beside them, inside the window', (boxes[1].left >= boxes[0].right - 4 || boxes[1].right <= boxes[0].left + 4) && boxes.every((r) => r.left >= 0 && r.top >= 0 && r.right <= 1300 && r.bottom <= 950), JSON.stringify(boxes));
await p.screenshot({ path: path.join(root, 'build/live/mixer-menu.png') });
await column(1).hover(); await p.mouse.wheel(0, 200); await sleep(200);
check('the wheel scrolls the list', await column(1).isVisible());
await entry(0, 'Synth').hover(); await p.waitForFunction(() => document.querySelectorAll('.menu')[1]?.textContent.startsWith('Lead'));
await entry(1, 'Pad').hover(); await column(2).waitFor();
check('lists in a list', (await texts(1)).join() === 'Lead,Pad,Effects' && (await texts(2)).length > 5);
await entry(0, 'Automatic').hover(); await p.waitForFunction(() => document.querySelectorAll('.menu').length === 1);
await menus.first().click();
check('the button closes it', await p.locator('.menu:visible').count() === 0);
await menus.first().click();
check('it starts at the one in use', await focused() === 'Organ', await focused());
await p.keyboard.press('ArrowRight'); check('right goes in', await focused() === organ[1], await focused());
await p.keyboard.press('ArrowLeft'); check('left goes back', await focused() === 'Organ' && await p.locator('.menu:visible').count() === 1);
await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowRight'); await p.keyboard.press('Enter');
check('Enter chooses', (await menus.first().textContent()) === list.find((g) => g[0] === 'Piano')[1][0][1], await menus.first().textContent());
await p.screenshot({ path: path.join(root, 'build/live/mixer-sounds.png') });
check('no errors', !errors.length, errors.join('\n'));
await b.close(); await vite.close();
process.exit(failed ? 1 : 0);

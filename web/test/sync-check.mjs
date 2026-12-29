// Usage (Docker): node web/test/sync-check.mjs <score.mscz>
// Is the cursor where the sound is? Records the audio engine's output in the real app and finds, for each passage, where
// that sound is in a reference: the same score rendered offline from bar 1 (render-audio.mjs checks that one against the
// note times). That place must be where the cursor was. It compares the waveform: a steady beat fits the rhythm at many shifts.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { root } from '../../engine/test/replay-lib.mjs';
const file = process.argv[2], name = path.basename(file, '.mscz').trim();
let failed = 0;
const check = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));
const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: tmp, server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const b = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const p = await b.newPage({ viewport: { width: 1300, height: 950 } });
await p.addInitScript(() => {
    const W = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends W { constructor(...a) { super(...a); window.__node = this; } };
    window.__cursor = [];
    setInterval(() => { const s = window.__player?.state(); if (s) window.__cursor.push([performance.now(), s.posMs, s.playing ? 1 : 0, window.__player.audio().ctx?.currentTime ?? 0]); }, 5);
});
await p.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`); await p.waitForFunction(() => window.__player);
await p.setInputFiles('#file', file);
await p.waitForFunction(() => window.__player?.state().spans > 0, null, { timeout: 60000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Recording from the moment the audio engine exists.
await p.evaluate(() => { window.__rec = new Promise((res) => { const t = setInterval(() => { if (!window.__node) return; clearInterval(t);
    window.__node.port.postMessage({ type: 'record' }); res(1); }, 2); }); });
const running = () => p.waitForFunction(() => window.__player.audio().isReady && window.__player.audio().isRunning, null, { timeout: 60000, polling: 20 });
const now = () => p.evaluate(() => performance.now());
const total = (await p.evaluate(() => window.__player.state())).totalMs;
const PLACE = Math.min(total * 0.5, 32000), JUMP = Math.min(total * 0.2, 14000);
const runs = [], t0 = await now();
await p.click('#play');
await sleep(300);
const early = await p.evaluate(() => ({ s: window.__player.state(), ready: window.__player.audio().isReady, text: document.querySelector('#play').getAttribute('aria-label') }));
await running(); await sleep(6000);
runs.push(['first play', t0, await now()]);
await p.click('#play'); await sleep(700);
let t = await now(); await p.click('#play'); await sleep(5000); runs.push(['pause, then play', t, await now()]);
await p.click('#play'); await sleep(700);
await p.evaluate((ms) => window.__player.seekTo(ms), PLACE); await sleep(300);
t = await now(); await p.click('#play'); await sleep(5000); runs.push(['play from another place', t, await now()]);
t = await now(); await p.evaluate((ms) => window.__player.seekTo(ms), JUMP); await sleep(5000); runs.push(['jump while playing', t + 300, await now()]);
await p.click('#play'); await sleep(700);
// as after an edit: the tracks are made again, and playing goes on from the cursor, not from bar 1
await p.evaluate((ms) => window.__player.seekTo(ms), PLACE); await sleep(300);
t = await now(); await p.evaluate(() => { void window.__player.audio().prepare(window.__player.gen()); document.querySelector('#play').click(); });
await running(); await sleep(5000); runs.push(['play after the tracks were made again', t, await now()]);
// speed changed while it plays: at the same place, and with the cursor. (Back at 100%, as the reference is.)
const speed = (v) => p.evaluate((v) => { const e = document.querySelector('#speed'); e.value = String(v); e.dispatchEvent(new Event('input')); }, v);
const at = () => p.evaluate(() => window.__player.state().posMs);
await p.click('#play'); await sleep(700); await p.evaluate((ms) => window.__player.seekTo(ms), JUMP); await sleep(300); await p.click('#play'); await running(); await sleep(500);
await speed(150); await p.waitForFunction(() => window.__player.speed() === 1.5); await sleep(1500);
const fast = await at(), tf = await now();
await speed(100); await p.waitForFunction(() => window.__player.speed() === 1); await sleep(600);
const back = await at(), tb = await now(), least = fast * 1.5, most = least + (tb - tf) * 1.5;
check(`changes of speed stay at the same place in the music (${Math.round(back - least)} ms on, ${Math.round(tb - tf)} ms later)`, back > least && back < most + 50);
t = await now(); await sleep(5000); runs.push(['after two changes of speed while playing', t, await now()]);
await p.click('#play');

// mono at ~4 kHz, as base64 of 32-bit floats
const DOWN = `(l, r, rate) => { const f = Math.round(rate / 4000), o = new Float32Array(Math.floor(l.length / f));
    for (let i = 0; i < o.length; i++) { let v = 0; for (let k = 0; k < f; k++) v += l[i * f + k] + r[i * f + k]; o[i] = v / f; }
    const b = new Uint8Array(o.buffer); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s); }`;
const floats = (s) => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const r = await p.evaluate(async (DOWN) => {
    const a = window.__player.audio(), n = window.__node, ctx = a.ctx;
    const rec = await new Promise((res) => { n.port.addEventListener('message', (e) => { if (e.data.type === 'recording') res(e.data); }); n.port.start(); n.port.postMessage({ type: 'stopRecord' }); });
    return { pcm: eval(DOWN)(rec.l, rec.r, ctx.sampleRate), rate: ctx.sampleRate, start: rec.startFrame / ctx.sampleRate, cursor: window.__cursor, latency: (ctx.outputLatency || 0) * 1000 };
}, DOWN);
const seconds = Math.ceil(Math.min(total, PLACE + 12000) / 1000);
const ref = floats(await p.evaluate(async ({ DOWN, seconds, rate }) => {
    const ctx = new OfflineAudioContext(2, rate * seconds, rate), a = window.__player.newAudio({ context: ctx });
    await a.start(); await a.prepare(window.__player.gen()); a.seek(0); a.play();
    while (a.status !== 2) await new Promise((r) => setTimeout(r, 5));
    const b = await ctx.startRendering();
    return eval(DOWN)(b.getChannelData(0), b.getChannelData(1), rate);
}, { DOWN, seconds, rate: r.rate }));
const rec = floats(r.pcm), sr = r.rate / Math.round(r.rate / 4000);
console.log(`     300 ms after pressing Play: ${JSON.stringify(early)}; output latency ${r.latency.toFixed(0)} ms`);
check('nothing plays before the sound is ready', early.ready || (!early.s.playing && early.s.posMs === 0 && early.text === 'Loading sound'));

// One passage runs on one clock, so it has one offset: windows of the passage vote together. A single window can fit a
// repeated bar just as well.
const WINDOW = Math.round(0.8 * sr), REACH = 3000, BIN = 40, BINS = 2 * REACH / BIN + 1;
/** How well the recording from sample i on fits the reference around aroundMs: best match (0..1) per 40 ms of offset. */
function fits(i, aroundMs) {
    let xx = 0; for (let k = 0; k < WINDOW; k++) xx += rec[i + k] ** 2;
    if (xx / WINDOW < 1e-8) return null;                       // silence
    const out = Array.from({ length: BINS }, () => [0, 0]);
    const lo = Math.max(0, Math.round((aroundMs - REACH) / 1000 * sr)), hi = Math.min(ref.length - WINDOW, Math.round((aroundMs + REACH) / 1000 * sr));
    for (let j = lo; j <= hi; j++) {
        let xy = 0, yy = 0; for (let k = 0; k < WINDOW; k++) { xy += rec[i + k] * ref[j + k]; yy += ref[j + k] ** 2; }
        const d = j / sr * 1000 - aroundMs, m = xy / Math.sqrt(xx * yy || 1), b = out[Math.min(BINS - 1, Math.max(0, Math.round((d + REACH) / BIN)))];
        if (m > b[0]) { b[0] = m; b[1] = d; }
    }
    return out;
}
for (const [what, from, to] of runs) {
    // cursor samples of this passage while it moved, by the audio clock
    const c = r.cursor.filter((x) => x[0] >= from && x[0] <= to && x[2] && x[3] > 0);
    const windows = [];
    for (let w = 0; w < 10; w++) {
        const x = c[Math.floor(c.length * (0.05 + w * 0.085))];
        const i = x ? Math.round((x[3] - r.start) * sr) : -1;
        const f = i >= 0 && i + WINDOW <= rec.length ? fits(i, x[1] + r.latency) : null;      // the loudspeaker is `latency` behind the engine
        if (f) windows.push(f);
    }
    // an offset may fall on the edge of two bins: each bin counts its neighbours too
    const at = (f, b) => [b - 1, b, b + 1].map((n) => f[n] ?? [0, 0]).reduce((a, z) => (z[0] > a[0] ? z : a));
    const total = Array.from({ length: BINS }, (_, b) => windows.reduce((s, f) => s + at(f, b)[0], 0) / (windows.length || 1));
    const best = total.indexOf(Math.max(...total)), next = Math.max(...total.filter((_, b) => Math.abs(b - best) > 3));
    const each = windows.map((f) => at(f, best)[1]);
    console.log(`     ${what}: heard minus cursor, ms: ${each.map((d) => d.toFixed(0)).join(' ')} (match ${total[best].toFixed(2)}, next best ${next.toFixed(2)})`);
    check(`${what}: the place in the music is clear`, windows.length >= 3 && total[best] > next + 0.05);
    check(`${what}: cursor and sound together`, windows.length >= 3 && each.every((d) => Math.abs(d) <= 100));
}
await b.close(); await vite.close(); fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

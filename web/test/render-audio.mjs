// Usage (Docker): node web/test/render-audio.mjs [--score substring] [--port 5175] [--full 60] [--solo 30] [--no-solo]
// Drives the real app (vite dev server + headless Chromium): opens each /scores/*.mscz, then renders it offline through
// the real path (score worker -> PlaybackModel -> Playback/Player -> MessagePort -> audio worklet -> FluidSynth):
//   * the first --full seconds of all tracks -> build/audio/<score>.wav
//   * for every track a solo render (only that track is added) of the first --solo seconds
// Asserts: every track is non-silent; the first 8 notes of the first track start where the engine's timeline says (+-20 ms).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const port = Number(arg('port', 5175)), only = arg('score', '');
const FULL = Number(arg('full', 60)), SOLO = Number(arg('solo', 30)), doSolo = !process.argv.includes('--no-solo');
const dir = process.env.SCORES_DIR ?? '/scores';
const SR = 48000;
const out = path.join(root, 'build/audio');
fs.mkdirSync(out, { recursive: true });

// sounds.ts hard-codes the position of AddSoundFont in `enum class Method`; keep it honest.
{
  const hdr = fs.readFileSync(path.join(root, 'third_party/musescore/src/framework/audio/common/rpc/irpcchannel.h'), 'utf8');
  const body = hdr.match(/enum class Method \{([\s\S]*?)\};/)[1].replace(/\/\/.*/g, '');
  const names = body.split(',').map((s) => s.trim().replace(/\s*=.*/, '')).filter(Boolean);
  const w = fs.readFileSync(path.join(root, 'web/src/sounds.ts'), 'utf8');
  const n = Number(w.match(/METHOD_ADD_SOUNDFONT = (\d+)/)[1]);
  if (names[n] !== 'AddSoundFont' || names[1] !== 'EngineRunning') { console.error(`sounds.ts METHOD_ADD_SOUNDFONT=${n} is ${names[n]}`); process.exit(2); }
}

const server = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'),
  server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
let failures = 0;
const check = (ok, msg) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures++; };

// ---- in the page: one offline render with a fresh engine ----
async function renderInPage(page, { seconds, onlyTrack }) {
  return page.evaluate(async ({ seconds, onlyTrack, SR }) => {
    const P = window.__player;
    const ctx = new OfflineAudioContext(2, SR * seconds, SR);
    const a = P.newAudio({ context: ctx });
    const t0 = performance.now();
    await a.start();
    const p = await a.prepare(P.gen(), onlyTrack);
    const readyMs = performance.now() - t0;
    a.seek(0);
    a.play();
    const tp = performance.now();
    while (a.status !== 2) {
      if (performance.now() - tp > 15000) throw new Error('engine never reported Running');
      await new Promise((r) => setTimeout(r, 5));
    }
    const runningMs = performance.now() - tp;
    const mem = await a.workletMemoryBytes();
    const tr = performance.now();
    const buf = await ctx.startRendering();
    const renderMs = performance.now() - tr;
    await new Promise((r) => setTimeout(r, 400));   // the engine's last events travel worklet -> worker -> here
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    const pcm = new Int16Array(L.length * 2);
    for (let i = 0; i < L.length; i++) {
      pcm[2 * i] = Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767)));
      pcm[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767)));
    }
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { b64: btoa(bin), tracks: p.tracks, stats: p.stats, modelMs: p.modelMs, addMs: p.addMs, readyMs, runningMs, renderMs, mem, timings: a.timings, status: a.status, endPos: a.pos.ms, audioIds: p.tracks.map((t) => t.audioId) };
  }, { seconds, onlyTrack, SR });
}

// ---- analysis ----
const decode = (b64) => {
  const pcm = new Int16Array(Buffer.from(b64, 'base64').buffer.slice(0));
  const n = pcm.length / 2, mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = (pcm[2 * i] + pcm[2 * i + 1]) / 65536;
  return { pcm, mono };
};
const writeWav = (file, pcm) => {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28);
  h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
};
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const peak = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const db = (x) => (x > 1e-9 ? (20 * Math.log10(x)).toFixed(1) : '-inf');
const envelope = (mono, winS) => {   // RMS per window
  const w = Math.round(SR * winS), r = [];
  for (let i = 0; i + w <= mono.length; i += w) r.push(rms(mono, i, i + w));
  return r;
};
/** zero-crossing rate -> rough spectral centre (Hz); high for noisy drums, low for bass */
const zcrHz = (mono, from, to) => {
  let c = 0;
  for (let i = from + 1; i < to; i++) if ((mono[i - 1] < 0) !== (mono[i] < 0)) c++;
  return (c / 2) / ((to - from) / SR);
};
/** Onset near `expectedMs`: the envelope (2 ms RMS, 1 ms hop) has its quietest point just before the attack; the onset is
 *  where it has climbed a quarter of the way from there to the attack's peak (within the next 60 ms). */
function onsetNear(mono, expectedMs) {
  const hop = Math.round(SR * 0.001), w = Math.round(SR * 0.002);
  const nEnv = Math.floor(mono.length / hop) - 3;
  const env = (i) => rms(mono, i * hop, i * hop + w);
  const e = (ms) => env(Math.max(0, Math.min(nEnv, Math.round(ms))));
  let lo = expectedMs - 30, loV = Infinity;
  for (let t = expectedMs - 30; t <= expectedMs + 10; t++) { const v = e(t); if (v < loV) { loV = v; lo = t; } }
  let hi = 0;
  for (let t = lo; t <= lo + 60; t++) hi = Math.max(hi, e(t));
  if (hi < loV * 2 && hi < 1e-4) return null;
  const thr = loV + 0.25 * (hi - loV);
  for (let t = lo; t <= lo + 60; t++) if (e(t) >= thr) return { ms: t, strength: hi - loV };
  return null;
}


// ---- the real transport: Play loads the SoundFont, the engine becomes the clock; click-to-play seeks it ----
async function liveCheck(f) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
  await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => window.__player);
  await page.setInputFiles('#file', path.join(dir, f));
  await page.waitForFunction(() => window.__player?.state().spans > 0, null, { timeout: 90000 });
  const total = (await page.evaluate(() => window.__player.state())).totalMs;
  const t0 = Date.now();
  await page.evaluate(() => window.__player.play());
  await page.waitForFunction(() => window.__player.audio().isReady && window.__player.audio().status === 2, null, { timeout: 60000, polling: 50 });
  const readyMs = Date.now() - t0;
  const p1 = (await page.evaluate(() => window.__player.state())).posMs;
  await new Promise((r) => setTimeout(r, 2000));
  const s2 = await page.evaluate(() => ({ ...window.__player.state(), eng: window.__player.audio().pos.ms, status: window.__player.audio().status }));
  console.log(`  live: Play -> sounding after ${readyMs} ms; position ${p1.toFixed(0)} -> ${s2.posMs.toFixed(0)} ms in 2 s (engine says ${s2.eng.toFixed(0)}), status ${s2.status}`);
  check(s2.status === 2 && s2.posMs - p1 > 1200, 'the audio engine drives the transport while playing');
  // seek latency: click-to-play calls seekTo; time until the engine reports a position near the target
  const target = total * 0.4;
  const lat = await page.evaluate(async (target) => {
    const a = window.__player.audio();
    const t = performance.now();
    window.__player.seekTo(target);
    for (;;) {
      await new Promise((r) => setTimeout(r, 2));
      if (Math.abs(a.pos.ms - target) < 250 && a.pos.at > t + 1) return performance.now() - t;
      if (performance.now() - t > 5000) return -1;
    }
  }, target);
  console.log(`  live: seek to 40% -> first position report from the new place after ${lat.toFixed(0)} ms`);
  check(lat >= 0, 'seek reaches the engine');
  await new Promise((r) => setTimeout(r, 600));
  const s3 = await page.evaluate(() => ({ ...window.__player.state(), status: window.__player.audio().status }));
  check(s3.status === 2 && Math.abs(s3.posMs - target) < 1500, `playing on from the seek (position ${s3.posMs.toFixed(0)} ms, wanted ~${target.toFixed(0)})`);
  await page.evaluate(() => window.__player.pause());
  await new Promise((r) => setTimeout(r, 400));
  const s4 = await page.evaluate(() => window.__player.audio().status);
  check(s4 === 1, `pause pauses the engine (status ${s4})`);
  await page.close();
}

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mscz') && x.includes(only)).sort()) {
  const base = f.replace(/\.mscz$/, '').replace(/[^A-Za-z0-9]+/g, '_');
  console.log(`\n== ${f}`);
  const page = await browser.newPage();
  page.on('console', (c) => { if (['error', 'warning'].includes(c.type())) console.log('  [browser]', c.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
  await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => window.__player);
  await page.setInputFiles('#file', path.join(dir, f));
  await page.waitForFunction(() => window.__player?.state().spans > 0, null, { timeout: 90000 });
  const totalMs = (await page.evaluate(() => window.__player.state())).totalMs;
  const seconds = Math.min(FULL, Math.ceil(totalMs / 1000) + 5);   // short scores: run past the end (duration = score + 3 s tail)

  // ---- full mix ----
  const full = await renderInPage(page, { seconds, onlyTrack: undefined });
  const { pcm, mono } = decode(full.b64);
  writeWav(path.join(out, `${base}.wav`), pcm);
  const mem = (full.mem / 1048576).toFixed(0);
  console.log(`  mix: ${full.tracks.length} tracks, ${full.stats.events} events (${full.stats.notes} notes), AddTrack payload ${(full.stats.payloadBytes / 1024).toFixed(0)} KB`);
  console.log(`  times: engine start ${full.timings.engineStartMs?.toFixed(0)} ms, ready (SoundFont + ${full.tracks.length} tracks) ${full.readyMs.toFixed(0)} ms [PlaybackModel ${full.modelMs.toFixed(0)} ms, tracks added ${full.addMs.toFixed(0)} ms], play -> Running ${full.runningMs.toFixed(0)} ms; render ${seconds} s took ${full.renderMs.toFixed(0)} ms; worklet memory ${mem} MB`);
  console.log(`  engine after render: status ${full.status}, position ${full.endPos.toFixed(0)} ms, track ids ${full.audioIds}`);
  const env = envelope(mono, 5);
  console.log(`  mix rms ${db(rms(mono))} dBFS, peak ${peak(mono).toFixed(3)}; rms per 5 s: ${env.map((x) => db(x)).join(' ')}`);
  const first = mono.findIndex((v) => Math.abs(v) > 1e-3);
  const firstNote = Math.min(...full.tracks.filter((t) => t.notes).map((t) => t.firstMs));
  console.log(`  first sound at ${(first / SR * 1000).toFixed(0)} ms (first note in the timeline: ${firstNote.toFixed(0)} ms)`);
  if (seconds * 1000 > totalMs + 3000 + 300) {
    check(full.status === 1 && Math.abs(full.endPos - (totalMs + 3000)) < 400, `engine paused itself at the end (status ${full.status}, position ${full.endPos.toFixed(0)} ms, score ${totalMs.toFixed(0)} ms + 3000 ms tail)`);
  }
  check(rms(mono) > 0.003, `mix is not silent (rms ${rms(mono).toFixed(4)})`);
  check(peak(mono) < 1.0, `mix does not clip (peak ${peak(mono).toFixed(3)})`);

  // ---- per-track solos ----
  if (!doSolo) { await page.close(); await liveCheck(f); continue; }
  const soloSecs = Math.min(SOLO, seconds);
  console.log(`  solo renders (${soloSecs} s each):`);
  let tracks = full.tracks.filter((t) => !t.metronome);     // muted unless it is switched on
  const rows = [];
  for (const t of tracks) {
    if (t.notes === 0) { console.log(`   [${t.index}] ${t.name}: no notes`); continue; }
    const r = await renderInPage(page, { seconds: soloSecs, onlyTrack: t.index });
    const { mono: m1 } = decode(r.b64);
    const level = rms(m1), pk = peak(m1);
    const win = envelope(m1, 5);
    const lastSample = (() => { for (let i = m1.length - 1; i >= 0; i--) if (Math.abs(m1[i]) > 1e-3) return i; return -1; })();
    const silentExpected = t.firstMs > soloSecs * 1000 - 500;
    const centre = zcrHz(m1, Math.max(0, Math.round(t.firstMs / 1000 * SR)), Math.min(m1.length, Math.round(Math.min(soloSecs * 1000, t.firstMs + 8000) / 1000 * SR)));
    rows.push({ t, level, pk, r });
    console.log(`   [${t.index}] ${t.name.padEnd(26)} ${t.sound.padEnd(10)} rms ${db(level)} dBFS peak ${pk.toFixed(3)} zcr ${centre.toFixed(0)} Hz  mem ${(r.mem / 1048576).toFixed(0)} MB  ready ${r.readyMs.toFixed(0)} ms | 5 s windows ${win.map((x) => db(x)).join(' ')}`);
    check(silentExpected || level > 0.0005, `${t.name}: non-silent (rms ${level.toFixed(5)})`);
    // onsets of the first 8 notes (>= 150 ms apart) against the engine's own note times, for the first track only
    if (t.index === tracks.find((x) => x.notes)?.index) {
      const picks = [];
      for (const s of t.starts) if (!picks.length || s - picks.at(-1) >= 150) picks.push(s);
      const res = picks.slice(0, 8).map((s) => ({ s, o: onsetNear(m1, s) }));
      const errs = res.map((x) => (x.o ? x.o.ms - x.s : NaN));
      console.log(`   onset error (ms, rendered - timeline) for ${t.name}: ${errs.map((e) => e.toFixed(0)).join(' ')}`);
      check(res.length >= 4, `${res.length} onsets to compare`);
      check(errs.every((e) => Math.abs(e) <= 20), `first ${res.length} note onsets within 20 ms of the timeline`);
    }
  }
  // listen proxy: levels far from the others
  const levels = rows.map((x) => x.level).filter((x) => x > 0).sort((a, b) => a - b);
  if (levels.length > 2) {
    const med = levels[Math.floor(levels.length / 2)];
    for (const x of rows) {
      const ratio = x.level / med;
      if (ratio < 0.25 || ratio > 4) console.log(`   note: ${x.t.name} is ${(20 * Math.log10(ratio)).toFixed(1)} dB from the median track`);
    }
  }
  await page.close();
  await liveCheck(f);
}
await browser.close();
await server.close();
console.log(failures ? `FAILED (${failures})` : 'ok');
process.exit(failures ? 1 : 0);

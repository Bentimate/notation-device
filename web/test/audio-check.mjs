// Usage (Docker): scripts/docker.sh node web/test/audio-check.mjs [--real]
// Drives MuseScore 4.7.5's audio engine (build/audio-engine/MuseAudio.js, in an AudioWorklet) from web/audio/client.js
// in headless Chromium: loads MS Basic.sf3, adds one piano track with one hand-made note (C4, 1 s, at 0.5 s), plays,
// renders ~3 s through an OfflineAudioContext (default) or a real AudioContext + worklet-side capture (--real),
// writes build/audio/check.wav and asserts: not silent, pitch ~ 261.6 Hz, onset ~ 0.5 s.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const real = process.argv.includes('--real');
const NOTE = { startMs: 500, durMs: 1000, midi: 60, dynamic: 0.6 };
const SECONDS = 3, SR = 48000;

// ---- static server: /audio -> web/audio, /audio-engine -> build/audio-engine, /sound -> MuseScore's share/sound ----
const mounts = {
  '/audio/': path.join(root, 'web/audio'),
  '/audio-engine/': path.join(root, 'build/audio-engine'),
  '/sound/': path.join(root, 'third_party/musescore/share/sound'),
};
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end('<!doctype html><title>audio-check</title>'); }
  for (const [prefix, dir] of Object.entries(mounts)) {
    if (!url.startsWith(prefix)) continue;
    const f = path.normalize(path.join(dir, url.slice(prefix.length)));
    if (!f.startsWith(dir + path.sep) || !fs.existsSync(f)) break;
    res.setHeader('Content-Type', f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
    return fs.createReadStream(f).pipe(res);
  }
  res.statusCode = 404; res.end();
});
await new Promise((r) => server.listen(Number(process.env.AUDIO_CHECK_PORT ?? 5175), '127.0.0.1', r));
const port = server.address().port;

// ---- method-id guard: client.js METHODS must match `enum class Method` in the submodule ----
{
  const hdr = fs.readFileSync(path.join(root, 'third_party/musescore/src/framework/audio/common/rpc/irpcchannel.h'), 'utf8');
  const body = hdr.match(/enum class Method \{([\s\S]*?)\};/)[1].replace(/\/\/.*/g, '');
  const names = body.split(',').map((s) => s.trim().replace(/\s*=.*/, '')).filter(Boolean);
  const { METHODS } = await import(path.join(root, 'web/audio/client.js'));
  if (JSON.stringify(names) !== JSON.stringify(METHODS)) { console.error('METHODS in client.js out of sync with irpcchannel.h'); process.exit(2); }
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
const logs = [];
page.on('console', (c) => logs.push(`[${c.type()}] ${c.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e}`));
await page.goto(`http://127.0.0.1:${port}/`);

const t0 = Date.now();
const result = await page.evaluate(async ({ real, SR, SECONDS, NOTE }) => {
  const { MuseAudioClient } = await import('/audio/client.js');
  const ctx = real ? new AudioContext({ sampleRate: SR }) : new OfflineAudioContext(2, SR * SECONDS, SR);
  const engineLog = [];
  const out = { timings: {} };
  const eng = await MuseAudioClient.create(ctx, { onLog: (lvl, t) => engineLog.push(`${lvl}: ${t}`) });
  Object.assign(out.timings, eng.timings);

  let t = performance.now();
  const sf = new Uint8Array(await (await fetch('/sound/MS%20Basic.sf3')).arrayBuffer());
  out.timings.soundFontFetchMs = performance.now() - t;
  out.soundFontBytes = sf.length;
  await eng.loadSoundFont('MS Basic.sf3', sf);
  out.timings.soundFontLoadMs = eng.timings.soundFontLoadMs;
  out.timings.soundFontPackMs = eng.timings.soundFontPackMs;

  const seq = await eng.addSequence();
  t = performance.now();
  const track = await eng.addPianoTrack(seq, 'MS Basic');
  out.timings.addTrackMs = performance.now() - t;   // creates the FluidSynth instance, loads the SoundFont into it
  out.seq = seq; out.track = track.id;
  eng.sendNotes(track, [NOTE]);
  eng.setDurationMs(seq, SECONDS * 1000);
  await eng.subscribe(seq);
  eng.play(seq);

  let samples;
  const positions = [];
  eng.onPosition = (p) => positions.push(p);
  if (real) {
    await ctx.resume();
    eng.startRecording();
    await new Promise((r) => setTimeout(r, SECONDS * 1000 + 300));
    const rec = await eng.stopRecording();
    samples = { l: Array.from(rec.l), r: Array.from(rec.r) };
  } else {
    const buf = await ctx.startRendering();
    samples = { l: Array.from(buf.getChannelData(0)), r: Array.from(buf.getChannelData(1)) };
  }
  out.mem = await eng.workletMemoryBytes();
  out.positions = { count: positions.length, first: positions[0], last: positions.at(-1) };
  out.status = eng.status;
  out.engineLog = engineLog.slice(-40);
  out.samples = samples;
  return out;
}, { real, SR, SECONDS, NOTE });
const wallMs = Date.now() - t0;
await browser.close(); server.close();

// ---- analysis ----
const L = Float32Array.from(result.samples.l), R = Float32Array.from(result.samples.r);
delete result.samples;
const mono = L.map((v, i) => 0.5 * (v + R[i]));
fs.mkdirSync(path.join(root, 'build/audio'), { recursive: true });
const wav = Buffer.alloc(44 + mono.length * 4);       // 32-bit float mono... write stereo 16-bit for easy playback
{
  const frames = L.length, data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), i * 4);
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28);
  h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(path.join(root, 'build/audio/check.wav'), Buffer.concat([h, data]));
}
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const peak = mono.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const total = rms(mono);

// onset: first 5 ms window whose RMS exceeds 10% of the loudest 5 ms window
const win = Math.round(SR * 0.005);
let maxW = 0; const wr = [];
for (let i = 0; i + win <= mono.length; i += win) { const r = rms(mono, i, i + win); wr.push(r); maxW = Math.max(maxW, r); }
const onsetIdx = wr.findIndex((r) => r > 0.1 * maxW);
const onsetS = onsetIdx * win / SR;

// pitch: autocorrelation over 0.3 s after the onset (+50 ms), lags for 80..1000 Hz, plus FFT peak
const from = Math.round((onsetS + 0.05) * SR), len = Math.round(0.3 * SR);
const seg = mono.subarray(from, from + len);
let best = 0, bestLag = 0;
const minLag = Math.floor(SR / 1000), maxLag = Math.ceil(SR / 80);
const ac = new Float64Array(maxLag + 1);
for (let lag = minLag; lag <= maxLag; lag++) {
  let s = 0; for (let i = 0; i + lag < seg.length; i++) s += seg[i] * seg[i + lag];
  ac[lag] = s;
}
const ac0 = ac.reduce((m, v) => Math.max(m, v), 0);
for (let lag = minLag + 1; lag < maxLag; lag++) {      // first strong local max (avoids octave-down picks)
  if (ac[lag] > 0.8 * ac0 && ac[lag] >= ac[lag - 1] && ac[lag] >= ac[lag + 1]) { bestLag = lag; break; }
}
// parabolic refinement
const y0 = ac[bestLag - 1], y1 = ac[bestLag], y2 = ac[bestLag + 1];
const refined = bestLag + 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2);
const f0 = SR / refined;
const target = 440 * 2 ** ((NOTE.midi - 69) / 12);

const report = {
  mode: real ? 'real AudioContext + worklet capture' : 'OfflineAudioContext',
  wallMs, soundFontBytes: result.soundFontBytes, timings: Object.fromEntries(Object.entries(result.timings).map(([k, v]) => [k, Math.round(v)])),
  workletMemoryMB: +(result.mem / 1048576).toFixed(1), positions: result.positions, status: result.status,
  rms: +total.toFixed(5), peak: +peak.toFixed(4), onsetS: +onsetS.toFixed(3), f0Hz: +f0.toFixed(2), targetHz: +target.toFixed(2),
};
console.log(JSON.stringify(report, null, 1));
const checks = [
  ['not silent (rms > 0.001)', total > 0.001],
  [`pitch within 1.5% of ${target.toFixed(1)} Hz`, Math.abs(f0 / target - 1) < 0.015],
  [`onset within 40 ms of ${NOTE.startMs / 1000} s`, Math.abs(onsetS - NOTE.startMs / 1000) < 0.04],
];
let ok = true;
for (const [name, pass] of checks) { console.log(pass ? 'PASS' : 'FAIL', name); ok &&= pass; }
if (!ok) { console.log('engine/page log:\n' + logs.join('\n') + '\n' + result.engineLog.join('\n')); }
console.log(ok ? 'ok' : 'FAILED');
process.exit(ok ? 0 : 1);

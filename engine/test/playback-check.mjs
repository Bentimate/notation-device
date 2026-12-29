// Usage (in Docker): node engine/test/playback-check.mjs <score.mscz|glob>...
// For each score: the PlaybackModel (score -> mpe events) yields events for every instrument track, with
// non-zero dynamics and expression (a note with expression 0 / minimum velocity = articulation profiles not
// loaded). Prints per track: sound id, notes, expression and dynamic range, payload size of the AddTrack message.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scores = [];
for (const a of process.argv.slice(2)) {
    if (a.includes('*')) scores.push(...fs.globSync(a).sort()); else scores.push(a);
}
if (!scores.length) { console.error('usage: playback-check.mjs <score.mscz>...'); process.exit(2); }

const { default: createScoreModule } = await import(path.join(root, 'build/engine/score.js'));
const m = await createScoreModule({ main_worker_rpcSend: () => {} });
const FS = m.FS;
const mkdirs = (dir) => { let cur = ''; for (const p of dir.split('/').filter(Boolean)) { cur += '/' + p; try { FS.mkdir(cur); } catch { /* exists */ } } };
const resDir = path.join(root, 'build/res');
const manifest = JSON.parse(fs.readFileSync(path.join(resDir, 'manifest.json'), 'utf8'));
for (const f of (Array.isArray(manifest) ? manifest : manifest.files)) {
    const rel = typeof f === 'string' ? f : f.path;
    mkdirs(path.posix.dirname('/res/' + rel));
    FS.writeFile('/res/' + rel, fs.readFileSync(path.join(resDir, rel)));
}
mkdirs('/scores');
const session = m.Session.create('/res');
if (!session) { console.error('Session.create failed'); process.exit(1); }
const audio = m.Audio.create();

let failures = 0;
const fail = (msg) => { failures++; console.log(`  FAIL: ${msg}`); };
const f2 = (x) => x.toFixed(2);

for (const p of scores) {
    console.log(`\n== ${path.basename(p)}`);
    FS.writeFile('/scores/' + path.basename(p), fs.readFileSync(p));
    const load = JSON.parse(session.loadScore('/scores/' + path.basename(p)));
    if (!load.ok) { fail('load: ' + load.error); continue; }
    const t0 = performance.now();
    const tracks = JSON.parse(audio.prepare(-1));
    const ms = performance.now() - t0;
    const stats = JSON.parse(audio.statsJson());
    console.log(`  PlaybackModel: ${tracks.length} tracks, ${stats.events} events (${stats.notes} notes), AddTrack payloads ${(stats.payloadBytes / 1024).toFixed(0)} KB, built in ${ms.toFixed(0)} ms`);
    if (!tracks.length) fail('no tracks');
    for (const t of tracks) {
        console.log(`  [${t.index}] ${t.name.padEnd(28)} ${t.instrument.padEnd(18)} ${t.sound.padEnd(12)} cat ${String(t.category).padStart(2)}  notes ${String(t.notes).padStart(5)}  expr ${f2(t.exprMin)}..${f2(t.exprMax)}  dyn ${f2(t.dynMin)}..${f2(t.dynMax)}  midi ${t.pitchMin}..${t.pitchMax}  ${(t.firstMs / 1000).toFixed(1)}..${(t.lastMs / 1000).toFixed(1)} s  ${(t.payloadBytes / 1024).toFixed(0)} KB`);
        const chords = t.name.startsWith('Chords.');
        if (!t.sound) fail(`${t.name}: no sound id`);
        if (t.notes === 0 && !chords) fail(`${t.name}: no notes`);
        if (t.notes > 0 && !(t.exprMax > 0.05)) fail(`${t.name}: expression max ${t.exprMax} (profiles not loaded?)`);
        if (t.notes > 0 && !(t.dynMax > 0)) fail(`${t.name}: nominal dynamic 0`);
    }
}
console.log(failures ? `FAILED (${failures})` : 'ok');
process.exit(failures ? 1 : 0);

// Usage (in Docker): node scripts/headless-load.mjs <score.mscz>...
// Loads build/engine/score.js, copies build/res (per manifest.json) into MEMFS /res, loads each score.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { default: createScoreModule } = await import(path.join(root, 'build/engine/score.js'));
const m = await createScoreModule();
const FS = m.FS;

function mkdirs(dir) {
    let cur = '';
    for (const part of dir.split('/').filter(Boolean)) {
        cur += '/' + part;
        try { FS.mkdir(cur); } catch (e) { /* exists */ }
    }
}

const resDir = path.join(root, 'build/res');
const manifest = JSON.parse(fs.readFileSync(path.join(resDir, 'manifest.json'), 'utf8'));
const files = Array.isArray(manifest) ? manifest : (manifest.files ?? Object.keys(manifest));
let t = performance.now();
let n = 0;
for (const f of files) {
    const rel = typeof f === 'string' ? f : (f.path ?? f.file ?? f.name);
    mkdirs(path.posix.dirname('/res/' + rel));
    FS.writeFile('/res/' + rel, fs.readFileSync(path.join(resDir, rel)));
    n++;
}
console.error(`wrote ${n} resource files in ${(performance.now() - t).toFixed(0)} ms`);

mkdirs('/scores');
t = performance.now();
const session = m.Session.create('/res');
console.error(`Session.create: ${(performance.now() - t).toFixed(0)} ms`);
if (!session) { console.error('Session.create failed'); process.exit(1); }

// Experiment hook: MSCZ_EXTRA_FONTS=dir containing fonts.json: [{file,family,bold,italic}]
if (process.env.MSCZ_EXTRA_FONTS) {
    const d = process.env.MSCZ_EXTRA_FONTS;
    mkdirs('/extra');
    for (const f of JSON.parse(fs.readFileSync(path.join(d, 'fonts.json'), 'utf8'))) {
        FS.writeFile('/extra/' + f.file, fs.readFileSync(path.join(d, f.file)));
        console.error('addFont', f.family, f.bold, f.italic, m.Session.addFont('/extra/' + f.file, f.family, !!f.bold, !!f.italic));
    }
}

for (const p of process.argv.slice(2)) {
    const dst = '/scores/' + path.basename(p);
    FS.writeFile(dst, fs.readFileSync(p));
    t = performance.now();
    const out = session.loadScore(dst);
    const j = JSON.parse(out);
    j.totalMs = Math.round(performance.now() - t);
    console.log(path.basename(p));
    console.log(JSON.stringify(j, null, 2));
}

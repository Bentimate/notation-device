// Usage (in Docker): node engine/test/render-pages.mjs <score.mscz>... [--dump DIR]
// Loads each score, renders every page with Session.renderPage and checks the recording.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
let dumpDir = null;
const scores = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dump') { dumpDir = args[++i]; }
    else if (args[i].includes('*')) { scores.push(...fs.globSync(args[i]).sort()); }   // docker.sh passes no shell glob
    else { scores.push(args[i]); }
}
if (!scores.length) { console.error('usage: render-pages.mjs <score.mscz>... [--dump DIR]'); process.exit(2); }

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
for (const f of files) {
    const rel = typeof f === 'string' ? f : (f.path ?? f.file ?? f.name);
    mkdirs(path.posix.dirname('/res/' + rel));
    FS.writeFile('/res/' + rel, fs.readFileSync(path.join(resDir, rel)));
}
mkdirs('/scores');
const session = m.Session.create('/res');
if (!session) { console.error('Session.create failed'); process.exit(1); }

const fontFiles = JSON.parse(m.Session.fontFiles());
const known = new Set(fontFiles.map((f) => f.family.toLowerCase()));
console.log(`fontFiles: ${fontFiles.length} files, ${known.size} families`);

let failures = 0;
const fail = (msg) => { failures++; console.log(`  FAIL: ${msg}`); };

for (const p of scores) {
    const base = path.basename(p, path.extname(p));
    console.log(`\n== ${path.basename(p)}`);
    FS.writeFile('/scores/' + path.basename(p), fs.readFileSync(p));
    const load = JSON.parse(session.loadScore('/scores/' + path.basename(p)));
    if (!load.ok) { fail('load: ' + load.error); continue; }
    const n = session.pageCount();
    console.log(`pages: ${n} (loadScore says ${load.pages})`);
    if (n <= 0 || n !== load.pages) fail('page count');
    const scoreFamilies = new Set();
    let totalKB = 0, totalMs = 0;
    if (dumpDir) fs.mkdirSync(path.join(dumpDir, base), { recursive: true });
    for (let i = 0; i < n; i++) {
        const t = performance.now();
        const s = session.renderPage(i);
        const ms = performance.now() - t;
        let j;
        try { j = JSON.parse(s); } catch (e) { fail(`page ${i}: invalid JSON`); continue; }
        if (j.ok === false) { fail(`page ${i}: ${j.error}`); continue; }
        const d = j.draw;
        let paths = 0, polys = 0, texts = 0, pixmaps = 0, rects = 0;
        const fams = new Set();
        const walk = (item) => {
            for (const dd of item.datas ?? []) {
                paths += (dd.paths ?? []).length;
                polys += (dd.polygons ?? []).length;
                pixmaps += (dd.pixmaps ?? []).length;
                rects += (dd.rects ?? []).length;
                const tx = dd.texts ?? [];
                texts += tx.length;
                if (tx.length) {
                    fams.add(d.states[String(dd.state)].font.family);   // only fonts that draw text
                    textRects += tx.filter((t) => t.rect).length;
                }
            }
            (item.children ?? []).forEach(walk);
        };
        let textRects = 0;
        walk(d.item);
        const kb = s.length / 1024;
        totalKB += kb; totalMs += ms;
        fams.forEach((f) => scoreFamilies.add(f));
        console.log(`  page ${String(i + 1).padStart(2)}: ${kb.toFixed(0).padStart(6)} KB ${ms.toFixed(0).padStart(5)} ms  paths=${paths} polys=${polys} texts=${texts} pixmaps=${pixmaps} rects=${rects} textRects=${textRects}  ${j.width.toFixed(0)}x${j.height.toFixed(0)}`);
        if (paths + polys + texts + pixmaps === 0) fail(`page ${i}: empty`);
        for (const f of fams) if (!known.has(String(f).toLowerCase())) fail(`page ${i}: family "${f}" has no font file`);
        if (dumpDir) fs.writeFileSync(path.join(dumpDir, base, `page-${String(i + 1).padStart(2, '0')}.json`), s);
    }
    console.log(`total: ${totalKB.toFixed(0)} KB, ${totalMs.toFixed(0)} ms; families used: ${[...scoreFamilies].sort().join(', ')}`);
}
if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nok');

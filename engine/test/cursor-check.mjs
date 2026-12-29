// Usage (in Docker): node engine/test/cursor-check.mjs <score.mscz|glob>...
// For each score: timeline (entries, duration, repeats), cursor inside the measure's box on the right
// page for every measure in play order (cursorAt and cursorTable agree), hitTest at the measure centre.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scores = [];
for (const a of process.argv.slice(2)) {
    if (a.includes('*')) scores.push(...fs.globSync(a).sort()); else scores.push(a);
}
if (!scores.length) { console.error('usage: cursor-check.mjs <score.mscz>...'); process.exit(2); }

const { default: createScoreModule } = await import(path.join(root, 'build/engine/score.js'));
const m = await createScoreModule();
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

const mmss = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
let failures = 0;
const fail = (msg) => { if (failures++ < 40) console.log(`  FAIL: ${msg}`); };

for (const p of scores) {
    console.log(`\n== ${path.basename(p)}`);
    FS.writeFile('/scores/' + path.basename(p), fs.readFileSync(p));
    const load = JSON.parse(session.loadScore('/scores/' + path.basename(p)));
    if (!load.ok) { fail('load: ' + load.error); continue; }
    const tl = JSON.parse(session.timeline());
    const boxes = JSON.parse(session.debugMeasures());
    const table = JSON.parse(session.cursorTable()).spans;
    const byNo = new Map(boxes.map((b) => [b.no, b]));
    const distinct = new Set(tl.entries.map((e) => e.no)).size;
    console.log(`timeline: ${tl.entries.length} entries (measures played), ${tl.measuresInScore} measures in score (${distinct} distinct played), ` +
        `duration ${mmss(tl.totalMs)} (${(tl.totalMs / 1000).toFixed(2)} s), cursor spans ${table.length}, mm-rests ${boxes.filter((b) => b.mmrest).length} measures`);
    const repeated = tl.entries.length - distinct;
    console.log(`repeats: ${repeated} extra measures played; unplayed: ${tl.measuresInScore - distinct}`);

    // time and utick strictly increase
    for (let i = 1; i < tl.entries.length; i++) {
        if (!(tl.entries[i].ms > tl.entries[i - 1].ms)) fail(`timeline ms not increasing at entry ${i}`);
        if (!(tl.entries[i].utick > tl.entries[i - 1].utick)) fail(`timeline utick not increasing at entry ${i}`);
    }
    if (tl.entries.at(-1).ms >= tl.totalMs) fail('last measure starts after the end');

    // cursor table lookup like the frontend will do
    const spanAt = (u) => { let lo = 0, hi = table.length - 1, r = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (table[mid][0] <= u) { r = mid; lo = mid + 1; } else hi = mid - 1; }
        return r >= 0 && u < table[r][1] ? table[r] : null; };

    const np = session.pageCount();
    const pagesUsed = new Set(boxes.map((b) => b.page));
    for (let i = 0; i < np; i++) if (!pagesUsed.has(i)) fail(`no measure on page index ${i} (page numbering not 0-based?)`);
    for (const pg of pagesUsed) if (pg < 0 || pg >= np) fail(`page index ${pg} out of range`);
    const EPS = 1;
    let checked = 0, hits = 0, t0 = performance.now();
    for (const e of tl.entries) {
        const b = byNo.get(e.no);
        if (!b) { fail(`measure ${e.no}: no box`); continue; }
        const c = JSON.parse(session.cursorAt(e.utick));
        if (c.ok === false) { fail(`measure ${e.no + 1}: cursorAt: ${c.error}`); continue; }
        // the cursor bar is drawn 1 spatium left of the segment, so test the segment position x + 1 sp: use bar centre
        const cx = c.x + c.w / 2;
        const inside = c.page === b.page && cx >= b.x - 200 && cx <= b.x + b.w + EPS && c.y >= b.y - 1200 && c.y <= b.y + b.h;
        if (!inside) fail(`measure ${e.no + 1} (utick ${e.utick}): cursor page ${c.page} x ${c.x.toFixed(0)} y ${c.y.toFixed(0)} not in box page ${b.page} [${b.x.toFixed(0)},${(b.x + b.w).toFixed(0)}]x[${b.y.toFixed(0)},${(b.y + b.h).toFixed(0)}]`);
        const sp = spanAt(e.utick);
        if (!sp) { fail(`measure ${e.no + 1}: no span in cursorTable at utick ${e.utick}`); }
        else {
            const f = (e.utick - sp[0]) / (sp[1] - sp[0]);
            const tx = sp[6] + (sp[7] - sp[6]) * f;
            if (Math.abs(tx - c.x) > 0.5 || sp[5] !== c.page || Math.abs(sp[8] - c.y) > 0.5) fail(`measure ${e.no + 1}: table x ${tx} != cursorAt x ${c.x}`);
            if (!(sp[2] <= sp[3] && sp[3] <= sp[4])) fail(`measure ${e.no + 1}: span times not ordered ${sp.slice(2, 5)}`);
        }
        checked++;
    }
    const tc = performance.now() - t0;
    // hitTest at each real measure's centre -> its first tick, first play-through
    t0 = performance.now();
    for (const b of boxes) {
        const h = JSON.parse(session.hitTest(b.page, b.x + b.w / 2, b.y + b.h / 2));
        if (h.ok === false) { fail(`hitTest centre of measure ${b.no + 1}: ${h.error}`); continue; }
        // inside a multi-measure rest the box is the rest's: its first measure is the answer
        const want = b.mmrest ? boxes.filter((o) => o.mmrest && o.page === b.page && o.x === b.x && o.y === b.y)[0] : b;
        if (h.measureTick !== want.tick || h.measureIndex !== want.no || h.measureUtick !== want.utick) fail(`hitTest measure ${b.no + 1}: got index ${h.measureIndex} tick ${h.measureTick} utick ${h.measureUtick}, want ${want.no} ${want.tick} ${want.utick}`);
        else hits++;
        if (h.tick < h.measureTick) fail(`hitTest measure ${b.no + 1}: segment tick before measure`);
    }
    const th = performance.now() - t0;
    // hitTest off the music
    const off = JSON.parse(session.hitTest(0, 1, 1));
    if (off.ok !== false) fail('hitTest at page corner should miss');
    // cursorAt past the end
    const past = JSON.parse(session.cursorAt(1e9));
    console.log(`past end -> ${JSON.stringify(past)}`);
    // timing of one bulk call
    t0 = performance.now(); session.cursorTable(); const tb = performance.now() - t0;
    console.log(`cursor checks ${checked}/${tl.entries.length} in ${tc.toFixed(0)} ms (${(tc / Math.max(1, checked)).toFixed(2)} ms/call), hitTest ${hits}/${boxes.length} in ${th.toFixed(0)} ms, cursorTable ${tb.toFixed(0)} ms`);
    console.log('first entries:', tl.entries.slice(0, 3).map((e) => `m${e.no + 1}@${(e.ms / 1000).toFixed(2)}s`).join(' '));
}
if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nok');

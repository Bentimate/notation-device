// Adding, removing, moving and replacing instruments, with other edits in between: bars intact, the score as opened from its file, the same
// notes, and exactly what was there before when it is undone.
// Usage (in Docker): node engine/test/instruments-check.mjs <score.mscz> [seed] [seconds]
import { Engine, Client, Server, ALL, random, randomCommand, randomInstruments, firstDiff, readScore } from './replay-lib.mjs';
const [f, seed = 1, secs = 45] = process.argv.slice(2), rnd = random(+seed), A = await Engine.create('A'), B = await Engine.create('B');
const seen = {}, count = {};
let n = 0, tries = 0;
const bad = (k, detail, log) => { (seen[k] ??= { n: 0, detail, log: JSON.stringify(log) }).n++; };
const bar = (e, known) => e.bars().problems.filter((p) => !known.has(p));
/** Sound of each part's notes: replacing an instrument mustn't change it. */
const pitches = (e, i) => e.notes().filter((x) => x.type === 'note' && x.staff >= i.from && x.staff < i.to).map((x) => `${x.id} ${x.pitch}`).join();
const staves = (e) => { let from = 0; return Object.fromEntries(JSON.parse(e.s.partList()).parts.map((p) => [p.id, { ...p, from, to: from += p.staves }])); };
const others = ALL.filter((k) => !['insertBar', 'deleteBar', 'setTime', 'setInstruments'].includes(k));
A.load(readScore(f)); const snap = A.save(); A.load(snap);
const known = new Set(A.bars().problems), t0 = performance.now();

while (performance.now() - t0 < secs * 1000) {
    A.load(snap); B.load(snap); tries++;
    const log = [];
    for (let i = 0; i < 8; i++) {
        const c = i % 3 === 1 ? randomInstruments(A, `p${seed}-${n++}`, rnd) : randomCommand(A, `e${seed}-${n++}`, rnd, 6, others);
        if (!c) continue;
        log.push(c);
        const before = staves(A), was = Object.fromEntries(Object.keys(before).map((k) => [k, pitches(A, before[k])]));
        let a, b;
        try { a = A.apply(c); b = B.apply(c); } catch (e) { bad(`crash: ${String(e).slice(0, 80)}`, c.type, log); throw Object.assign(e, { seen }); }
        if (a.ok !== b.ok) { bad(`${c.type}: accepted by one only`, JSON.stringify([a, b]), log); break; }
        if (c.type === 'setInstruments') { const k = a.ok ? 'ok' : a.error; count[k] = (count[k] ?? 0) + 1; }
        if (a.dirty) break;
        if (!a.ok) { log.pop(); continue; }
        const x = A.xml(), y = B.xml();
        if (x !== y) { bad(`step ${c.type}: edited along differs from opened`, firstDiff(x, y), log); break; }
        if (c.type !== 'setInstruments') continue;
        const now = staves(A), problems = bar(A, known);
        if (problems.length) { bad('bars', problems.slice(0, 4).join('\n'), log); break; }
        for (const k of Object.keys(before)) {
            if (c.remove?.includes(k)) { if (now[k]) bad('not removed', k, log); continue; }
            if (!now[k]) bad('a part is gone', k, log);
            else if (pitches(A, now[k]) !== was[k]) bad('notes changed', `${before[k].instrument} -> ${now[k].instrument}\n${was[k].slice(0, 300)}\n${pitches(A, now[k]).slice(0, 300)}`, log);
        }
        B.load(A.save());
        if (B.xml() !== x) { bad('differs when reopened', firstDiff(x, B.xml()), log); break; }
        if (B.places() !== A.places()) { bad('places differ when reopened', '', log); break; }
        // a bar can be a few pixels wider than in the reopened score, no more
        const drawn = JSON.parse(A.drawnBars()), again = JSON.parse(B.drawnBars());
        // Heights depend on the order of earlier layouts (see replay-check.mjs): 7% was seen, with the same file and the same signs.
        const off = again.findIndex((m, i) => m.page === drawn[i]?.page && (Math.abs(m.w - drawn[i].w) > .1 * m.w || Math.abs(m.h - drawn[i].h) > .1 * m.h));
        if (off >= 0) bad('drawn differently when reopened', [JSON.stringify(c), JSON.stringify(drawn[off]), JSON.stringify(again[off])].join('\n'), log);
        else if (A.drawnBars() !== B.drawnBars()) count['a little wider'] = (count['a little wider'] ?? 0) + 1;
    }
    // the same through the sync client: take one of them out again, and put it back
    const mine = log.filter((c) => c.type === 'setInstruments');
    if (mine.length && tries % 2) {
        const c = new Client(A, snap), d = new Client(B, snap), target = mine[rnd(mine.length)].id;
        for (const x of log) { c.receive(x); d.receive(x); }
        const h = A.hash();
        for (const [i, type] of ['undo', 'redo'].entries()) { const x = { id: `u${n++}`, type, target, visible: true }; c.receive(x); d.receive(x);
            if (A.hash() !== B.hash()) bad(`two differ after ${type}`, firstDiff(A.xml(), B.xml()), log);
            count[type] = (count[type] ?? 0) + (i ? 1 : A.hash() !== h); }
        if (A.hash() !== h) bad('undo and redo leave a trace', '', log);
        const again = new Client(B, snap); for (const x of log.filter((x) => x.id !== target)) again.receive(x);
        const x = { id: `u${n++}`, type: 'undo', target, visible: true }; c.receive(x);
        if (A.hash() !== h && A.hash() !== B.hash()) bad('undone is not as if never made', firstDiff(A.xml(), B.xml()), log);
    }
}
console.log('==', f, 'seed', seed, tries, 'tries', JSON.stringify(count));
for (const [k, v] of Object.entries(seen)) console.log(`FAIL ${v.n}x ${k}\n     ${v.detail.slice(0, 900).replaceAll('\n', '\n     ')}${process.env.MSCZ_SHOW ? `\n     ${v.log}` : ''}`);
process.exit(Object.keys(seen).length ? 1 : 0);

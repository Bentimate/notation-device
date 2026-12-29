// M3 MVP. Usage (in Docker): node engine/test/replay-check.mjs <score.mscz> [--edits n] [--seed n] [--out dir]
// Two engines edit the same score through a simulated server; their scores must end identical.
import fs from 'node:fs';
import path from 'node:path';
import { Engine, Server, Client, random, randomCommand, barsChanged, firstDiff, readScore } from './replay-lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const EDITS = +opt('--edits', 150), SEED = +opt('--seed', 1), OUT = opt('--out', null);
const file = args[0];
const name = path.basename(file, '.mscz').trim();
let failed = 0;
const check = (what, ok, detail = '') => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${!ok && detail ? '\n' + detail : ''}`);
    if (!ok) failed++;
};
const same = (what, a, b) => check(what, a.hash() === b.hash(), a.hash() === b.hash() ? '' : firstDiff(a.xml(), b.xml()));

const [A, B] = await Promise.all([Engine.create('A'), Engine.create('B')]);

// Bars: nothing misplaced inside them, and no note edit may move or change a bar or bar line.
let bars0 = null, known = null, made = () => [];         // `made`: the types of all commands so far
const barProblems = (e) => {
    const b = e.bars();
    const p = b.problems.filter((x) => !known.has(x));
    return [...p, ...barsChanged(bars0, b.bars, made())];
};
const checkBars = (what, ...es) => { const p = es.flatMap(barProblems); check(what, !p.length, p.slice(0, 6).join('\n')); };
const jsonDiff = (a, b) => {
    const x = JSON.parse(a), y = JSON.parse(b), i = x.findIndex((v, k) => JSON.stringify(v) !== JSON.stringify(y[k]));
    return i < 0 ? `length ${x.length} / ${y.length}` : `${JSON.stringify(x[i])}\n${JSON.stringify(y[i])}`;
};
const sameJson = (what, a, b) => check(what, a === b, a === b ? '' : jsonDiff(a, b));

// 1. Snapshot 0: ids for everything, then every client loads that file.
const info = A.load(readScore(file));
const snap0 = A.save();
A.load(snap0);
const info0 = B.load(snap0);
if (!process.env.MSCZ_LINE) check('snapshot 0 keeps pages, bars and systems',
    JSON.stringify([info.pages, info.measures, info.systems]) === JSON.stringify([info0.pages, info0.measures, info0.systems]));
same('two engines agree on snapshot 0', A, B);
const h0 = A.hash();
A.load(A.save());
check('save and reload changes nothing', A.hash() === h0, firstDiff(A.xml(), B.xml()));
check('every note and rest has an id', A.notes().every((n) => n.id));

{
    const b = A.bars();
    bars0 = b.bars;
    known = new Set(b.problems);
    if (b.count) console.log(`note ${name}: the file itself has ${b.count} bar problems, e.g. ${b.problems.slice(0, 3).join('; ')}`);
}

// the check itself must be able to fail
if (A.s.debugMisplaceSegment()) check('a misplaced note is noticed', barProblems(A).length > 0);
A.load(snap0);

const notes = A.notes().filter((n) => n.type === 'note');
const rests = A.notes().filter((n) => n.type === 'rest');

// 2. undo restores the score exactly, for each command
const n0 = notes[Math.floor(notes.length / 2)], r0 = rests[Math.floor(rests.length / 2)];
for (const [what, c] of [
    ['setNote', { type: 'setNote', target: n0.id, pitch: n0.pitch + 1 }],
    ['deleteNote', { type: 'deleteNote', target: n0.id }],
    ...(r0 ? [['addNote on a rest', { type: 'addNote', target: r0.id, pitch: 67 }]] : []),
]) {
    const r = A.apply({ id: `undo-${what}`, ...c });
    check(`${what} applies and changes the score`, r.ok && A.hash() !== h0, r.error);
    if (r.ok) A.undo();
    check(`${what}, undone, leaves no trace`, A.hash() === h0, firstDiff(B.xml(), A.xml()));
}

// 3. The two conflicts from the plan: same note, and a target the other side deleted.
const conflict = (what, cmdA, cmdB, verify) => {
    const srv = new Server(), a = new Client(A, snap0), b = new Client(B, snap0);
    a.edit(cmdA); b.edit(cmdB);
    srv.submit(cmdB); srv.submit(cmdA);         // B reaches the server first
    for (const c of srv.log) { a.receive(c); b.receive(c); }
    same(what, A, B);
    checkBars(`${what}: bars intact`, A, B);
    verify?.();
};
const pitchOf = (e, id) => e.notes().find((n) => n.id === id)?.pitch;
conflict('same note, two pitches', { id: 'a1', type: 'setNote', target: n0.id, pitch: n0.pitch + 2 },
    { id: 'b1', type: 'setNote', target: n0.id, pitch: n0.pitch - 2 },
    () => check('the edit numbered last wins', pitchOf(A, n0.id) === n0.pitch + 2));
conflict('one deletes the note the other changes', { id: 'a1', type: 'setNote', target: n0.id, pitch: n0.pitch + 2 },
    { id: 'b1', type: 'deleteNote', target: n0.id },
    () => check('the change is skipped', pitchOf(A, n0.id) === undefined));

// 4. The id trap: add a note, get rebased, then edit that note again.
if (r0) {
    const trap = (keep) => {
        for (const e of [A, B]) e.m.Session.debugKeepUndoneIds(keep);
        const srv = new Server(), a = new Client(A, snap0), b = new Client(B, snap0);
        const add = { id: 'a1', type: 'addNote', target: r0.id, pitch: 67 };
        const id = a.edit(add).created;
        const other = { id: 'b1', type: 'setNote', target: n0.id, pitch: n0.pitch + 1 };
        b.edit(other);
        srv.submit(other); srv.submit(add);
        for (const c of srv.log) { a.receive(c); b.receive(c); }
        const again = { id: 'a2', type: 'setNote', target: id, pitch: 69 };
        const r = a.edit(again);
        b.receive(again); a.receive(again);
        return { r, pa: pitchOf(A, id), pb: pitchOf(B, id) };
    };
    const t = trap(false);
    check('id trap: the re-added note can be edited', t.r.ok && t.pa === 69 && t.pb === 69, JSON.stringify(t));
    same('id trap: engines agree', A, B);
    if (process.env.MSCZ_SHOW_TRAP) {
        let t2; try { t2 = JSON.stringify(trap(true)); } catch (e) { t2 = `crash: ${e.message}`; }
        console.log(`     without our id cleanup: ${t2}`);
        process.exit(failed ? 1 : 0);
    }
}

// 5. Random edits with random delays.
const rnd = random(SEED);
const srv = new Server();
const issued = [];
made = () => issued;
const cl = [new Client(A, snap0), new Client(B, snap0)];
const outbox = [[], []];
const done = [[], []], undone = [[], []];          // each side's own edits, for undo and redo
const stats = {};
const applyMs = [];
const pump = (i) => { const c = cl[i]; if (c.confirmed < srv.log.length) c.receive(srv.log[c.confirmed]); };
let n = 0, barErr = null;
const lookAtBars = (e, after) => {
    if (barErr) return;
    const p = barProblems(e);
    if (p.length) barErr = `after ${after}\n${p.slice(0, 6).join('\n')}`;
};
while (n < EDITS) {
    const i = rnd(2);
    const what = cl[i].pending.length < 6 ? rnd(8) : 7;    // at most 6 unconfirmed edits per side
    if (what < 2) {
        const back = rnd(5) === 0 && done[i].length > 0, again = !back && undone[i].length > 0 && rnd(2) === 0;
        const own = back ? done[i].pop() : again ? undone[i].pop() : null;
        const cmd = own ? { id: `c${i}-${n++}`, type: back ? 'undo' : 'redo', target: own, visible: true } : randomCommand(cl[i].e, `c${i}-${n++}`, rnd, 6);
        if (!cmd) continue;
        issued.push(cmd.type);
        const t = performance.now();
        const r = cl[i].edit(cmd);
        applyMs.push(performance.now() - t);
        lookAtBars(cl[i].e, JSON.stringify(cmd));
        stats[cmd.type] = (stats[cmd.type] ?? 0) + 1;
        if (own && !r.ok) stats[`${cmd.type}: ${r.error}`] = (stats[`${cmd.type}: ${r.error}`] ?? 0) + 1;
        if (!r.ok) stats.skipped = (stats.skipped ?? 0) + 1;
        else if (own) (back ? undone : done)[i].push(own);
        else { done[i].push(cmd.id); undone[i] = []; }
        outbox[i].push(cmd);
    } else if (what < 5 || rnd(2)) {
        if (outbox[i].length) srv.submit(outbox[i].shift());
    } else {
        pump(i);
        lookAtBars(cl[i].e, `receiving edit ${cl[i].confirmed}`);
    }
}
for (const i of [0, 1]) while (outbox[i].length) srv.submit(outbox[i].shift());
for (const i of [0, 1]) while (cl[i].confirmed < srv.log.length) pump(i);
same(`${EDITS} random edits: engines agree`, A, B);
check('bars intact after every edit and every rebase', !barErr, barErr);
checkBars('bars intact at the end', A, B);
sameJson('both engines have every note in the same bar and place', A.places(), B.places());
const drawnSame = A.drawnBars() === B.drawnBars();
if (!drawnSame) console.log(`note ${name}: drawn positions differ until a full layout, e.g. ${jsonDiff(A.drawnBars(), B.drawnBars())}`);
A.relayout(); B.relayout();
// with MSCZ_LINE B comes back from another view, and heights depend a little on the order of layout
const flat = (d) => (process.env.MSCZ_LINE ? JSON.stringify(JSON.parse(d).map(({ h, y, ...m }) => m)) : d);
sameJson('both engines draw every bar in the same place (after a full layout)', flat(A.drawnBars()), flat(B.drawnBars()));
const places = A.places(), drawn = A.drawnBars();
const live = A.xml();
const final = A.save();
const observer = new Client(B, snap0, 0, { snapshotEvery: 1e9 });
for (const c of srv.log) observer.receive(c);
check('plain replay of the log gives the same score', B.xml() === live, firstDiff(live, B.xml()));
let half = srv.log.length >> 1;
// as the server chooses a snapshot: nothing from before it is undone or redone after it
for (let h = -1; h !== half;) { h = half; for (const c of srv.log.slice(half)) if (c.type === 'undo' || c.type === 'redo') half = Math.min(half, srv.log.findIndex((x) => x.id === c.target)); }
const early = new Client(B, snap0);
for (const c of srv.log.slice(0, half)) early.receive(c);
const joiner = new Client(B, B.save(), half);
for (const c of srv.log.slice(half)) joiner.receive(c);
check('someone who joins halfway ends with the same score', B.xml() === live, firstDiff(live, B.xml()));
B.load(final);
check('saved and reloaded, it is the same score', B.xml() === live, firstDiff(live, B.xml()));
sameJson('saved and reloaded, every note is in the same bar and place', places, B.places());
// Heights may differ a little: vertical spacing depends on the order of layout. Pages may not, and bar lines
// along the line only by a hair (justification).
{
    const x = JSON.parse(drawn), y = JSON.parse(B.drawnBars());
    // Half a millimetre; units are 1/1200 inch. After a change of instruments bars can be a little wider, as instruments-check.mjs allows too.
    const slack = srv.log.some((c) => c.type === 'setInstruments') ? 240 : 24, near = (a, b) => Math.abs(a - b) < slack;
    const i = x.findIndex((v, k) => !y[k] || v.tick !== y[k].tick || v.page !== y[k].page || !near(v.x, y[k].x) || !near(v.w, y[k].w));
    check('saved and reloaded, every bar is on the same page and spot along the line', i < 0 && x.length === y.length, `${JSON.stringify(x[i])}\n${JSON.stringify(y[i])}`);
}
if (drawn !== B.drawnBars()) console.log(`note ${name}: heights differ after reload, e.g. ${jsonDiff(drawn, B.drawnBars())}`);

const ms = (l) => { const s = [...l].sort((x, y) => x - y); return s.length ? `median ${s[s.length >> 1].toFixed(0)} ms, worst ${s.at(-1).toFixed(0)} ms` : '-'; };
console.log(`     ${JSON.stringify(stats)}; apply ${ms(applyMs)}; ${cl[0].rebases + cl[1].rebases} rebases, ${ms([...cl[0].rebaseMs, ...cl[1].rebaseMs])}; ${cl[0].rebuilds + cl[1].rebuilds} rebuilds, ${ms([...cl[0].rebuildMs, ...cl[1].rebuildMs])}`);
if (OUT) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, `${name} - snapshot0.mscz`), snap0);
    fs.writeFileSync(path.join(OUT, `${name} - edited.mscz`), final);
}
if (failed) {
    // replay it edit by edit with engine/test/replay-log.mjs
    const f = path.join('build/replay', `failed - ${name} - seed ${SEED}.json`);
    fs.mkdirSync('build/replay', { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ snap0: Buffer.from(snap0).toString('base64'), log: srv.log }));
    console.log(`     log written to ${f}`);
}
process.exit(failed ? 1 : 0);

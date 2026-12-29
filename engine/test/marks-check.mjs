// Articulations and dynamics. Usage (in Docker): node engine/test/marks-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, random, readScore } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('marks'), rnd = random(5);
const MARKS = ['staccato', 'tenuto', 'marcato', 'accent'];
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    let end = Date.now() + 18000;
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(detail).slice(0, 900)}`); };
    e.load(readScore(file)); e.load(e.save());
    const info = (id) => JSON.parse(e.s.noteInfo(id)), notes = e.notes().filter((x) => x.type === 'note' && info(x.id).ok), all = e.notes();
    const start = e.xml();
    let n = 0, bad = '', done = 0;
    const run = (c) => e.apply({ id: `m${n++}`, ids: 2, ...c });
    // each mark on and off; an accent and a marcato take each other's place
    for (let i = 0; i < 40 && Date.now() < end; i++) {
        const x = notes[rnd(notes.length)], mark = MARKS[rnd(4)], was = info(x.id).marks, before = e.xml(), depth = n;
        const on = run({ type: 'setMark', target: x.id, mark, on: true }), now = info(x.id).marks;
        const other = { accent: 'marcato', marcato: 'accent' }[mark], want = MARKS.filter((m) => m === mark || (was.includes(m) && m !== other));
        if (was.includes(mark) ? on.error !== 'no change' : !on.ok || String(now) !== String(want)) bad ||= `on: ${JSON.stringify([mark, was, now, on])}`;
        const off = run({ type: 'setMark', target: x.id, mark, on: false });
        if (!off.ok || info(x.id).marks.includes(mark)) bad ||= `off: ${JSON.stringify([mark, was, info(x.id).marks, off])}`;
        if (off.ok) e.undo();
        if (on.ok) e.undo();
        if (e.xml() !== before) bad ||= `undo of ${mark} on ${JSON.stringify(was)} left a difference`;
        done++;
    }
    check(`${done} marks on and off`, done > 5 && !bad, bad);
    // a dynamic: set, changed (there is still one), removed
    bad = ''; done = 0; end = Date.now() + 22000;
    const count = () => (e.xml().match(/<Dynamic>/g) ?? []).length;
    for (let i = 0; i < 25 && Date.now() < end; i++) {
        const x = all[rnd(all.length)], a = info(x.id);
        if (!a.ok) continue;
        const c0 = count(), per = (t) => run({ type: 'setDynamic', target: x.id, text: t });
        const r1 = per('mp'), a1 = info(x.id).dynamic, c1 = count(), r2 = per('sfz'), a2 = info(x.id).dynamic, c2 = count(), r3 = per('');
        if (a1 !== 'mp' || a2 !== 'sfz' || !r2.ok || !r3.ok || c2 !== c1 || (a.dynamic && c1 !== c0) || (!a.dynamic && info(x.id).dynamic)) bad ||= JSON.stringify([a, r1, a1, r2, a2, r3, c0, c1, c2]);
        for (const r of [r3, r2, r1]) if (r.ok) e.undo();
        done++;
    }
    check(`${done} dynamics set, changed and removed`, done > 5 && !bad, bad);
    for (const text of ['hello', '<b>', 'pmf', 'ppppppp']) if (run({ type: 'setDynamic', target: notes[0].id, text }).ok) check(`"${text}" is refused`, false);
    // everything at once: all chords in the range, and one dynamic per staff
    const a = all[0], b = all.at(-1), r = run({ type: 'setMark', target: a.id, last: b.id, mark: 'staccato', on: true });
    const m = JSON.parse(e.s.markInfo(a.id, b.id));
    check(`staccato on ${m.chords} chords`, (r.ok || r.error === 'no change') && m.marks.includes('staccato') && m.chords > 0, JSON.stringify([r, m]));
    const o = run({ type: 'setMark', target: a.id, last: b.id, mark: 'staccato', on: false });
    check('and off again', o.ok && !e.notes().some((x) => x.type === 'note' && x.staff >= Math.min(a.staff, b.staff) && x.staff <= Math.max(a.staff, b.staff) && info(x.id).marks?.includes('staccato')), JSON.stringify(o));
    e.undo(); if (r.ok) e.undo();
    check('undone, the score is as before', e.xml() === start);
    // typed with marks, over a bar line
    const t = notes.find((x) => !x.grace && x.measure < 6), w = run({ type: 'addNote', target: t.id, offset: '0/1', pitch: 71, duration: '5/4', marks: 'staccato,accent' });
    if (w.ok) check('a long note typed with marks', String(info(w.created).marks) === 'staccato,accent', JSON.stringify([w, info(w.created)]));
}
process.exit(failed ? 1 : 0);

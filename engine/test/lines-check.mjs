// Slurs, hairpins, cresc. and dim. lines. Usage (in Docker): node engine/test/lines-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, random, readScore, firstDiff } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('lines'), rnd = random(5);
const LINES = ['cresc', 'dim', 'crescText', 'dimText'];
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(detail).slice(0, 900)}`); };
    e.load(readScore(file)); e.load(e.save());
    const lines = (a, b = '') => JSON.parse(e.s.lineInfo(a, b)), all = e.notes(), notes = all.filter((x) => x.type === 'note' && JSON.parse(e.s.noteInfo(x.id)).ok);
    let n = 0;
    const run = (c) => e.apply({ id: `l${n++}`, ids: 2, ...c });
    /** On, the same after saving and opening, off, and each undone. */
    function there(cmd, has, what) {
        const place = { target: cmd.target, ...(cmd.last ? { last: cmd.last } : {}) }, look = () => has(lines(cmd.target, cmd.last));
        const x0 = e.xml(), on = run({ ...cmd, on: true });
        if (!on.ok) return `${what} on: ${JSON.stringify([place, on])}`;
        const x1 = e.xml();
        if (!look()) return `${what} isn't there: ${JSON.stringify([place, lines(cmd.target, cmd.last)])}`;
        if (run({ ...cmd, on: true }).error !== 'no change') return `${what} twice: ${JSON.stringify(place)}`;
        const off = run({ ...cmd, on: false });
        if (!off.ok || look()) return `${what} off: ${JSON.stringify([place, off])}`;
        e.undo();
        if (e.xml() !== x1) return `${what}, off undone: ${firstDiff(x1, e.xml())}`;
        e.undo();
        if (e.xml() !== x0) return `${what}, on undone: ${firstDiff(x0, e.xml())}`;
        return '';
    }
    /** What somebody who joins later gets. */
    function reopened(cmd, what) {
        const r = run({ ...cmd, on: true }), x1 = e.xml();
        if (!r.ok) return '';
        const saved = e.save();
        e.load(saved);
        const x2 = e.xml();
        return x1 === x2 ? '' : `${what}, saved and opened: ${firstDiff(x1, x2)}`;
    }
    const start = Date.now(), left = () => Date.now() - start < 24000;
    let bad = '', slurs = 0, ends = 0, hairpins = 0, ranges = 0;
    for (let i = 0; i < 40 && left() && !bad; i++) {
        const a = notes[rnd(notes.length)], was = lines(a.id);
        if (!was.slur) {
            if (was.canSlur) { bad ||= there({ type: 'setSlur', target: a.id }, (l) => l.slur, 'a slur'); slurs++; }
            else { const r = run({ type: 'setSlur', target: a.id, on: true }); if (r.ok) bad ||= `a slur from ${JSON.stringify(a)} to nowhere`; ends++; }
        }
        const line = LINES[rnd(4)], b = all[rnd(all.length)];
        if (!lines(b.id).lines.includes(line)) { bad ||= there({ type: 'setLine', target: b.id, line }, (l) => l.lines.includes(line), line); hairpins++; }
        const near = all.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3), c = near[rnd(near.length)], r = lines(a.id, c.id);
        if (r.canSlur && !r.slur) bad ||= there({ type: 'setSlur', target: a.id, last: c.id }, (l) => l.slur, 'slurs over a range');
        if (!r.lines.includes(line)) bad ||= there({ type: 'setLine', target: a.id, last: c.id, line }, (l) => l.lines.includes(line), `${line} over a range`);
        ranges++;
    }
    check(`${slurs} slurs, ${ends} without a next note, ${hairpins} lines, ${ranges} ranges: on, off and undone`, slurs > 1 && hairpins > 1 && ranges > 1 && !bad, bad);
    // another kind at the same place takes over
    const count = () => (e.xml().match(/<Spanner type="HairPin">/g) ?? []).length;
    e.load(readScore(file)); e.load(e.save());
    const free = notes.filter((x) => !lines(x.id).lines.length), a = free[rnd(free.length)];     // not under a longer line of the score's own, which stays
    const c0 = count();
    const one = run({ type: 'setLine', target: a.id, line: 'cresc', on: true }), c1 = count(), two = run({ type: 'setLine', target: a.id, line: 'dimText', on: true }), c2 = count();
    check('a dim. takes the place of a hairpin', one.ok && two.ok && c1 > c0 && c2 === c1 && !lines(a.id).lines.includes('cresc') && lines(a.id).lines.includes('dimText'), JSON.stringify([one, two, c0, c1, c2, lines(a.id)]));
    for (const c of [{ type: 'setLine', line: 'wedge', on: true }, { type: 'setLine', on: true }]) if (run({ target: a.id, ...c }).ok) check(`${JSON.stringify(c)} is refused`, false);
    if (run({ type: 'setSlur', target: 'nothing', on: true }).ok) check('a slur on nothing is refused', false);
    bad = '';
    let done = 0;
    for (let t = Date.now(), i = 0; i < 12 && Date.now() - t < 22000 && !bad; i++, done++) {
        const l = e.notes(), p = l.filter((x) => x.type === 'note'), x = p[rnd(p.length)], y = l.filter((q) => Math.abs(q.staff - x.staff) < 2 && Math.abs(q.measure - x.measure) < 3);
        const last = rnd(2) ? { last: y[rnd(y.length)].id } : {};
        bad = i % 2 ? reopened({ type: 'setSlur', target: x.id, ...last }, 'a slur') : reopened({ type: 'setLine', target: x.id, ...last, line: LINES[rnd(4)] }, 'a line');
    }
    check(`${done} saved and opened are the same`, done > 2 && !bad, bad);
    // a deleted rest in voice 2 is only hidden (a gap) and not saved, so a slur can't end on it
    e.load(readScore(file)); e.load(e.save());
    const slurCount = () => (e.xml().match(/<Slur>/g) ?? []).length;
    const added = run({ type: 'insertBar', target: '' }), end = e.bars().bars.length - 1;
    const bar = e.notes().find((x) => x.type === 'rest' && x.voice === 0 && x.measure === end);
    const s0 = slurCount(), note = run({ type: 'addNote', target: bar.id, voice: 1, pitch: 67, duration: '1/4' });
    const rest = e.notes().filter((x) => x.staff === bar.staff && x.measure === end && x.voice === 1 && x.type === 'rest').sort((x, y) => x.tick - y.tick)[0];
    const slur = run({ type: 'setSlur', target: note.created, on: true }), s1 = slurCount(), xs = e.xml(), del = run({ type: 'deleteNote', target: rest?.id ?? '' });
    check('a slur to a rest goes with the rest', added.ok && note.ok && slur.ok && s1 > s0 && del.ok && slurCount() === s0, JSON.stringify([note, slur, del, s0, s1, slurCount()]));
    const xd = e.xml();
    e.undo();
    check('and undo brings back both', e.xml() === xs, firstDiff(xs, e.xml()));
    run({ type: 'deleteNote', target: rest?.id ?? '' });
    e.load(e.save());
    check('saved and opened it is the same', e.xml().replace(/<eid>.*<\/eid>/g, '') === xd.replace(/<eid>.*<\/eid>/g, ''), firstDiff(xd, e.xml()));
}
process.exit(failed ? 1 : 0);

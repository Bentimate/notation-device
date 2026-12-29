// Tuplets, writing inside them, and moving a range. Usage (in Docker): node engine/test/tuplet-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, readScore, firstDiff } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('tuplets');
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200)}`); };
    e.load(readScore(file)); e.load(e.save());
    const q = (f, ...a) => JSON.parse(e.s[f](...a)), known = new Set(e.bars().problems);
    let n = 0;
    const run = (c) => e.apply({ id: `t${n++}`, ids: 2, ...c });
    const x0 = e.xml(), staff = [...new Set(e.notes().map((x) => x.staff))].find((s) => q('placeAt', 0, s * 4).staffKind === 'notes');
    for (let i = 0; i < 3; i++) run({ type: 'insertBar', target: '' });
    const bars = e.bars().bars.slice(-3), [t0, t1, t2] = bars.map((b) => b[1]), long = e.bars().bars.length;
    const on = (tick) => e.notes().filter((x) => x.type !== 'chord' && x.staff === staff && x.tick >= tick && x.tick < tick + 1920).map((x) => `${x.tick - tick}:${x.type === 'rest' ? 'r' : x.pitch}/${x.length}`).join(' ');
    // a place in one of the new bars, from the start of that bar
    const at = (tick) => { const t = bars.map((b) => b[1]).findLast((b) => b <= tick); return { target: q('placeAt', t, staff * 4).id, offset: `${tick - t}/1920` }; };
    // as typing does: a triplet of eighths over a quarter, three notes, and on behind it
    const typed = (tick, count, duration, inside, pitches) => {
        const r = run({ type: 'addTuplet', ...at(tick), count, duration });
        if (!r.ok) return r;
        let from = { target: r.created, offset: '0/1' }, x = r;
        for (const pitch of pitches) { x = run({ type: 'addNote', ...from, pitch, duration: inside }); if (!x.ok) return x; from = { target: x.created, offset: x.length }; }
        return x;
    };
    const full = bars[0][3] === '4/4';
    if (full) {
        const r = typed(t0, 3, '1/4', '1/8', [60, 62, 64, 65]);
        check('a triplet and the note behind it', r.ok && on(t0).startsWith('0:60/1/12 160:62/1/12 320:64/1/12 480:65/1/8'), [r, on(t0)]);
        const f = typed(t1, 5, '1/2', '1/8', [60, 62, 64, 65, 67]);
        check('five in a half', f.ok && on(t1).startsWith('0:60/1/10 192:62/1/10 384:64/1/10 576:65/1/10 768:67/1/10'), [f, on(t1)]);
        run({ type: 'addRest', ...at(t2), duration: '1/2' }); run({ type: 'addRest', ...at(t2 + 960), duration: '1/4' });
        const last = typed(t2 + 1440, 3, '1/4', '1/8', [60, 62]), p = q('placeInfo', last.created, last.length, 0, -1);
        check('a triplet at the end of the score has room for its last note', p.ok && p.room === '1/8', [last, p, on(t2)]);
        check('and takes no bar more', run({ type: 'addNote', target: last.created, offset: last.length, pitch: 64, duration: '1/8' }).ok && e.bars().bars.length === long, on(t2));
        check('too long for the bar is refused', run({ type: 'addTuplet', ...at(t2 + 960), count: 3, duration: '1/1' }).error === 'no room for it');
        const v = run({ type: 'addTuplet', ...at(t0 + 960), voice: 1, count: 3, duration: '1/4' });
        check('in an empty voice', v.ok && q('noteInfo', v.created).voice === 1, v);
    } else console.log(`note ${name}: the last bars are ${bars[0][3]}`);
    check('three in a dotted note is refused', run({ type: 'addTuplet', ...at(t1), count: 3, duration: '3/8' }).error === 'no such tuplet for this length');
    // a sung note keeps its words and its head
    const notes0 = e.notes(), sung = notes0.find((x) => x.type === 'note' && !q('noteInfo', x.id).grace && /^1\/[1248]$/.test(x.length) && q('lyricInfo', x.id, 0, 0).text && !notes0.some((y) => y.type === 'note' && y.id !== x.id && y.tick === x.tick && y.staff === x.staff) && q('placeInfo', x.id, '0/1', 0, -1).staffKind === 'notes');
    if (sung) {
        const words = q('lyricInfo', sung.id, 0, 0).text;
        run({ type: 'setHead', target: sung.id, head: 'cross' });
        const before = e.xml(), r = run({ type: 'addTuplet', target: sung.id, count: 3 });
        check('a sung note keeps its words and head', r.ok && q('lyricInfo', r.created, 0, 0).text === words && q('headInfo', r.created, '', 'cross').all && q('noteInfo', r.created).pitch === sung.pitch, [r, words]);
        const after = e.xml();
        e.undo();
        check('undone', e.xml() === before, firstDiff(before, e.xml()));
        run({ type: 'addTuplet', target: sung.id, count: 3 });
        check('made again', e.bars().problems.every((x) => known.has(x)), firstDiff(after, e.xml()));
    } else console.log(`note ${name}: no single sung note`);
    check('bars are intact', e.bars().problems.every((x) => known.has(x)), e.bars().problems);
    const x1 = e.xml(); e.load(e.save());
    check('saved and opened it is the same', e.xml() === x1, firstDiff(x1, e.xml()));

    // A long note that runs on into a tuplet: there it can need two tied notes, which must both fit into it.
    if (full) for (const ratio of ['3/2', '5/4', '7/4']) {
        e.load(readScore(file)); e.load(e.save());
        for (let i = 0; i < 3; i++) run({ type: 'insertBar', target: '' });
        const [b0, b1] = e.bars().bars.slice(-3).map((b) => b[1]), first = (t) => q('placeAt', t, staff * 4).id;
        run({ type: 'addNote', target: first(b1), pitch: 60, duration: '1/2' });
        const made = run({ type: 'addTuplet', target: first(b1), ratio }), x = e.xml(), wrong = [];
        for (const duration of ['5/4', '11/8', '3/2', '13/8', '7/4', '2/1']) {
            const r = run({ type: 'addNote', target: first(b0), pitch: 62, duration });
            if (!r.ok || e.bars().problems.some((y) => !known.has(y))) wrong.push([duration, r, e.bars().problems]);
            if (r.ok) e.undo();
            if (e.xml() !== x) wrong.push([duration, firstDiff(x, e.xml())]);
        }
        check(`long notes into a tuplet of ${ratio}, and undone`, made.ok && !wrong.length, [made, wrong]);
    }

    // moving everything in some bars
    e.load(readScore(file)); e.load(e.save());
    const all = e.notes(), kind = new Map([...new Set(all.map((x) => x.staff))].map((s) => [s, q('placeAt', 0, s * 4).staffKind]));
    const some = all.filter((x) => x.measure > 0 && x.measure < 5), lo = Math.min(...some.map((x) => x.staff)), hi = Math.max(...some.map((x) => x.staff));
    const a = some.find((x) => x.staff === lo), b = some.filter((x) => x.staff === hi).at(-1), y0 = e.xml(), pitches = () => new Map(e.notes().filter((x) => x.type === 'note').map((x) => [x.id, x.pitch])), was = pitches();
    for (const by of [1, -12]) {
        const r = run({ type: 'movePitch', target: a.id, last: b.id, by }), now = pitches();
        const wrong = some.filter((x) => x.type === 'note' && now.get(x.id) !== was.get(x.id) + (kind.get(x.staff) === 'notes' ? by : 0));
        check(`a range moved by ${by}`, r.ok && !wrong.length, [r, wrong.slice(0, 3)]);
        e.undo();
        check('undone', e.xml() === y0, firstDiff(y0, e.xml()));
    }
    run({ type: 'movePitch', target: a.id, last: b.id, by: 12 }); run({ type: 'movePitch', target: a.id, last: b.id, by: -12 });
    check('an octave up and down changes nothing', e.xml() === y0, firstDiff(y0, e.xml()));
    check('out of range is refused', run({ type: 'movePitch', target: a.id, last: b.id, by: 48 }).ok === false || [...pitches().values()].every((x) => x < 128));
}
process.exit(failed ? 1 : 0);

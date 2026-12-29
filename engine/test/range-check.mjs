// Ranges: select, copy, paste, delete. Usage (in Docker): node engine/test/range-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, barsChanged, firstDiff, readScore } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('range'), other = await Engine.create('other');
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(detail).slice(0, 1500)}`); };
    e.load(readScore(file));
    const snap = e.save();
    e.load(snap);
    const xml0 = e.xml(), bars0 = e.bars(), known = new Set(bars0.problems);
    const J = (f, ...a) => JSON.parse(e.s[f](...a));
    let n = 0;
    const run = (c) => e.apply({ id: `r${n++}`, ...c });
    const sound = (en = e) => en.notes().filter((x) => x.type === 'note');
    const inside = (r, l) => l.filter((x) => x.staff >= r.staff && x.staff < r.staff + r.staves && x.tick >= r.tick && x.tick < r.tick + len(r.length));
    const len = (s) => { const [a, b] = s.split('/').map(Number); return a * 1920 / b; };
    const shape = (r, l) => JSON.stringify(inside(r, l).map((x) => [x.staff - r.staff, x.voice, x.tick - r.tick, x.pitch]).sort());
    const barsOk = (what) => { const b = e.bars(), p = [...b.problems.filter((q) => !known.has(q)), ...barsChanged(bars0.bars, b.bars)]; check(`${what}: bars intact`, !p.length, p.join('\n')); };
    const staves = new Set(e.notes().map((x) => x.staff)).size, count = bars0.bars.length;
    const tickOf = (bar) => bars0.bars[bar][1];
    const barAt = (bar, staff) => { const t = e.notes().find((x) => x.measure === bar && x.staff === staff); return J('barRange', t.tick, staff); };

    // selecting
    // a bar with notes, whose length a later bar has too
    const pairs = [], withNotes = new Set(sound().map((x) => x.measure));
    for (let i = 0; i < count; i++) for (let k = i + 1; k < count; k++) if (bars0.bars[i][2] === bars0.bars[k][2] && withNotes.has(i)) pairs.push([i, k]);
    const [src, dst] = pairs.find(([i, k]) => k > i + 1) ?? pairs[0] ?? [];
    if (src === undefined) { console.log(`note ${name}: no two bars alike`); continue; }
    const st = sound().find((x) => x.measure === src).staff;
    const one = barAt(src, st);
    check('a bar can be selected', one.ok && one.bars.join() === `${src + 1},${src + 1}` && one.staves === 1 && one.boxes.length === 1, JSON.stringify(one));
    const wider = J('rangeStep', one.a, one.b, 'barRight');
    check('and a second one', wider.ok && wider.bars[1] === src + 2, JSON.stringify(wider));
    const back = J('rangeStep', wider.a, wider.b, 'left');
    check('and one note less', back.ok && len(back.length) < len(wider.length), JSON.stringify(back));
    if (st + 1 < staves) check('and the staff below', J('rangeStep', one.a, one.b, 'down').staves >= 2);
    const all = J('rangeStep', '', '', 'all');
    check('everything', all.ok && all.bars.join() === `1,${count}` && all.room === all.length && all.boxes.length > 0, JSON.stringify(all).slice(0, 300));
    check('selecting changes nothing', e.xml() === xml0);

    // copy and paste a bar
    const data = e.s.copyRange(one.a, one.b), want = shape(one, sound());
    check('copying changes nothing', data[0] === '<' && e.xml() === xml0, data.slice(0, 200));
    const to = barAt(dst, st), others = JSON.stringify(sound().filter((x) => !inside(to, [x]).length).map((x) => [x.id, x.tick, x.pitch]));
    let r = run({ type: 'paste', target: to.start, data });
    const got = J('rangeInfo', r.created ?? '', r.last ?? '');
    // voices the copied bar doesn't have keep their notes, as on desktop
    const vs = new Set(inside(one, sound()).map((x) => x.voice));
    const pasted = JSON.stringify(inside(to, sound()).filter((x) => vs.has(x.voice)).map((x) => [x.staff - to.staff, x.voice, x.tick - to.tick, x.pitch]).sort());
    check('a pasted bar has the same notes', r.ok && pasted === want, `${JSON.stringify(r)}\n${want}\n${pasted}`);
    check('the pasted bar can be selected', got.ok && got.tick === to.tick && got.length === to.length, JSON.stringify([got, to]));
    const now = new Map(sound().map((x) => [x.id, [x.id, x.tick, x.pitch]]));
    check('the other notes are untouched', others === JSON.stringify(JSON.parse(others).map((x) => now.get(x[0]) ?? null)), 'a note outside changed');
    barsOk('paste');
    const x1 = e.xml();
    e.undo();
    check('undone, no trace', e.xml() === xml0, firstDiff(xml0, e.xml()));
    n--; run({ type: 'paste', target: to.start, data });
    check('the same again', e.xml() === x1, firstDiff(x1, e.xml()));
    const saved = e.save(); other.load(saved);
    check('saved and reloaded, the same', other.xml() === x1, firstDiff(x1, other.xml()));
    e.undo();

    // off the beat: notes get split at bar lines
    const off = e.notes().find((x) => x.staff === st && x.voice === 0 && x.measure > src && x.measure < count - 2 && x.tick > tickOf(x.measure) && !x.tuplet);
    if (off) {
        r = run({ type: 'paste', target: off.id, data });
        if (r.ok) { barsOk('paste off the beat'); e.undo(); check('off the beat, undone', e.xml() === xml0, firstDiff(xml0, e.xml())); }
        else { console.log(`note ${name}: paste off the beat refused: ${r.error}`); if (r.dirty) e.load(snap); }
    }
    // delete a bar on all staves
    const whole = J('rangeInfo', barAt(src, 0).a, barAt(src, staves - 1).b);
    r = run({ type: 'deleteRange', target: whole.a, last: whole.b });
    check('deleting leaves rests', r.ok && !inside(whole, sound()).length, JSON.stringify(r));
    barsOk('delete');
    const left = J('rangeInfo', r.created, r.last);
    check('and they are selected', left.ok && left.tick === whole.tick && left.length === whole.length && left.staves === whole.staves, JSON.stringify([left, whole]));
    e.undo();
    check('delete, undone', e.xml() === xml0, firstDiff(xml0, e.xml()));

    // everything into another score, or itself again
    const big = e.s.copyRange(all.a, all.b);
    console.log(`     one bar ${data.length} characters, all ${count} bars x ${staves} staves ${big.length}`);
    if (big[0] === '<') {
        const t = performance.now(); r = run({ type: 'paste', target: all.start, data: big });
        check(`everything over itself (${Math.round(performance.now() - t)} ms)`, r.ok && shape(all, sound()) === shape(all, (other.load(snap), sound(other))), JSON.stringify(r));
        if (r.ok) { barsOk('everything'); e.undo(); }
        check('everything, undone', e.xml() === xml0, firstDiff(xml0, e.xml()));
    } else console.log(`note ${name}: copying everything: ${big}`);

    // Grace notes with marks, deleted and undone. They used to be removed twice, or not, by where they were in memory: so many of them.
    e.load(snap);
    for (const x of e.notes().filter((x) => x.staff === st && x.type === 'note' && x.voice === 0).slice(0, 12)) run({ type: 'addGrace', target: x.id, grace: 'acciaccatura' });
    run({ type: 'setMark', target: barAt(0, st).a, last: barAt(count - 1, st).b, mark: 'marcato', on: true });
    const graced = e.xml();
    for (let i = 0; i < 3; i++) { r = run({ type: 'deleteRange', target: barAt(0, st).a, last: barAt(count - 1, st).b }); e.undo(); }
    check('grace notes with marks, deleted and undone', r.ok && e.xml() === graced, firstDiff(graced, e.xml()));

    // a voice that starts later than the range, at a place inside a tuplet
    e.load(snap);
    const bar1 = e.bars().bars[to.bars[0] - 1], free = data.includes('<voice id="0">0</voice>') && bar1[3] === '4/4';
    if (free) {
        run({ type: 'deleteRange', target: to.a, last: to.b });
        run({ type: 'addRest', target: J('placeAt', to.tick, st * 4).id, offset: '0/1', duration: '1/1' });
        const made = run({ type: 'addTuplet', target: J('placeAt', to.tick, st * 4).id, ratio: '5/4' }), before = e.xml();
        r = run({ type: 'paste', target: J('placeAt', to.tick, st * 4).id, data: data.replace('<voice id="0">0</voice>', '<voice id="0">480</voice>') });
        check(`a voice that would start inside a tuplet is refused (${made.ok ? r.error : made.error})`, !made.ok || (r.error === 'that is inside a tuplet' && !r.dirty && e.xml() === before), JSON.stringify([made, r]));
    }

    // refused, without touching anything
    const last = barAt(count - 1, st);
    for (const [what, c] of [['too long for the end', { type: 'paste', target: last.start, offset: '1/4', data }], ['not music', { type: 'paste', target: to.start, data: 'hello' }],
        ['broken music', { type: 'paste', target: to.start, data: data.slice(0, 40) }], ['no such place', { type: 'paste', target: 'x', data }], ['no such range', { type: 'deleteRange', target: 'x', last: to.b }]]) {
        e.load(snap);
        r = run(c);
        check(`${what} is refused (${r.error})`, !r.ok && !r.dirty && e.xml() === xml0, JSON.stringify(r));
    }
}
process.exit(failed ? 1 : 0);

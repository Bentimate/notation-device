// Writing on drum staves, and noteheads. Usage (in Docker): node engine/test/drums-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, random, readScore, firstDiff } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('drums'), rnd = random(5);
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200)}`); };
    e.load(readScore(file)); e.load(e.save());
    const q = (f, ...a) => JSON.parse(e.s[f](...a)), start = e.xml(), known = new Set(e.bars().problems);
    let n = 0, done = 0;
    const run = (c) => { const r = e.apply({ id: `d${n++}`, ids: 2, ...c }); if (r.ok) done++; return r; };
    const reload = () => { e.load(readScore(file)); e.load(e.save()); done = 0; };
    const staves = [...new Set(e.notes().map((x) => x.staff))], isDrums = (s) => q('placeAt', 0, s * 4).staffKind === 'drums', staff = staves.find(isDrums);
    const sung = e.notes().find((x) => x.type === 'note' && !isDrums(x.staff));
    if (sung) {
        const x0 = e.xml(), on = run({ type: 'setHead', target: sung.id, head: 'cross' });
        check('a cross on a sung note', on.ok && q('headInfo', sung.id, '', 'cross').all && run({ type: 'setHead', target: sung.id, head: 'cross' }).error === 'no change', on);
        const x1 = e.xml();
        check('and off', run({ type: 'setHead', target: sung.id, head: 'normal' }).ok && q('headInfo', sung.id, '', 'normal').all);
        e.undo();
        check('undone', e.xml() === x1, firstDiff(x1, e.xml()));
        e.undo();
        check('and undone again', e.xml() === x0, firstDiff(x0, e.xml()));
        check('no drum on a pitched staff', !run({ type: 'addNote', drum: true, target: sung.id, offset: '0/1', pitch: 38, duration: '1/4' }).ok && !q('drumInfo', sung.id).ok);
    }
    if (staff === undefined) { console.log(`note ${name}: no drum staff`); continue; }
    reload();
    const drums = q('drumInfo', q('placeAt', 0, staff * 4).id).drums, key = (k) => drums.find((d) => d.key === k);
    check('the keys of this score', ['A', 'B', 'C'].every(key), drums);
    // bars of their own at the end, so that nothing is there yet
    for (let i = 0; i < 4; i++) run({ type: 'insertBar', target: '' });
    const bars = e.bars().bars.slice(-4).map((b) => b[1]), empty = done;
    const at = (tick) => e.notes().filter((x) => x.staff === staff && x.type === 'note' && x.tick === tick).map((x) => `${x.pitch}/${x.voice}/${x.length}`).sort().join(' ');
    const hit = (from, k, duration, extra = {}) => run({ type: 'addNote', drum: true, ...from, pitch: key(k).pitch, ...(duration ? { duration } : {}), ...extra });
    const want = (k, length) => `${key(k).pitch}/${key(k).voice}/${length}`, both = (...l) => l.sort().join(' ');
    // eighths on the hi-hat; the kick and snare are added with Shift
    let from = { target: q('placeAt', bars[0], staff * 4).id, offset: '0/1' }, bad = '';
    for (let i = 0; i < 8 && !bad; i++) {
        const h = hit(from, 'C', '1/8');
        if (!h.ok) { bad = JSON.stringify([i, h]); break; }
        if (i % 2 === 0) { const b = hit({ target: h.created, offset: '0/1' }, i % 4 ? 'B' : 'A'); if (!b.ok) bad = JSON.stringify([i, b]); }
        from = { target: h.created, offset: h.length };
    }
    check('a beat: hi-hat with kick and snare', !bad && [0, 1, 2].every((i) => at(bars[0] + i * 240) === [both(want('C', '1/8'), want('A', '1/8')), want('C', '1/8'), both(want('C', '1/8'), want('B', '1/8'))][i]),
        [bad, ...[0, 1, 2, 3].map((i) => at(bars[0] + i * 240))]);
    // one after the other, in two voices, over bars that hold only a rest
    from = { target: q('placeAt', bars[1], staff * 4).id, offset: '0/1' }; bad = '';
    for (const [i, k] of [...'ABABCABA'].entries()) {
        const r = hit(from, k, '1/4');
        if (!r.ok || q('placeInfo', r.created, '0/1', 0, -1).tick !== bars[1] + i * 480) { bad = JSON.stringify([i, k, r]); break; }
        from = { target: r.created, offset: r.length };
        if (at(bars[1] + i * 480) !== want(k, '1/4')) { bad = JSON.stringify([i, k, at(bars[1] + i * 480)]); break; }
    }
    check('kick and snare by turns', !bad, bad);
    const cross = e.notes().find((x) => x.staff === staff && x.tick === bars[0] && x.pitch === key('C').pitch), snare = e.notes().find((x) => x.staff === staff && x.tick === bars[0] + 480 && x.pitch === key('B').pitch);
    check('each has the head of its drum', q('headInfo', cross.id, '', 'cross').all && q('headInfo', snare.id, '', 'normal').all);
    const moved = run({ type: 'setNote', drum: true, target: snare.id, pitch: key('E').pitch });
    const headOf = (id) => ['normal', 'cross', 'diamond', 'slash', 'xcircle', 'plus'].filter((h) => q('headInfo', id, '', h).all).join();
    const typed = hit({ target: q('placeAt', bars[1], staff * 4).id, offset: '0/1' }, 'E', '1/4'), wants = headOf(typed.created);      // every drum kit has its own
    e.undo();
    check(`a snare changed to another drum gets its head (${wants || 'another'})`, moved.ok && typed.ok && headOf(snare.id) === wants, moved);
    check('a missing drum and a sounding voice are refused', run({ type: 'addNote', drum: true, target: cross.id, offset: '0/1', pitch: 2, duration: '1/4' }).error === 'no such drum');
    check('bars are intact', e.bars().problems.every((p) => known.has(p)), e.bars().problems);
    const x1 = e.xml(), saved = e.save(), here = done;
    while (done > empty) { e.undo(); done--; }
    const gone = [0, 1, 2, 3].every((i) => at(bars[i]) === '');
    check(`${here - empty} edits undone`, gone, bars.map(at));
    e.load(saved);
    check('saved and opened it is the same', e.xml() === x1, firstDiff(x1, e.xml()));
    // off the beat somewhere in the score itself
    reload();
    bad = '';
    let tries = 0;
    for (const t = Date.now(); Date.now() - t < 20000 && tries < 30 && !bad; tries++) {
        const l = e.notes().filter((x) => x.staff === staff), x = l[rnd(l.length)], x0 = e.xml(), d = drums[rnd(drums.length)];
        const r = run({ type: 'addNote', drum: true, target: x.id, offset: ['0/1', '1/8', '-1/8', '1/4'][rnd(4)], pitch: d.pitch, ...(rnd(4) ? { duration: ['1/8', '1/4', '3/8', '1/2'][rnd(4)] } : {}) });
        if (!r.ok) continue;
        const y = q('noteInfo', r.created);
        if (y.pitch !== d.pitch || y.voice !== d.voice) bad = JSON.stringify([x, d, r, y]);
        e.undo();
        if (e.xml() !== x0) bad ||= `undo: ${firstDiff(x0, e.xml())}`;
    }
    check(`${tries} hits all over, each undone`, tries > 3 && !bad, bad);
}
process.exit(failed ? 1 : 0);

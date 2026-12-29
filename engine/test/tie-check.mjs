// Ties: is what they join right? Usage (in Docker): node engine/test/tie-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, random, readScore } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('ties'), rnd = random(3);
const chordOf0 = (l, c) => l.find((x) => x.type === 'note' && x.staff === c.staff && x.voice === c.voice && x.tick === c.tick);
const ticks = (s) => { const [a, b] = s.split('/').map(Number); return a * 1920 / b; };
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim(), end = Date.now() + 40000;
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(detail).slice(0, 900)}`); };
    e.load(readScore(file)); e.load(e.save());
    // half of the notes tried are in chords, made here: few scores have them
    for (let i = 0, l = e.notes(), c = l.filter((x) => x.type === 'chord'); i < 12; i++) { const n = c[rnd(c.length)]; e.apply({ id: `c${i}`, type: 'addNote', target: n.id, pitch: chordOf0(l, n).pitch + 4 }); }
    const all = e.notes(), notes = all.filter((x) => x.type === 'note'), chordOf = (l, n) => l.filter((x) => x.type === 'note' && x.staff === n.staff && x.voice === n.voice && x.tick === n.tick);
    const inChords = notes.filter((n) => chordOf(all, n).length > 1);
    let bad = '', done = 0, split = 0, chords = 0;
    // addTied: every note goes on, tied without a gap, as far as the edit says
    for (let i = 0; i < 60 && Date.now() < end; i++) {
        const from0 = i % 2 && inChords.length ? inChords : notes, n = from0[rnd(from0.length)], duration = ['1/8', '1/4', '3/8', '1/2', '1/1', '5/4'][rnd(6)], whole = rnd(2) === 0;
        const r = e.apply({ id: `t${i}`, type: 'addTied', target: n.id, duration, ...(whole ? { chord: true } : {}) });
        if (!r.ok) continue;
        const l = e.notes(), from = whole ? chordOf(all, n) : [n], to = l.find((x) => x.id === r.created);
        chords += from.length > 1;
        for (const f of from) {
            let now = l.find((x) => x.id === f.id), steps = 0;
            const stop = to.tick + ticks(r.length);
            while (now?.tied && steps++ < 20) {
                const next = l.find((x) => x.type === 'note' && x.pitch === f.pitch && x.staff === n.staff && x.voice === n.voice && x.tick === Math.round(now.tick + ticks(now.length)));
                if (!next) { bad ||= `a gap after ${now.tick}: ${JSON.stringify([f, duration, whole])}`; break; }
                now = next;
            }
            if (Math.abs(now.tick + ticks(now.length) - stop) > 2) bad ||= `${JSON.stringify([f, duration, whole])} ends at ${now.tick + ticks(now.length)}, not ${stop}`;
            split += steps > 1;
        }
        // and nothing else at the new places
        if (chordOf(l, to).length !== from.length) bad ||= `${from.length} notes became ${chordOf(l, to).length}`;
        done++;
        e.undo();
    }
    check(`${done} notes and chords written on with ties (${split} over bar lines, ${chords} chords)`, done > 5 && chords > 0 && !bad, bad);
    // a range: every pair of neighbours with one pitch gets tied, and nothing else
    const a = all[0], b = all.at(-1), info = JSON.parse(e.s.tieInfo(a.id, b.id, false)), tied0 = notes.filter((x) => x.tied).length;
    if (info.can) {
        const r = e.apply({ id: 'all', type: 'addTie', target: a.id, last: b.id }), l = e.notes().filter((x) => x.type === 'note');
        const wrong = l.filter((x) => x.tied && !x.tiedToGrace && !l.some((y) => y.staff === x.staff && y.pitch === x.pitch && Math.abs(y.tick - x.tick - ticks(x.length)) < 2) && !notes.find((y) => y.id === x.id).tied);
        check(`all of ${info.can} possible ties in a range`, r.ok && l.filter((x) => x.tied).length > tied0 && !wrong.length, JSON.stringify([r, wrong.slice(0, 3)]));
        const left = JSON.parse(e.s.tieInfo(a.id, b.id, false));
        check('none left to tie', left.can === 0, JSON.stringify(left));
        const u = e.apply({ id: 'none', type: 'removeTie', target: a.id, last: b.id });
        check('and all taken away', u.ok && !e.notes().some((x) => x.tied && x.staff >= Math.min(a.staff, b.staff) && x.staff <= Math.max(a.staff, b.staff)), JSON.stringify(u));
    }
}
process.exit(failed ? 1 : 0);

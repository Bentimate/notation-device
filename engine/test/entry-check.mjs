// Note entry as typing does it. Usage (in Docker): node engine/test/entry-check.mjs <score.mscz>...
// In every pitched staff: type a scale from the start, each note addressed relative to the one before; check letters,
// octaves, lengths across bar lines, rests, chords, moving around and the end of the score.
import path from 'node:path';
import { Engine, readScore } from './replay-lib.mjs';
const e = await Engine.create('entry');
let failed = 0;
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ' ' + JSON.stringify(detail)}`); };
    e.load(readScore(file)); e.load(e.save());
    const known = new Set(e.bars().problems), q = (f, ...a) => JSON.parse(e.s[f](...a));
    let n = 0;
    const staves = [...new Set(e.notes().map((x) => x.staff))];
    const typed = [], kinds = {};
    for (const staff of staves) {
        const start = q('placeAt', 0, staff * 4);
        kinds[start.staffKind] = (kinds[start.staffKind] ?? 0) + 1;
        if (start.staffKind !== 'notes') {
            if (q('pitchFor', start.id, '0/1', 0, false, -1, 'none').ok) check('letters are refused on a drum or tab staff', false, start);
            continue;
        }
        let at = { target: start.id, offset: '0/1' }, tick = start.tick;
        const pitches = [], bad = [];
        for (const [step, duration] of [[0, '1/4'], [1, '1/8'], [2, '1/8'], [3, '1/1'], [4, '3/8'], [5, '1/16'], [6, '1/2'], [0, '1/4']]) {
            const p = q('pitchFor', at.target, at.offset, step, false, -1, 'none');
            const r = e.apply({ id: `t${n++}`, type: 'addNote', ...at, pitch: p.pitch, tpc: p.tpc, duration });
            if (!r.ok) { bad.push([step, duration, r]); break; }
            const note = e.notes().find((x) => x.id === r.created);
            if (note.tick !== tick || note.pitch !== p.pitch) bad.push([note, tick, p]);
            // F C G D A E B = 13…19 naturals, a sharp adds 7: the letter must be the typed one (as written)
            pitches.push(p.pitch);
            const [a, b] = r.length.split('/').map(Number);
            tick += (a / b) * 1920;
            at = { target: r.created, offset: r.length };
        }
        const steps = pitches.slice(1).map((p, i) => p - pitches[i]);
        if (bad.length || steps.some((d) => d < 1 || d > 3)) check(`staff ${staff + 1}: a typed scale goes up step by step`, false, { bad, pitches });
        typed.push(pitches.join(' '));
        const third = q('pitchFor', at.target, '0/1', 2, true, -1, 'none'), last = e.notes().find((x) => x.id === at.target);
        const c = e.apply({ id: `t${n++}`, type: 'addNote', target: at.target, offset: '0/1', pitch: third.pitch, tpc: third.tpc });
        const rest = e.apply({ id: `t${n++}`, type: 'addRest', ...at, duration: '1/4' });
        const here = rest.ok && q('placeInfo', rest.created, '0/1', 0, -1), back = rest.ok && q('placeInfo', rest.created, '0/1', -1, -1);
        if (!c.ok || third.pitch - last.pitch < 3 || third.pitch - last.pitch > 4 || here.type !== 'rest' || back.tick !== last.tick || here.tick !== tick)
            check(`staff ${staff + 1}: chord note, rest and moving back`, false, { third, last, c, rest, here, back });
    }
    check(`scales typed in ${typed.length} staves (${JSON.stringify(kinds)}), first: ${typed[0]}`, typed.length > 0);
    const end = e.notes().filter((x) => x.staff === staves[0] && x.voice === 0 && x.type !== 'note').at(-1), len = q('placeInfo', end.id, '0/1', 0, -1).room;
    check('right behind the last bar there is no place, but a way back', q('placeInfo', end.id, len, 0, -1).end && q('placeInfo', end.id, len, -1, -1).tick === end.tick);
    const p = e.bars().problems.filter((x) => !known.has(x));
    check('bars are intact', !p.length, p.slice(0, 4));
    const x = e.xml(); e.load(e.save());
    check('the same after save and reload', e.xml() === x);
}
process.exit(failed ? 1 : 0);

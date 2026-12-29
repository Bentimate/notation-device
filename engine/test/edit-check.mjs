// Changing notes that are already there. Usage (in Docker): node engine/test/edit-check.mjs [--only notes|typed|lyrics] <score.mscz>...
// In every pitched staff: accidentals, lengths and dots, voices, deleting, and lyrics when a note is written over.
import path from 'node:path';
import { Engine, readScore } from './replay-lib.mjs';
const e = await Engine.create('edit');
let failed = 0;
const args = process.argv.slice(2), only = args[0] === '--only' ? args.splice(0, 2)[1] : '';   // parts to run side by side
for (const file of args) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ' ' + JSON.stringify(detail).slice(0, 700)}`); };
    e.load(readScore(file)); e.load(e.save());
    const known = new Set(e.bars().problems), info = (id) => JSON.parse(e.s.noteInfo(id));
    let n = 0;
    const run = (c) => e.apply({ id: `e${n++}`, ...c });
    const bad = { typed: [], accidentals: [], lengths: [], voices: [], deleting: [], clicking: [] };
    let staves = 0;
    const saved = [];
    const all = e.notes();
    for (const staff of only === 'lyrics' ? [] : new Set(all.map((x) => x.staff))) {
        // a note of a chord of its own, a quarter or longer, outside tuplets
        const own = all.filter((x) => x.staff === staff && x.voice === 0 && x.type === 'note' && !x.tied)
            .filter((x, _, l) => l.filter((y) => y.tick === x.tick).length === 1).map((x) => ({ ...x, ...info(x.id) }))
            .find((x) => x.ok && x.staffKind === 'notes' && x.length === '1/4' && x.dots === 0);
        if (!own) continue;
        staves++;
        const id = own.id, h = e.hash();
        const back = (k, what) => { for (; k > 0; k--) e.undo(); if (e.hash() !== h) bad[what].push('undo leaves a trace'); };

        if (only === 'typed' || !only) {
        // a sign typed before a letter is drawn, also when the key or an earlier note already gives it; without one it isn't then
        let done = 0;
        const typed = (step, a, above) => {
            const q = JSON.parse(e.s.pitchFor(id0, '0/1', step, above, -1, a));
            if (!q.ok) return bad.typed.push([step, a, q]);
            const r = run({ type: 'addNote', target: id0, ...(above ? {} : { offset: '0/1', duration: '1/4' }), pitch: q.pitch, tpc: q.tpc, ...(a !== 'none' ? { accidental: a } : {}) });
            done += r.ok;
            if (!r.ok) { if (!above) bad.typed.push([step, a, r]); return; }
            if (!above) id0 = r.created;
            const i = info(r.created);
            if (a !== 'none' && i.accidental !== a) bad.typed.push([step, a, above, q, i]);
            // (a grace note with another sign right before makes one necessary)
            if (a === 'none' && i.accidental !== 'none' && !graceThere) bad.typed.push([step, 'a sign nobody typed', i]);
        };
        // notes() doesn't list grace notes: is there one in the chord before it in the file?
        const upTo = e.xml().split(id)[0].split('<Chord>'), graceThere = /<(acciaccatura|appoggiatura|grace\w+)\/>/.test(upTo.at(-2) ?? '');
        let id0 = id;
        for (let step = 0; step < 7; step++) for (const a of ['natural', 'sharp', 'flat', 'sharp2', 'flat2', 'none']) typed(step, a, false);
        typed(0, 'none', false); typed(2, 'natural', true); typed(5, 'flat', true); typed(1, 'sharp', true);
        const xt = e.xml(), hot = e.save();
        back(done, 'typed');
        if (!saved.length) saved.push([xt, hot]);
        if (only) continue;
        }


        // accidentals: the letter stays, the pitch follows
        const p = {};
        let done = 0;
        for (const a of ['natural', 'sharp', 'flat', 'sharp2', 'flat2']) {
            const r = run({ type: 'setAccidental', target: id, accidental: a });
            done += r.ok; p[a] = info(id).pitch;
            if (!r.ok && r.error !== 'no change') bad.accidentals.push([a, r]);
            if (info(id).accidental !== a) bad.accidentals.push([a, 'is not drawn', info(id)]);
        }
        if (p.sharp - p.natural !== 1 || p.flat - p.natural !== -1 || p.sharp2 - p.natural !== 2 || p.flat2 - p.natural !== -2) bad.accidentals.push(p);
        const r0 = run({ type: 'setAccidental', target: id, accidental: 'none' });
        done += r0.ok;
        if (!r0.ok || info(id).accidental !== 'none' || Math.abs(info(id).pitch - p.natural) > 1) bad.accidentals.push(['none', r0, info(id)]);
        back(done, 'accidentals');

        // lengths, addressed by the note
        for (const [d, base, dots] of [['1/8', '1/8', 0], ['3/8', '1/4', 1], ['7/16', '1/4', 2], ['1/16', '1/16', 0], ['1/4', '1/4', 0]]) {
            const r = run({ type: 'setDuration', target: id, duration: d }), i = info(id);
            if (r.ok && i.ok && i.base === base && i.dots === dots) { back(1, 'lengths'); continue; }
            if (r.error === 'no change' && d === '1/4') continue;
            // over a bar line it is split and tied, and near the end there may be no room
            const inBar = JSON.parse(e.s.listNotes()).items.find((x) => x.id === id);
            if (r.ok && inBar && e.notes().some((x) => x.id === id && x.tied)) { back(1, 'lengths'); continue; }
            bad.lengths.push([d, r, i, own]);
            if (r.ok) back(1, 'lengths');
        }

        // voice 2 and back
        const v = run({ type: 'setVoice', target: id, voice: 1 });
        if (!v.ok) { if (v.error !== 'that voice has other notes here') bad.voices.push(v); } else {
            const i = info(v.created), w = run({ type: 'setVoice', target: v.created, voice: 0 });
            if (i.voice !== 1 || i.pitch !== own.pitch || i.tick !== own.tick || info(id).ok) bad.voices.push(['to 2', i, own]);
            if (!w.ok || info(w.created).voice !== 0 || info(w.created).pitch !== own.pitch) bad.voices.push(['back', w]);
            back(1 + w.ok, 'voices');
        }
        // a note typed under it into a voice that has nothing yet, the next one behind it, then both gone again
        const at = JSON.parse(e.s.placeInfo(id, '0/1', 0, 3));
        if (at.type !== 'empty' || at.tick !== own.tick || at.track !== staff * 4 + 3) bad.voices.push(['empty place', at]);
        const q = JSON.parse(e.s.pitchFor(id, '0/1', 0, false, 3, 'sharp')), natural = JSON.parse(e.s.pitchFor(id, '0/1', 0, false, 3, 'natural')), x = run({ type: 'addNote', target: id, offset: '0/1', voice: 3, pitch: q.pitch, tpc: q.tpc, duration: '1/8' });
        const x2 = x.ok && run({ type: 'addNote', target: x.created, offset: '1/8', pitch: q.pitch, tpc: q.tpc, duration: '1/8' });
        if (!x.ok || !x2.ok || info(x.created).voice !== 3 || q.pitch !== natural.pitch + 1 || info(x2.created).tick !== own.tick + 240 || info(id).pitch !== own.pitch) bad.voices.push(['typed', q, x, x2, x.ok && info(x.created)]);
        else {
            const g = [run({ type: 'deleteNote', target: x.created }), run({ type: 'deleteNote', target: x2.created })];
            for (const k of e.notes().filter((y) => y.staff === staff && y.voice === 3 && y.type === 'rest')) g.push(run({ type: 'deleteNote', target: k.id }));
            if (g.some((y) => !y.ok) || info(g[0].created).ok && e.notes().some((y) => y.staff === staff && y.voice === 3)) bad.deleting.push(['voice 4 emptied', g]);
            back(g.length + 2, 'deleting');
        }
        // deleting leaves a rest, which can be selected and changed
        const d = run({ type: 'deleteNote', target: id }), rest = d.ok && info(d.created);
        if (!d.ok || rest.type !== 'rest' || rest.tick !== own.tick || rest.base !== '1/4') bad.deleting.push([d, rest]);
        else {
            const hit = JSON.parse(e.s.noteAt(rest.page, rest.x + rest.w / 2, rest.y + rest.h / 2));
            if (hit.id !== rest.id) bad.clicking.push([rest, hit]);
            if (run({ type: 'deleteNote', target: rest.id }).ok) bad.deleting.push('a rest of voice 1 went away');
        }
        back(d.ok ? 1 : 0, 'deleting');
    }
    if (only !== 'lyrics') for (const [what, l] of Object.entries(bad).filter(([w]) => !only || (w === 'typed') === (only === 'typed'))) check(`${what} in ${staves} staves`, staves > 0 && !l.length, l.slice(0, 3));

    const words = () => (e.xml().match(/<Lyrics>[\s\S]*?<\/Lyrics>/g) ?? []).map((l) => l.replace(/<(eid|linkedTo)>.*?<\/\1>/g, '').replace(/\s+/g, ' '));
    const w0 = only && only !== 'lyrics' ? [] : words();
    if (only && only !== 'lyrics') { /* another part */ } else if (!w0.length) { console.log(`note ${name}: no lyrics to test with`); } else {
        // which chord carries one: writing a rest over it takes it away
        let kept = 0, tried = 0, wrong = [];
        for (const c of all.filter((x) => x.type === 'chord' && x.voice === 0)) {
            if (tried === 5) break;
            const r = run({ type: 'addRest', target: c.id, offset: '0/1', duration: c.length });
            if (!r.ok) { if (r.dirty) break; continue; }
            const lost = words().length < w0.length;
            e.undo();
            if (!lost) continue;
            tried++;
            const a = run({ type: 'addNote', target: c.id, offset: '0/1', pitch: 67, duration: c.length }), w1 = words();
            if (a.ok && JSON.stringify(w1) === JSON.stringify(w0)) kept++; else wrong.push([c, a, w0.length, w1.length, w1.find((l, i) => l !== w0[i]), w0.find((l, i) => l !== w1[i])]);
            const x = e.xml(); e.undo();
            if (JSON.stringify(words()) !== JSON.stringify(w0)) wrong.push('undo changes the words');
        }
        check(`the words stay when a note is written over (${kept} of ${tried})`, tried > 0 && kept === tried, wrong.slice(0, 2));
    }
    // Lines behind syllables whose note was replaced must go, or every layout moves the staves further apart.
    const hyphens = new Set((e.xml().match(/<Chord>[\s\S]*?<\/Chord>/g) ?? []).filter((c) => /<syllabic>(begin|middle)</.test(c)).map((c) => c.match(/<Note>\s*<eid>(.*?)<\/eid>/)?.[1]));
    const tall = () => Math.max(...JSON.parse(e.drawnBars()).map((b) => b.h)), grows = [];
    let moved = 0;
    if ((!only || only === 'lyrics')) for (const x of all.filter((y) => y.voice === 0 && hyphens.has(y.id)).filter((_, i, l) => i % Math.ceil(l.length / 6) === 0)) {
        if (!run({ type: 'setVoice', target: x.id, voice: 1 }).ok) continue;
        moved++;
        for (let i = 0; i < 4; i++) e.relayout();
        const h = tall();
        for (let i = 0; i < 4; i++) e.relayout();
        if (Math.abs(tall() - h) > 1) grows.push([x, h, tall()]);
        e.undo();
    }
    if (moved) check(`staves stay where they are with syllables in another voice (${moved})`, !grows.length, grows.slice(0, 2));
    const end = e.save();
    const pr = e.bars().problems.filter((x) => !known.has(x));
    check('bars are intact', !pr.length, pr.slice(0, 4));
    if (saved.length) check('typed signs are the same after save and reload', saved.every(([x, f]) => { e.load(f); return e.xml() === x; }));
    e.load(end);
    const x = e.xml(); e.load(e.save());
    check('the same after save and reload', e.xml() === x);
}
process.exit(failed ? 1 : 0);

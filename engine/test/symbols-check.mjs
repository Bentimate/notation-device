// The palette: key and time signatures, tempo, texts, bar lines, jumps, endings, grace notes.
// Usage (in Docker): node engine/test/symbols-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, random, readScore, firstDiff } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('symbols'), rnd = random(7);
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900)}`); };
    const fresh = () => { e.load(readScore(file)); e.load(e.save()); };
    fresh();
    let n = 0;
    const run = (c) => e.apply({ id: `s${n++}`, ids: 2, ...c }), info = (a, b = '') => JSON.parse(e.s.symbolInfo(a, b)), bars = () => e.bars().bars;
    /** Applied, as wanted, the same after an undo, a second time, and after saving and opening. */
    function there(what, cmd, has) {
        const x0 = e.xml(), look = () => info(cmd.target, cmd.last), r = run(cmd), x1 = e.xml(), i = look();
        if (!r.ok || !has(i)) return check(what, false, [cmd, r, i]);
        if (run(cmd).error !== 'no change' && cmd.type !== 'addGrace') return check(`${what}, twice`, false, cmd);
        if (cmd.type === 'addGrace') e.undo();
        e.undo();
        if (e.xml() !== x0) return check(`${what}, undone`, false, firstDiff(x0, e.xml()));
        e.apply({ id: `s${n - 2}`, ids: 2, ...cmd });
        if (e.xml() !== x1) return check(`${what}, again`, false, firstDiff(x1, e.xml()));
        const saved = e.save(), x2 = e.xml();
        e.load(saved);
        check(what, e.xml() === x2 && has(look()), firstDiff(x2, e.xml()));
        return r;
    }
    const pick = () => { const l = e.notes().filter((x) => x.type === 'note' && x.measure > 0 && x.measure < bars().length - 2 && JSON.parse(e.s.noteInfo(x.id)).ok); return l[rnd(l.length)]; };
    let a = pick(), bar = bars()[a.measure][0], next = bars()[a.measure + 1][0];
    const key = info(bar).key === 3 ? -2 : 3;
    there('a key', { type: 'setKey', target: a.id, key }, (i) => i.key === key && i.keyHere);
    there('no key', { type: 'setKey', target: bar }, (i) => !i.keyHere);
    there('a tempo', { type: 'setTempo', target: a.id, text: 'Swing & "roll"', bpm: 132, beat: '3/8' }, (i) => i.tempo?.words === 'Swing & "roll"' && i.tempo.bpm === 132 && i.tempo.beat === '3/8');
    there('another tempo', { type: 'setTempo', target: a.id, text: 'Allegro' }, (i) => i.tempo?.words === 'Allegro' && !i.tempo.bpm);
    there('no tempo', { type: 'setTempo', target: a.id }, (i) => i.tempo === null);
    for (const style of ['staff', 'expression', 'system', 'rehearsal']) {
        there(`${style} text`, { type: 'setText', target: a.id, style, text: 'a <b> & "c"' }, (i) => i.texts[style] === 'a <b> & "c"');
        there(`no ${style} text`, { type: 'setText', target: a.id, style, text: '' }, (i) => i.texts[style] === undefined);
    }
    there('a counted rehearsal mark', { type: 'setText', target: a.id, style: 'rehearsal' }, (i) => i.texts.rehearsal?.length > 0);
    for (const line of ['double', 'dashed', 'dotted', 'final', 'normal']) if (info(bar).barLine !== line) there(`${line} bar line`, { type: 'setBarLine', target: bar, line }, (i) => i.barLine === line);
    there('repeat signs', { type: 'setBarLine', target: bar, last: next, line: 'repeat', on: true }, (i) => i.startRepeat && i.endRepeat);
    there('no end repeat', { type: 'setBarLine', target: next, line: 'endRepeat', on: false }, (i) => !i.endRepeat);
    for (const sign of ['segno', 'coda', 'fine', 'toCoda', 'DC', 'DSalCoda']) if (!info(bar).jumps.includes(sign)) there(sign, { type: 'setJump', target: bar, sign, on: true }, (i) => i.jumps.includes(sign));
    check('one jump in a bar', !info(bar).jumps.includes('DC'), info(bar));
    there('no segno', { type: 'setJump', target: bar, sign: 'segno', on: false }, (i) => !i.jumps.includes('segno'));
    there('a first ending', { type: 'setEnding', target: bar, ending: 1 }, (i) => i.ending === 1);
    there('a second ending', { type: 'setEnding', target: next, ending: 2, open: true }, (i) => i.ending === 2);
    check('beside the first one', info(bar).ending === 1, info(bar));
    there('no ending', { type: 'setEnding', target: bar, last: next }, (i) => i.ending === 0);
    a = pick();
    for (const grace of ['acciaccatura', 'appoggiatura', 'grace4', 'grace16', 'grace32', 'after8', 'after16', 'after32']) {
        const r = there(grace, { type: 'addGrace', target: a.id, grace }, () => true);
        if (!r) continue;
        const up = run({ type: 'setNote', target: r.created, pitch: 71 }), gone = run({ type: 'deleteNote', target: r.created });
        check(`${grace} moved and deleted`, up.ok && gone.ok, [up, gone]);
    }
    // the time: bars made anew, nothing lost
    fresh();
    a = pick(); bar = bars()[a.measure][0];
    const was = info(bar).time, time = was === '3/4' ? '2/4' : '3/4', sum = () => bars().reduce((s, b) => s + b[1] * 0 + eval(b[2]), 0), notes = () => e.notes().filter((x) => x.type === 'note').length;
    const s0 = sum(), n0 = notes(), r = run({ type: 'setTime', target: bar, time }), s1 = sum(), all = bars(), b = all[a.measure];
    const known = new Set((fresh(), e.bars().problems));
    run({ type: 'setTime', target: bar, time });
    check(`${was} to ${time}: bars and notes`, r.ok && b[3] === time && b[2] === time && s1 >= s0 && s1 < s0 + eval(time) * 40 && notes() >= n0, [r, b, s0, s1, n0, notes()]);
    check('its bars are whole', !e.bars().problems.some((p) => !known.has(p)), e.bars().problems);
    const x1 = e.xml();
    e.load(e.save());
    check('saved and opened', e.xml() === x1, firstDiff(x1, e.xml()));
    const now = info(bars()[a.measure][0]);
    check('shown', now.time === time && now.timeHere, now);
    const off = run({ type: 'setTime', target: bars()[a.measure][0] });
    check('and taken away', off.ok && !info(bars()[a.measure][0]).timeHere, off);
    for (const c of [{ type: 'setTime', time: '3/5' }, { type: 'setTime', time: '4/4x' }, { type: 'setKey', key: 9 }, { type: 'setText', style: 'poem', text: 'a' }, { type: 'setText', style: 'staff' }, { type: 'setTempo', bpm: 0.1 },
        { type: 'setTempo', bpm: 90, beat: '1/7' }, { type: 'setBarLine', line: 'zigzag' }, { type: 'setJump', sign: 'up', on: true }, { type: 'setEnding', ending: 12 }, { type: 'addGrace', grace: 'long' }])
        if (run({ target: e.notes().find((x) => x.type === 'note').id, ...c }).ok) check(`${JSON.stringify(c)} is refused`, false);
    for (const type of ['setKey', 'setTime', 'setTempo', 'setText', 'setBarLine', 'setJump', 'setEnding', 'addGrace']) if (run({ type, target: 'nothing', key: 1, time: '3/4', text: 'a', style: 'staff', line: 'double', sign: 'coda', on: true, ending: 1, grace: 'grace4' }).ok) check(`${type} on nothing is refused`, false);
}
// A triplet as long as its bar can't cross a bar line: refused with the bar's number, and fine once it is deleted.
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + JSON.stringify(detail).slice(0, 900)}`); };
    e.load(readScore(file)); e.load(e.save());
    let n = 0;
    const run = (c) => e.apply({ id: `t${n++}`, ids: 2, ...c }), bars = () => e.bars().bars;
    const at = bars().findIndex((b, i) => i > 0 && b[2] === '4/4' && b[3] === '4/4');
    if (at < 0) { console.log(`note ${name}: no bar in 4/4`); continue; }
    const whole = JSON.parse(e.s.barRange(bars()[at][1], 0)), rest = run({ type: 'deleteRange', target: whole.a, last: whole.b });
    const three = run({ type: 'addTuplet', target: rest.created ?? whole.a, count: 3 });
    if (!three.ok) { console.log(`note ${name}: no triplet there: ${three.error}`); continue; }
    const saved = e.save(), x = e.xml(), no = run({ type: 'setTime', target: bars()[at][0], time: '3/4' });
    check('a triplet in the way is named', !no.ok && new RegExp(`^bar ${at + 1}, .*a tuplet would cross a bar line`).test(no.error), no);
    check('a change is owned up to', no.dirty || e.xml() === x, no);
    e.load(saved);
    if (bars()[at - 1][2] === '4/4' && bars()[at - 1][3] === '4/4')      // the new bar line is in its middle: MuseScore would halve it
        check('nor is one halved', /a tuplet would cross/.test(e.s.timeProblem(bars()[at - 1][0], '3/4')) && !e.s.timeProblem(bars()[at - 1][0], '2/2') && e.xml() === x);
    const strict = run({ type: 'setTime', target: bars()[at - 1][0], time: '3/4', whole: true });
    check('refused with `whole`, and nothing touched', !strict.ok && !strict.dirty && /a tuplet would cross/.test(strict.error) && e.xml() === x, strict);
    const now = JSON.parse(e.s.barRange(bars()[at][1], 0));
    run({ type: 'deleteRange', target: now.a, last: now.b });
    const yes = run({ type: 'setTime', target: bars()[at][0], time: '3/4' });
    check('without it the time changes', yes.ok || /tuplet/.test(yes.error), yes);

    // What the user chose must be in the file: a bar line before a repeat sign (layout hides it), and the loudness of a changed dynamic.
    e.load(readScore(file)); e.load(e.save());
    const two = e.bars().bars, k = two.findIndex((b, i) => i > 0 && i < two.length - 2);
    run({ type: 'setBarLine', target: two[k + 1][0], line: 'startRepeat', on: true });
    const dotted = run({ type: 'setBarLine', target: two[k][0], line: 'dotted', on: true }), shown = e.bars().bars[k][4];
    e.load(e.save());
    check('a bar line before a repeat sign is saved', dotted.ok && shown === e.bars().bars[k][4] && shown !== two[k][4], [dotted, two[k][4], shown, e.bars().bars[k][4]]);
    const sings = e.notes().find((x) => x.type === 'note' && x.voice === 0), loud = () => [...e.xml().matchAll(/<subtype>(mf|sfz)<\/subtype>\s*<velocity>(\d+)/g)].map((m) => m[1] + m[2]).sort().join();
    run({ type: 'setDynamic', target: sings.id, text: 'mf' });
    const kept = e.save(); run({ type: 'setDynamic', target: sings.id, text: 'sfz' });
    const open = loud(); e.load(kept); run({ type: 'setDynamic', target: sings.id, text: 'sfz' });
    check(`a changed dynamic gets its own loudness (${open})`, /sfz112/.test(loud()) && loud() === open, [open, loud()]);
}
process.exit(failed ? 1 : 0);

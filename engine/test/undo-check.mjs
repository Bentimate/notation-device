// Undo and redo of one's own edits. Usage (in Docker): node engine/test/undo-check.mjs <score.mscz> [--seed n]
// Taking edits back must give exactly the score without them, whoever edited in between; and nobody loses work by it.
import path from 'node:path';
import { Engine, Client, random, randomCommand, firstDiff, readScore } from './replay-lib.mjs';
const args = process.argv.slice(2), s = args.indexOf('--seed'), rnd = random(s < 0 ? 1 : +args.splice(s, 2)[1]);
const name = path.basename(args[0], '.mscz').trim();
let failed = 0;
const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + detail}`); };
const e = await Engine.create('undo');
e.load(readScore(args[0]));
const snap = e.save();
const xmlOf = (cmds) => { const c = new Client(e, snap); c.receive(...cmds); return e.xml(); };
const same = (what, x, y) => check(what, x === y, firstDiff(x, y));

// 1. A row of edits, all taken back and all put back.
{
    const c = new Client(e, snap), at = [e.xml()], ids = [];
    for (let i = 0; ids.length < 8 && i < 60; i++) {
        const cmd = randomCommand(e, `a${i}`, rnd, 4);
        if (!cmd || cmd.type.endsWith('Bar') || cmd.type === 'setTime') continue;      // these wait for their number
        if (c.edit(cmd).ok) { if (e.xml() === at.at(-1)) continue; /* a paste of what is there */ ids.push(cmd.id); at.push(e.xml()); } else c.withdraw(cmd.id);
    }
    let bad = '', n = 0;
    for (let i = ids.length - 1; i >= 0; i--) { const r = c.edit({ id: `u${n++}`, type: 'undo', target: ids[i] }), x = e.xml(); if (!r.ok || x !== at[i]) bad ||= `undo ${i}: ${r.error} ${firstDiff(at[i], x)}`; }
    for (let i = 0; i < ids.length; i++) { const r = c.edit({ id: `u${n++}`, type: 'redo', target: ids[i] }), x = e.xml(); if (!r.ok || x !== at[i + 1]) bad ||= `redo ${i}: ${r.error} ${firstDiff(at[i + 1], x)}`; }
    check(`${ids.length} edits undone and redone one by one`, ids.length === 8 && !bad, bad);
    const again = c.edit({ id: 'twice', type: 'redo', target: ids[0] });
    check('redoing what stands does nothing', !again.ok && again.error === 'no change');
}

// 2. Others edit in between: the result is the log without the edit, also for someone who sees it later and from another snapshot.
const notes = () => e.notes().filter((x) => x.type === 'note' && x.voice === 0 && !x.tied);
{
    const c = new Client(e, snap), l = notes(), a = l[0], b = l.find((x) => x.measure > a.measure) ?? l.at(-1);
    const mine = { id: 'm1', type: 'setNote', target: a.id, pitch: a.pitch + 1 }, mine2 = { id: 'm2', type: 'deleteNote', target: b.id };
    const other = { id: 'o1', type: 'setNote', target: l.find((x) => x.id !== a.id && x.id !== b.id).id, pitch: 61 }, bar = { id: 'o2', type: 'insertBar', target: '' };
    const undo = { id: 'u1', type: 'undo', target: 'm1' };
    c.receive(mine, other, mine2);
    const r = c.edit(undo);
    check('an edit with others after it can be undone', r.ok, r.error);
    same('it is as if it had never been made', e.xml(), xmlOf([other, mine2]));
    const d = new Client(e, snap);
    d.receive(mine, other); d.edit(undo); d.receive(mine2, bar);          // the undo is still pending when others' edits arrive
    d.receive(undo);
    const x = e.xml();
    same('also while others go on, over an added bar', x, xmlOf([other, mine2, bar]));
    d.newBase();
    d.receive({ id: 'r1', type: 'redo', target: 'm1' });
    same('redo from before a snapshot', e.xml(), xmlOf([mine, other, mine2, bar]));
}

// 3. Somebody built on it: wrote into the rest left by shortening a note, or changed what was left of a note written over.
for (const [what, edit, type, build] of [
    ['a note in a rest it left', { type: 'setDuration', duration: '1/16' }, 'rest', { type: 'addNote', pitch: 72 }],
    ['a change to a note it left', { type: 'addNote', offset: '0/1', pitch: 67, duration: '1/16' }, 'note', { type: 'setNote', pitch: 73 }],
]) {
    const c = new Client(e, snap), l = notes(), q = l.find((x) => ['1/4', '1/2', '1/1'].includes(x.length) && l.filter((y) => y.staff === x.staff && y.tick === x.tick).length === 1) ?? l.find((x) => ['1/4', '1/2', '1/1'].includes(x.length));
    if (!q) { check(`a note to shorten, for ${what}`, false, 'none'); continue; }
    c.receive({ id: 'm1', target: q.id, ...edit });
    const left = e.notes().find((x) => x.type === type && x.staff === q.staff && x.voice === 0 && x.tick > q.tick && x.tick < q.tick + 480);
    if (!left) { check(`something left behind, for ${what}`, false, JSON.stringify(q)); continue; }
    const alone = c.edit({ id: 'u0', type: 'undo', target: 'm1' });
    c.receive({ id: 'o1', target: left.id, ...build });           // numbered before our undo
    c.receive({ id: 'u0', type: 'undo', target: 'm1' });
    check(`undone alone, but refused once somebody made ${what}`, alone.ok && e.notes().some((x) => x.pitch === build.pitch && x.tick === left.tick && x.staff === q.staff), JSON.stringify(alone));
    const before = e.xml(), r = c.edit({ id: 'u1', type: 'undo', target: 'm1' });
    check(`refused with a reason: ${what}`, !r.ok && /builds on it/.test(r.error), JSON.stringify(r));
    c.withdraw('u1');
    same(`and nothing changes: ${what}`, e.xml(), before);
}
// 3b. Somebody replaced it: my undo would change nothing, so it is refused, and theirs brings mine back.
{
    new Client(e, snap);
    const l = notes().filter((x) => !x.grace), info = (id) => JSON.parse(e.s.noteInfo(id)), pitched = l.filter((x) => info(x.id).staffKind === 'notes'), alone = pitched.find((x) => ['1/4', '1/2', '1/1'].includes(x.length) && l.filter((y) => y.staff === x.staff && y.tick === x.tick).length === 1 && !info(x.id).marks.length && !info(x.id).dynamic) ?? pitched[0];
    if (!alone) console.log(`note ${name}: no staff with pitches`);
    else {
    const T = { target: alone.id }, p = alone.pitch, V = 7;
    for (const [what, mine, theirs] of [
        ['a dynamic', { type: 'setDynamic', text: 'p' }, { type: 'setDynamic', text: 'mf' }],
        ['a syllable', { type: 'setLyric', verse: V, text: 'one', join: 'space' }, { type: 'setLyric', verse: V, text: 'two' }],
        ['a sign', { type: 'setAccidental', accidental: 'sharp2' }, { type: 'setAccidental', accidental: 'flat2' }],
        ['a pitch', { type: 'setNote', pitch: p + 1 }, { type: 'setNote', pitch: p + 3 }],
        ['a mark', { type: 'setMark', mark: 'marcato', on: true }, { type: 'setMark', mark: 'accent', on: true }],
        ['a length', { type: 'setDuration', duration: '1/16' }, { type: 'setDuration', duration: '1/32' }],
        ['a note written over', { type: 'addNote', offset: '0/1', pitch: p + 2, duration: alone.length }, { type: 'addNote', offset: '0/1', pitch: p + 5, duration: alone.length }],
        ['a line', { type: 'setLine', line: 'cresc', on: true }, { type: 'setLine', line: 'dim', on: true }],
        ['a line taken away', { type: 'setLine', line: 'crescText', on: true }, { type: 'setLine', line: 'crescText', on: false }],
        ['a dynamic taken away', { type: 'setDynamic', text: 'p' }, { type: 'setDynamic', text: '' }],
    ]) {
        const c = new Client(e, snap), at0 = e.xml(), undo = (id, target) => c.edit({ id, type: 'undo', target, visible: true });
        c.receive({ id: 'm1', ...T, ...mine });
        const at1 = e.xml();
        c.receive({ id: 'o1', ...T, ...(what === 'a note written over' ? { target: e.s.commandId('m1') } : {}), ...theirs });
        const at2 = e.xml();
        if (at1 === at0 || at2 === at1) { check(`${what}: two edits`, false); continue; }
        const r = undo('u1', 'm1'), same2 = e.xml() === at2;
        if (r.ok) c.receive({ id: 'u1', type: 'undo', target: 'm1', visible: true }); else c.withdraw('u1');
        const r2 = undo('u2', 'o1'), x = e.xml();
        // a sign or length can leave more than the other edit covers; then the first undo does change something
        check(`${what}, replaced by somebody: ${r.ok ? 'my undo still changes something' : 'my undo is refused, theirs brings mine back'}`, r2.ok && (r.ok ? ['a length', 'a sign'].includes(what) && !same2 : same2 && x === at1), `${JSON.stringify([r, r2, same2])} ${firstDiff(at1, x)}`);
        if (!r.ok) {
            check(`${what}: mine can be undone then`, undo('u3', 'm1').ok && e.xml() === at0, firstDiff(at0, e.xml()));
        }
    }
    // both made the same edit at once: taking one back leaves the other's, which is theirs to undo
    const c = new Client(e, snap), at0 = e.xml(), same1 = { ...T, type: 'setDynamic', text: 'p' };
    c.receive({ id: 'm1', ...same1 }, { id: 'o1', ...same1 });
    const a = c.edit({ id: 'u1', type: 'undo', target: 'm1', visible: true }), has = info(alone.id).dynamic;
    const b = c.edit({ id: 'u2', type: 'undo', target: 'o1', visible: true });
    check('the same edit made by two: gone when both take it back', a.ok && has === 'p' && b.ok && e.xml() === at0, JSON.stringify([a, has, b]));
    const t = performance.now(); e.music(); console.log(`note ${name}: comparing takes ${Math.round(performance.now() - t)} ms`);
    }
}
// 4. Bars. Numbers in the texts are for a score of ten bars where bar 5 is deleted.
{
    const ids = () => e.bars().bars.map((b) => b[0]);
    const musicOf = (bar) => { const i = ids().indexOf(bar); return JSON.stringify(e.notes().filter((x) => x.measure === i).map((x) => [x.id, x.type, x.staff, x.voice, x.length, x.pitch])); };
    const start = () => { const c = new Client(e, snap); return c; };
    let c = start();
    const all = ids(), k = Math.min(4, all.length - 2), mine = all[k], next = all[k + 1], music = musicOf(mine), before = e.xml();
    const del = { id: 'd1', type: 'deleteBar', target: mine }, ins = { id: 'i1', type: 'insertBar', target: next };
    c.receive(del, ins);
    const fresh = ids()[k];
    check('bar 5 is deleted and somebody inserts a new bar 5', !all.includes(fresh) && !ids().includes(mine) && ids()[k + 1] === next);
    const rest = e.notes().find((x) => x.measure === k && x.type === 'rest'), wrote = { id: 'w1', type: 'addNote', target: rest.id, pitch: 72, duration: '1/4' };
    c.receive(wrote);
    const theirs = musicOf(fresh), t = performance.now();
    let r = c.edit({ id: 'u1', type: 'undo', target: 'd1' });
    const ms = Math.round(performance.now() - t);
    check(`undo: ours is bar 5 again, theirs is bar 6 (${ms} ms)`, r.ok && ids()[k] === mine && ids()[k + 1] === fresh && ids()[k + 2] === next, r.error ?? JSON.stringify(ids().slice(k - 1, k + 4)));
    check('with our music, and theirs', musicOf(mine) === music && musicOf(fresh) === theirs && theirs.includes('72'), `${musicOf(mine)}\n${music}`);
    same('as if it had never been deleted', e.xml(), xmlOf([ins, wrote]));

    c = start(); c.receive(del);
    r = c.edit({ id: 'u1', type: 'undo', target: 'd1' });
    check('nobody else: exactly as before', r.ok && e.xml() === before, firstDiff(before, e.xml()));
    r = c.edit({ id: 'v1', type: 'redo', target: 'd1' });
    check('redo deletes it again', r.ok && !ids().includes(mine));

    // Notes written on every staff of the new bar stay on their staff, though what else the edits made has changed.
    c = start(); c.receive(del, ins);
    const on = (b) => { const i = ids().indexOf(b); return JSON.stringify(e.notes().filter((x) => x.measure === i && x.type === 'note').map((x) => [x.staff, x.pitch, x.length])); };
    e.notes().filter((x) => x.measure === k && x.type === 'rest' && x.voice === 0).forEach((x, i) => c.receive({ id: `s${i}`, type: 'addNote', target: x.id, pitch: 60 + x.staff, duration: '1/4' }));
    const all8 = on(fresh);
    r = c.edit({ id: 'u5', type: 'undo', target: 'd1' });
    check('notes on every staff stay on their staff', r.ok && on(fresh) === all8 && JSON.parse(all8).length > 0, `${r.error} ${all8}\n${on(fresh)}`);

    // several new bars in one go are what as many edits make, and one undo takes them back. Not compared: a rest over several bars in a part
    // keeps the length it had when it was made, so with single edits it is too short.
    for (const target of [next, all[0], '']) {
        c = start();
        const many = c.edit({ id: 'n3', type: 'insertBar', target, count: 12 }), at = target ? all.indexOf(target) : all.length;
        c.receive({ id: 'n3', type: 'insertBar', target, count: 12 });       // only now it applies
        const now = ids();
        const plain = () => e.xml().replace(/<(eid|linkedTo)>.*<\/\1>/g, '').replace(/(<durationType>measure<\/durationType>\s*)<duration>.*/g, '$1'), many12 = plain(), fresh = now.slice(at, at + 12);
        check('twelve new bars, in their place', many.ok && now.length === all.length + 12 && now.filter((b) => !all.includes(b)).join() === fresh.join(), many.error);
        r = c.edit({ id: 'nu', type: 'undo', target: 'n3' });
        same('one undo takes all twelve back', e.xml(), before);
        r = c.edit({ id: 'nr', type: 'redo', target: 'n3' });
        check('redo says which', r.ok && ids().slice(at, at + 12).join() === fresh.join() && r.last === fresh[11], JSON.stringify([r, fresh]).slice(0, 400));
        c = start(); c.receive(...Array.from({ length: 12 }, (_, i) => ({ id: `o${i}`, type: 'insertBar', target })));
        same('as twelve single ones', many12, plain());
    }

    // several bars are one edit
    if (all.length > k + 2) {
        c = start(); c.receive({ id: 'd2', type: 'deleteBar', target: all[k - 1], last: all[k + 1] });
        check('three bars deleted at once', ids().length === all.length - 3 && ids()[k - 1] === all[k + 2]);
        r = c.edit({ id: 'u2', type: 'undo', target: 'd2' });
        check('one undo brings them back', r.ok && e.xml() === before, firstDiff(before, e.xml()));
    }
    // an inserted bar
    c = start(); c.receive(ins);
    r = c.edit({ id: 'u3', type: 'undo', target: 'i1' });
    check('an inserted bar is undone', r.ok && e.xml() === before, firstDiff(before, e.xml()));
    c = start(); c.receive(ins);
    const into = e.notes().find((x) => x.measure === k + 1 && x.type === 'rest');
    c.receive({ id: 'w2', type: 'addNote', target: into.id, pitch: 72, duration: '1/4' });
    r = c.edit({ id: 'u4', type: 'undo', target: 'i1' });
    check('refused once somebody wrote in it', !r.ok && /builds on it/.test(r.error) && ids().length === all.length + 1, r.error);
}
// 4b. A paste that runs past the end adds bars. One undo takes back both, unless somebody has written there.
{
    let c = new Client(e, snap);
    const bars = () => e.bars().bars, before = e.xml(), count = bars().length, whole = (i, j = i) => { const a = JSON.parse(e.s.barRange(bars()[i][1], 0)), b = JSON.parse(e.s.barRange(bars()[j][1], 0)); return [a.a, b.b]; };
    const [a, b] = whole(0, Math.min(3, count - 1)), data = e.s.copyRange(a, b), at = whole(count - 1)[0];
    if (data[0] === '{') console.log(`note ${name}: bars 1 to 4 can't be copied: ${data}`);
    else {
        const p = { id: 'p1', ids: 2, type: 'paste', target: at, offset: '0/1', data, grow: true };
        let made = null;
        c.onNumbered = (_, r) => { made = r; };
        const sent = c.edit(p); c.receive(p);
        const grown = e.xml(), more = bars().length - count;
        check(`a paste over the end adds bars (${more})`, sent.waits && made?.ok && !!made.created && !!made.last && more > 0, JSON.stringify([sent, made]));
        c.newBase();
        const again = new Client(e, snap); again.receive(p);
        same('the same for everybody', e.xml(), grown);
        c = new Client(e, snap); c.receive(p);
        let r = c.edit({ id: 'u1', type: 'undo', target: 'p1', visible: true });
        check('one undo takes back both', r.ok && e.xml() === before, `${r.error} ${firstDiff(before, e.xml())}`);
        r = c.edit({ id: 'v1', type: 'redo', target: 'p1' });
        check('and redo brings both back', r.ok && e.xml() === grown, `${r.error} ${firstDiff(grown, e.xml())}`);
        c = new Client(e, snap); c.receive(p);
        const last = e.notes().filter((x) => x.measure === bars().length - 1 && x.staff > 0 && x.type === 'rest' && x.voice === 0)[0] ?? e.notes().filter((x) => x.measure === bars().length - 1)[0];
        const w = { id: 'w9', ids: 2, type: 'addNote', target: last.id, pitch: 72, duration: '1/16' }; c.receive(w);
        r = c.edit({ id: 'u2', type: 'undo', target: 'p1', visible: true });
        check('refused once somebody wrote in a new bar', e.notes().some((x) => x.id === e.s.commandId('w9')) && !r.ok && /builds on it/.test(r.error), JSON.stringify(r));
    }
}
// 5. Time signatures over a triplet as long as its bar, which the first one (from two bars before) cuts in half: whoever stayed and whoever opened the score in between end up with the same.
{
    let c = new Client(e, snap);
    const all = e.bars().bars, at = all.findIndex((_, i) => i > 1 && [0, 1, 2].every((k) => all[i - k][2] === '4/4' && all[i - k][3] === '4/4'));
    const whole = at < 0 ? null : JSON.parse(e.s.barRange(all[at][1], 0)), bar = (i) => e.bars().bars[i][0];
    const log = [], go = (cmd) => { const x = { id: `t${log.length}`, ids: 2, ...cmd }; log.push(x); c.receive(x); return e.s.commandId(x.id); };
    if (whole) { go({ type: 'deleteRange', target: whole.a, last: whole.b }); go({ type: 'addTuplet', target: JSON.parse(e.s.barRange(all[at][1], 0)).a, count: 3 }); }
    if (!whole) console.log(`note ${name}: no three bars in 4/4`);
    else {
        // somebody's triplet gets its number before our time signature, which would halve it
        {
            const mine = { id: 'w1', ids: 2, type: 'setTime', target: bar(at - 2), time: '5/4', whole: true }, trip = log[1], w = new Client(e, snap);
            let said = '';
            w.onNumbered = (_, r) => { said = r.error; };
            w.receive(log[0]);
            const sent = w.edit(mine);
            w.receive(trip);
            const x = e.xml();
            w.receive(mine);
            check('a time signature sent before a triplet arrived is refused, and says so', sent.ok && sent.waits && /a tuplet would cross/.test(said) && e.xml() === x && w.settled, `${JSON.stringify(sent)} ${said}`);
            c = new Client(e, snap); c.receive(...log);
        }
        const saves = [], after = () => saves.push([log.length, c.newBase()]);
        after();
        for (const time of ['5/4', '3/4', '3/4', '6/8', '4/4', '3/4', '2/4']) { go({ type: 'setTime', target: bar(at - 2), time }); after(); }
        const n = e.notes().find((x) => x.type === 'rest' && x.voice === 0);
        if (n) go({ type: 'addNote', target: n.id, pitch: 72, duration: '1/16' });
        go({ type: 'setTime', target: bar(0), time: '7/8' });
        const end = e.xml(), bad = [];
        for (const [k, bytes] of saves) { c = new Client(e, bytes, k); c.receive(...log.slice(k)); if (e.xml() !== end) bad.push(`opened after ${k}: ${firstDiff(end, e.xml())}`); }
        check(`time signatures: the same for those who opened the score at any of ${saves.length} moments`, !bad.length, bad.join('\n'));
    }
}
process.exit(failed ? 1 : 0);

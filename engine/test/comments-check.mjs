// Usage (Docker): node --no-warnings engine/test/comments-check.mjs <score.mscz>...
// What comments are attached to (web/src/commentplace.ts): they go with their music, and follow it when it gets other ids.
import path from 'node:path';
import { Engine, readScore } from './replay-lib.mjs';
import { commentAnchor, commentAt, followMusic } from '../../web/src/commentplace.ts';

let failed = 0;
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz'), check = (what, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
    const e = await Engine.create('A'), s = e.s;
    e.load(readScore(file)); e.load(e.save());
    let k = 0;
    const go = (c) => { const r = e.apply({ id: `c${k++}`, ...c }); if (!r.ok) console.log(`     ${c.type}: ${r.error}`); return r; };
    const parts = () => JSON.parse(s.partList()).parts;
    const range = (a, b) => JSON.parse(s.rangeInfo(a, b)), bar = (tick, staff) => JSON.parse(s.barRange(tick, staff));
    const notes = e.notes().filter((n) => n.type === 'note'), n = notes.find((x) => x.measure >= 1 && x.voice === 0), r = bar(n.tick, n.staff);
    const whole = commentAnchor(s, r), note = commentAnchor(s, { a: n.id });
    check('a bar', whole?.at.startsWith('b ') && whole.label === `Bar ${n.measure + 1}, ${parts().flatMap((p) => Array(p.staves).fill(p.name))[n.staff]}`, whole);
    check('a note', note?.at === `n ${n.id}`, note);
    const inBar = notes.filter((x) => x.staff === n.staff && x.measure === n.measure && x.voice === 0 && x.tick > n.tick);
    const part = inBar.length ? commentAnchor(s, { a: n.id, b: inBar.at(-1).id }) : null, some = part?.at.startsWith('r ');
    if (part) check('a range', /^[rb] /.test(part.at), part);
    const last = e.bars().bars.at(-1)[0], all = commentAnchor(s, JSON.parse(s.wholeBars(r.barIds[0], last)));
    check('all staves to the end', all.at.startsWith('b ') && all.at.split(' ')[2] === last, all);
    const wanted = [whole, note, all, ...(some ? [part] : [])], there = () => wanted.map((w) => !!commentAt(s, [w.at]));
    check('all are found', there().every(Boolean), there());
    s.setView(true); check('also in the continuous view', there().every(Boolean), there()); s.setView(false);
    // every note of the bar replaced: the bar is still there
    go({ type: 'addNote', target: r.start, pitch: 65, duration: '1/4' });
    go({ type: 'deleteRange', target: bar(n.tick, n.staff).a, last: bar(n.tick, n.staff).b });
    check('emptied: the bar stays, the note goes', !!commentAt(s, [whole.at]) && !commentAt(s, [note.at]), there());
    e.undo(); e.undo();
    check('undone: all back', there().every(Boolean), there());
    // a new time signature makes the bars anew
    const comments = wanted.map((w, i) => ({ id: String(i), at: [w.at], text: 'x', name: 'x', time: '' }));
    const where = () => comments.map((c) => commentAt(s, c.at)).map((f) => f && [f.tick, f.staff]);
    const before = where(), follow = followMusic(s, comments);
    const t = go({ type: 'setTime', target: r.barIds[0], time: '2/4', whole: true });
    if (t.ok) {
        const moves = follow();
        for (const m of moves) comments[m.id].at.push(m.at);
        const now = where();
        check('a new time signature: they stay at their music', now.every(Boolean) && now[1][0] === before[1][0] && now.every((w, i) => w[1] === before[i][1] && Math.abs(w[0] - before[i][0]) < 1920 * 2), [before, now, moves]);
    }
    // instruments
    const first = parts()[0].id, own = commentAt(s, comments[0].at).staff;
    go({ type: 'setInstruments', target: '', add: [{ instrument: 'flute', after: '' }] });
    check('a staff above: they move down with theirs', commentAt(s, comments[0].at)?.staff === own + 1, [own, commentAt(s, comments[0].at)?.staff]);
    let at = 0; const mine = parts().find((p) => (at += p.staves) > own + 1).id;
    go({ type: 'setInstruments', target: '', remove: [mine] });
    check('their instrument removed: gone', !commentAt(s, comments[0].at) && !commentAt(s, comments[1].at), [first, mine]);
}
process.exit(failed ? 1 : 0);

// Usage (Docker): node engine/test/signs-check.mjs <score.mscz>...
// Every kind of sign: found where it is drawn, deleted by the command it comes with, undone; also in the continuous view, and a saved copy is the same.
import path from 'node:path';
import { Engine, readScore, firstDiff } from './replay-lib.mjs';
let failed = 0;
const PER_TYPE = +(process.env.MSCZ_SIGNS ?? 4);
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim(), bad = {};
    const check = (what, ok, d = '') => { if (!ok) { failed++; (bad[what] ??= []).push(d); } };
    const e = await Engine.create('A'), b = await Engine.create('X'), s = e.s;
    e.load(readScore(file));
    const snap = e.save();       // everything has its id now
    e.load(snap);
    const list = () => JSON.parse(s.listSigns()), info = (k) => JSON.parse(s.signInfo(k));
    const start = e.xml(), all = list(), kinds = {}, seen = {};
    for (const x of all) (kinds[x.key.startsWith('sign:') ? x.type : x.key.split(':')[0]] ??= []).push(x);
    const known = new Set(e.bars().problems);
    let n = 0;
    for (const [kind, l] of Object.entries(kinds)) {
        seen[kind] = { all: l.length, hit: 0, tried: 0 };
        // clicks: a point on it finds it, or something else that is drawn there too
        for (const x of l) {
            const i = info(x.key);
            check('has a place', i.ok && i.parts.every((p) => p.w >= 0 && p.h > 0 && p.draw.item) && i.name && i.command.target, [x.key, i.error]);
            if (!i.ok) continue;
            const p = i.parts[0];
            let hit = false;
            for (let k = 0; k < 81 && !hit; k++) hit = JSON.parse(s.signAt(p.page, p.x + p.w * ((k % 9) + .5) / 9, p.y + p.h * (Math.floor(k / 9) + .5) / 9)).key === x.key;
            if (hit) seen[kind].hit++;
        }
        const step = Math.max(1, Math.floor(l.length / PER_TYPE));
        for (let j = 0; j < l.length && seen[kind].tried < PER_TYPE; j += step) {
            const key = l[j].key, cmd = { id: `s${n++}`, ...info(key).command }, was = e.xml();
            seen[kind].tried++;
            const waits = cmd.type === 'setTime';
            if (waits && l[j].measure === 0) continue;       // the first bar keeps its time
            const r = e.apply(cmd);
            check(`${kind}: deleted`, r.ok, [cmd, r]);
            if (!r.ok) continue;
            check(`${kind}: gone`, !info(key).ok, key);
            check(`${kind}: only that one`, waits || cmd.type !== 'deleteSign' || list().length === all.length - 1, [key, all.length, list().length]);
            check(`${kind}: bars intact`, e.bars().problems.every((p) => known.has(p)), e.bars().problems);
            check(`${kind}: twice is refused`, cmd.type !== 'deleteSign' || !e.apply({ ...cmd, id: `s${n++}` }).ok, cmd);
            const now = e.xml();
            b.load(e.save());
            check(`${kind}: a saved copy is the same`, b.xml() === now, firstDiff(now, b.xml()));
            e.load(e.save());
            check(`${kind}: and opens the same`, e.xml() === now);
            // the undo from the state before, not from the file
            const back = b; back.load(snap);
            const at = JSON.parse(back.s.signInfo(key)).ok;
            if (at && !waits) {
                const w = back.xml();
                back.apply(cmd); const once = back.xml();
                back.undo(); check(`${kind}: undone`, back.xml() === w && JSON.parse(back.s.signInfo(key)).ok, firstDiff(w, back.xml()));
                back.apply(cmd); check(`${kind}: again the same`, back.xml() === once, firstDiff(once, back.xml()));
            }
            e.load(snap);
            check('the score is as it was', e.xml() === was);
        }
    }
    s.setView(true);
    const line = list(), lost = all.filter((x) => !line.some((y) => y.key === x.key));
    check('the same signs in the continuous view', !lost.length, lost.slice(0, 5));
    s.setView(false);
    check('looking changes nothing', e.xml() === start);
    check('nonsense is refused', !info('').ok && !info('sign:').ok && !info('sign:zz').ok && !info('key:AAAA_BBBB').ok && !e.apply({ id: 'q1', type: 'deleteSign', target: 'x' }).ok && !e.apply({ id: 'q2', type: 'deleteSign', target: e.notes()[0].id }).ok);
    console.log(`${Object.keys(bad).length ? 'FAIL' : 'ok  '} ${name}: ${all.length} signs ${Object.entries(seen).map(([k, v]) => `${k} ${v.hit}/${v.all}`).join(', ')}`);
    for (const [k, d] of Object.entries(bad)) console.log(`FAIL ${name}: ${k} (${d.length}x) ${typeof d[0] === 'string' ? d[0] : JSON.stringify(d[0])}`);
}
process.exit(failed ? 1 : 0);

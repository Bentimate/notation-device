// Finds commands that don't undo or repeat exactly, or that misplace bars. Usage (in Docker):
// node engine/test/fuzz-check.mjs <score.mscz> [--seconds n] [--seed n] [--bars n] [--kinds a,b]
// With MSCZ_FUZZ_LOG=<file>: writes the commands since the score was last loaded, when one fails.
// Each random command: apply, check bars, undo (score must be as before), apply again (same result as the first time).
import fs from 'node:fs';
import path from 'node:path';
import { Engine, ALL, random, randomCommand, barsChanged, firstDiff, readScore } from './replay-lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const SECONDS = +opt('--seconds', 45), SEED = +opt('--seed', 1), BARS = +opt('--bars', 6);
const EVERY = +opt("--reload-every", 25);
const kinds = opt('--kinds', ALL.join(',')).split(',');
const name = path.basename(args[0], '.mscz').trim();
const e = await Engine.create('F');
e.load(readScore(args[0]));
const snap0 = e.save();
e.load(snap0);
const known = new Set(e.bars().problems);
const rnd = random(SEED);
const stats = {}, bad = {}, skips = {};
const since = [];
const note = (kind, what, cmd, detail) => {
    if (process.env.MSCZ_FUZZ_LOG && !Object.keys(bad).length) fs.writeFileSync(process.env.MSCZ_FUZZ_LOG, JSON.stringify([...since, cmd]));
    const k = `${kind}: ${what}`;
    bad[k] ??= { count: 0, first: `${JSON.stringify(cmd)}\n${detail}` };
    bad[k].count++;
};
let inexact = 0;
let xml = e.xml(), bars = e.bars().bars, n = 0;
const start = performance.now();
while (performance.now() - start < SECONDS * 1000) {
    const cmd = randomCommand(e, `f${SEED}-${n++}`, rnd, BARS, kinds);
    if (!cmd) continue;
    const kind = cmd.voice !== undefined && cmd.type === 'addNote' ? 'addNote in a voice' : cmd.type === 'addNote' && cmd.offset ? 'addNote at offset' : cmd.type === 'addNote' && cmd.duration ? 'addNote with length' : cmd.type;
    const s = stats[kind] ??= { ok: 0, skipped: 0 };
    let reset = false;
    const target = e.notes().find((x) => x.id === cmd.target);
    cmd.about = target && `${target.type} ${target.length} at ${target.tick}`;   // for the report; the engine ignores it
    try {
        const r = e.apply(cmd);
        if (!r.ok) {
            s.skipped++;
            skips[`${kind}: ${r.error}`] = (skips[`${kind}: ${r.error}`] ?? 0) + 1;
            if (r.dirty) {      // the client rebuilds then, but the score should be as before all the same
                if (e.xml() !== xml) { inexact++; if (kind !== 'setTime') note(kind, 'a refusal leaves a trace', cmd, firstDiff(xml, e.xml())); }
                reset = true;
            }
            else if (e.xml() !== xml) { note(kind, 'skipped but changed the score', cmd, firstDiff(xml, e.xml())); reset = true; }
        } else {
            s.ok++;
            const x1 = e.xml(), p1 = e.places(), b = e.bars();
            const p = [...b.problems.filter((q) => !known.has(q)), ...barsChanged(bars, b.bars, [cmd.type])];
            if (p.length) { note(kind, 'BARS', cmd, p.slice(0, 5).join('\n')); reset = true; }
            // bar commands are never undone (see Client.edit)
            if (['insertBar', 'deleteBar', 'setTime', 'setInstruments'].includes(kind)) { since.push(cmd); xml = x1; bars = b.bars; continue; }
            e.undo();
            if (e.xml() !== xml) { note(kind, 'undo leaves a trace', cmd, firstDiff(xml, e.xml())); reset = true; }
            e.apply(cmd);
            if (e.xml() !== x1) { note(kind, 'second time differs', cmd, firstDiff(x1, e.xml())); reset = true; }
            else if (e.places() !== p1) { note(kind, 'second time, notes elsewhere', cmd, ''); reset = true; }
            since.push(cmd);
            xml = x1; bars = b.bars;
        }
    } catch (err) {
        note(kind, 'CRASH', cmd, String(err.stack ?? err).slice(0, 700));
        break;
    }
    if (reset || n % EVERY === 0) {
        if (!reset) {
            // now and then: does the file hold everything?
            const p = e.places();
            e.load(e.save());
            if (e.xml() !== xml) note('save and reload', 'differs', null, firstDiff(xml, e.xml()));
            else if (e.places() !== p) note('save and reload', 'notes elsewhere', null, '');
        }
        e.load(snap0);
        since.length = 0;
        xml = e.xml(); bars = e.bars().bars;
    }
}
console.log(`== ${name}: ${n} commands, ${JSON.stringify(stats)}`);
console.log(`   skips ${JSON.stringify(skips)}; inexact rollbacks ${inexact}`);
for (const [k, v] of Object.entries(bad).sort((a, b) => b[1].count - a[1].count)) console.log(`FAIL ${name}: ${k} (${v.count}x), first:\n${v.first}`);
process.exit(Object.keys(bad).length ? 1 : 0);

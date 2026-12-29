// Is a score that was edited all along the same as the one opened from its file, also after a bar command and more edits?
// Usage (in Docker): node engine/test/reopen-check.mjs <score.mscz> [seed] [seconds] [insertBar|deleteBar|paste]
import { Engine, ALL, random, randomCommand, firstDiff, readScore } from './replay-lib.mjs';
const [f, seed = 1, secs = 45, first = 'insertBar'] = process.argv.slice(2), rnd = random(+seed), A = await Engine.create('A'), B = await Engine.create('B');
A.load(readScore(f)); const snap = A.save(); const NB = ['deleteBar', 'setTime', 'insertBar', 'setInstruments'], kinds = ALL.filter((k) => !NB.includes(k));
const t0 = performance.now(); let n = 0, tries = 0, done = 0, changed = 0; const seen = {};
while (performance.now() - t0 < secs * 1000) {
  A.load(snap); const log = [];
  for (let i = 0; i < 12; i++) { const c = randomCommand(A, `i${seed}-${n++}`, rnd, 6, kinds); if (!c) continue; const r = A.apply(c); if (r.dirty) break; if (r.ok) { log.push(c); if (rnd(5) === 0) { A.undo(); log.push('undo'); } } }
  let x = A.xml(); const file = A.save(); B.load(file);
  if (B.xml() !== x) { seen['already differs when reopened'] ??= { n: 0, d: firstDiff(x, B.xml()), log }; seen['already differs when reopened'].n++; continue; }
  tries++; const bars = A.bars().bars, at = rnd(7) ? bars[rnd(Math.min(bars.length, 8))][0] : '';
  const id = `b${seed}-${tries}`; let cmds = [{ id, type: 'insertBar', target: at }];
  if (first === 'deleteBar') { const i = rnd(Math.min(bars.length - 1, 8)), k = Math.min(i + rnd(3), bars.length - 2); cmds = [{ id, type: first, target: bars[i][0], ...(k > i ? { last: bars[k][0] } : {}) }]; }
  if (first === 'paste') {        // one to four bars of some staves, from a place in the last two bars
    const items = A.notes(), from = items.filter((x) => x.measure < 8), a = from[rnd(from.length)], near = from.filter((x) => x.measure >= a.measure && x.measure < a.measure + 4 && x.staff >= a.staff);
    const data = A.s.copyRange(a.id, near[rnd(near.length)].id), ends = items.filter((x) => x.measure >= bars.length - 2 && !x.tuplet), to = ends[rnd(ends.length)];
    if (data[0] === '{' || !to) { tries--; continue; }
    cmds = [{ id, type: first, target: to.id, offset: '0/1', data, grow: true }];
  }
  let grew = 0;
  for (let i = 0; i < 6; i++) {
    const c = i ? randomCommand(A, `a${seed}-${n++}`, rnd, 8, [...ALL.filter((k) => k !== 'setTime'), 'insertBar', 'deleteBar']) : cmds[0]; if (!c) continue; if (i) cmds.push(c);
    const a = A.apply(c), b = B.apply(c); if (a.dirty || b.dirty) { if (a.ok !== b.ok) { const k = `${c.type} accepted by one only, step ${i}`; (seen[k] ??= { n: 0, d: JSON.stringify([a, b]), log, cmds }).n++; } break; }
    if (!i) { if (a.ok) done++; grew = A.bars().bars.length - bars.length; if (grew) changed++; }
    const p = A.xml(), q = B.xml();
    if (p !== q) { const d = firstDiff(p, q), k = `step ${i} ${c.type}: ${d.split('\n').filter((l) => /<\w+/.test(l)).slice(0, 5).at(-1)?.trim().replace(/<eid>.*/, '<eid>')}`; (seen[k] ??= { n: 0, d, log, cmds }).n++; break; }
  }
}
console.log('==', f, seed, tries, 'tries', first, 'made', done, 'bars changed', changed); for (const [k, v] of Object.entries(seen)) console.log(v.n, k, '\n     ' + v.d.replaceAll('\n', '\n     ').slice(0, 900), '\n   after', JSON.stringify([v.log, v.cmds]).slice(0, 3000));
process.exit(Object.keys(seen).length ? 1 : 0);

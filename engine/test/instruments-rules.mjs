// Adding, removing, moving and replacing instruments: names, places, keys, who wins when two do it at once, and undo after others have written.
// Usage (in Docker): node engine/test/instruments-rules.mjs
import { Engine, Client, firstDiff } from './replay-lib.mjs';
const [A, B] = await Promise.all([Engine.create('A'), Engine.create('B')]);
let failed = 0, n = 0;
const check = (what, ok, detail = '') => { n++; if (!ok) { failed++; console.log(`FAIL ${what} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); } };
const make = (o) => { const r = JSON.parse(A.s.newScore(JSON.stringify({ time: '3/4', bars: 6, ...o }), '/n.mscz')); if (!r.ok) throw new Error(r.error); A.load(A.m.FS.readFile('/n.mscz').slice()); return A.save(); };
const parts = (e) => JSON.parse(e.s.partList()).parts, names = (e) => parts(e).map((p) => p.name).join(', '), set = (id, c) => ({ id, ids: 3, type: 'setInstruments', target: '', ...c });
const first = (e, part) => { let s = 0; for (const p of parts(e)) { if (p.id === part) return e.notes().find((x) => x.staff === s); s += p.staves; } };
const key = (e, part) => JSON.parse(e.s.symbolInfo(first(e, part).id, '')).key;

const snap = make({ instruments: ['flute', 'piano', 'violin'], key: -3, order: 'orchestra' });
const start = () => { A.load(snap); return parts(A).map((p) => p.id); };
let [fl, pno, vn] = start();
check('add: numbered, after, on top', A.apply(set('a1', { add: [{ instrument: 'violin', after: vn }, { instrument: 'soprano', after: '' }, { instrument: 'horn', after: '+1' }, { instrument: 'drumset', after: '999' }] })).ok);
check('names', names(A) === 'Soprano, Horn in F, Flute, Piano, Violin, Violin 2, Drum Kit', names(A));
const [sop, horn] = parts(A).map((p) => p.id);
check('keys', key(A, sop) === -3 && key(A, horn) === -3, [key(A, sop), key(A, horn)]);
const xml = A.xml();
check('the horn is written a fifth higher', /<concertKey>-3<\/concertKey>\s*<actualKey>-2/.test(xml), xml.match(/<(concertKey|actualKey)>.*/g)?.join());
check('each bar of a new part has a rest', A.notes().filter((x) => x.staff === 0).length === 6);
check('time signature on a new part', (xml.match(/<TimeSig/g) ?? []).length === A.notes().filter((x) => x.measure === 0).length, (xml.match(/<TimeSig/g) ?? []).length);

for (const [what, c, why] of [['all gone', { remove: [fl, pno, vn] }, 'no instruments left'], ['unknown', { add: [{ instrument: 'nose', after: '' }] }, 'no such instrument'], ['nothing', {}, 'no change'], ['the same order', { order: [fl, pno, vn] }, 'no change'],
    ['the same instrument', { replace: [{ part: fl, instrument: 'flute' }] }, 'no change'], ['drums for a flute', { replace: [{ part: fl, instrument: 'drumset' }] }, 'drums and other instruments can\'t replace each other'],
    ['tablature', { replace: [{ part: fl, instrument: 'guitar-steel-tablature' }] }, 'not possible with tablature'], ['no such part', { replace: [{ part: '77', instrument: 'oboe' }] }, 'target not found'], ['removed already', { remove: ['77'] }, 'no change']]) {
    start(); const h = A.hash(), r = A.apply(set('r1', c)); check(`refused: ${what}`, !r.ok && r.error === why && !r.dirty && A.hash() === h, r);
}
start(); check('all replaced by new ones', A.apply(set('s1', { remove: [fl, pno, vn], add: [{ instrument: 'tenor', after: '' }] })).ok && names(A) === 'Tenor' && A.notes().length === 6 && A.xml().includes('<sigN>3</sigN>') && key(A, parts(A)[0].id) === -3, names(A));

// flute to clarinet and back: the sound stays, the written key follows
start(); const w = A.apply({ id: 'n1', type: 'addNote', target: first(A, fl).id, pitch: 67, duration: '1/4' }).created, h0 = A.xml();
check('replace', A.apply(set('p1', { replace: [{ part: fl, instrument: 'bb-clarinet' }] })).ok && names(A) === 'Clarinet in B♭, Piano, Violin', names(A));
check('sound', A.notes().find((x) => x.id === w)?.pitch === 67 && /<actualKey>-1/.test(A.xml()), A.xml().match(/<(concertKey|actualKey)>.*/g)?.join());
check('written pitch', /<tpc2>/.test(A.xml()));
A.apply(set('p2', { replace: [{ part: fl, instrument: 'flute' }] }));
check('and back', !/<tpc2>|<actualKey>/.test(A.xml()) && names(A) === 'Flute, Piano, Violin', firstDiff(h0, A.xml()));

// ---- several people ----
const both = () => { const c = [new Client(A, snap), new Client(B, snap)], log = []; [fl, pno, vn] = parts(A).map((p) => p.id);
    return { c, log, go: (cmd) => { const x = { ids: 3, ...cmd }; log.push(x); const r = {}; for (const k of c) { k.onNumbered = (_, v) => { r.v = v; }; k.receive(x); } check(`${x.id}: both the same`, A.hash() === B.hash(), firstDiff(A.xml(), B.xml())); } }; };
let t = both();
t.go(set('q1', { order: [pno, fl, vn] })); t.go(set('q2', { add: [{ instrument: 'oboe', after: fl }], remove: [vn] }));      // the second one's window still showed the old order
check('two at once: neither is lost', names(A) === 'Piano, Flute, Oboe', names(A));

t = both(); const target = first(A, fl).id;
t.go(set('m1', { remove: [fl] })); const h1 = A.hash(); t.go({ id: 'm2', type: 'addNote', target, pitch: 70, duration: '1/4' });
check('a note for a part that is gone is refused', A.hash() === h1 && names(A) === 'Piano, Violin');

t = both(); const keep = t.c[0].edit({ id: 'k1', ids: 3, type: 'addNote', target: first(A, fl).id, pitch: 72, duration: '1/2' }).created; t.go({ id: 'k1', type: 'addNote', target: first(B, fl).id, pitch: 72, duration: '1/2' });
t.go(set('k2', { remove: [fl] }));
const v = first(A, vn).id; t.go({ id: 'k3', type: 'addNote', target: v, pitch: 76, duration: '1/4' });
const mine = A.s.commandId('k3', 0);
t.go({ id: 'k4', type: 'addNote', target: mine, offset: '1/4', pitch: 77, duration: '1/4' }); t.go({ id: 'k5', type: 'setNote', target: A.s.commandId('k4', 0), pitch: 79 });
t.go({ id: 'k6', type: 'undo', target: 'k2', visible: true });
check('removal undone: the notes are back, and what others wrote since is still there', names(A) === 'Flute, Piano, Violin' && A.notes().some((x) => x.id === keep && x.pitch === 72) && A.notes().some((x) => x.pitch === 79 && x.staff === 3), names(A));
t.go({ id: 'k7', type: 'redo', target: 'k2', visible: true }); check('redone', names(A) === 'Piano, Violin' && A.notes().some((x) => x.pitch === 79));

t = both(); t.go(set('o1', { add: [{ instrument: 'oboe', after: fl }] })); const ob = parts(A)[1].id; t.go({ id: 'o2', type: 'addNote', target: first(A, ob).id, pitch: 72, duration: '1/4' }); const h2 = A.hash();
t.go({ id: 'o3', type: 'undo', target: 'o1', visible: true }); check('undoing an added part somebody has written in is refused', A.hash() === h2);
t.go({ id: 'o4', type: 'undo', target: 'o2', visible: true }); t.go({ id: 'o5', type: 'undo', target: 'o1', visible: true }); check('and not without the note', names(A) === 'Flute, Piano, Violin', names(A));
console.log(`${failed ? 'FAILED' : 'ok'}: ${n} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);

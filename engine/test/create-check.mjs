// New scores: built, saved, opened and edited like any other? Every voice, the common pianos, the drum kit, and a random sample of the rest.
// Usage (Docker): node engine/test/create-check.mjs [seed] [sample]
import { Engine, firstDiff, random } from './replay-lib.mjs';

const [seed = 1, sample = 30] = process.argv.slice(2).map(Number), rnd = random(seed);
const [A, B] = await Promise.all([Engine.create('made'), Engine.create('opened')]);
let failed = 0, n = 0;
const check = (what, ok, detail = '') => { n++; if (!ok) { failed++; console.log(`FAIL ${what} ${detail}`); } };
const make = (o) => {
    const r = JSON.parse(A.s.newScore(JSON.stringify({ time: '4/4', bars: 4, ...o }), '/new.mscz'));
    return r.ok ? A.m.FS.readFile('/new.mscz').slice() : r.error;
};
const { groups, orders } = JSON.parse(A.s.instruments()), all = groups.flatMap((g) => g.items);
check('644 or so instruments, each once', all.length > 600 && new Set(all.map((i) => i.id)).size === all.length, `${all.length}, ${new Set(all.map((i) => i.id)).size}`);
check('orders say where each goes', orders.length === 11 && orders.every((o) => o.name && o.places.length === all.length));

/** The score as built is what one gets by opening it, and by opening it again; a first note can be written, undone, and both copies agree. */
function good(what, o) {
    const bytes = make(o);
    if (typeof bytes === 'string') return void check(what, false, bytes);
    const info = A.load(bytes), xml = A.xml();
    B.load(A.save());
    check(`${what}: saved and opened`, B.xml() === xml, firstDiff(xml, B.xml()));
    check(`${what}: bars`, info.measures === (o.bars ?? 4) && !A.bars().problems.length, JSON.stringify([info.measures, A.bars().problems]));
    const rest = A.notes()[0], drum = JSON.parse(A.s.noteInfo(rest.id)).staffKind === 'drums';
    const cmd = { id: `w${n}`, type: 'addNote', target: rest.id, pitch: drum ? JSON.parse(A.s.drumInfo(rest.id)).drums[0].pitch : 60, duration: '1/4', ...(drum ? { drum: true } : {}) };
    const a = A.apply(cmd), b = B.apply(cmd);
    if (a.ok) {
        check(`${what}: a note`, A.xml() === B.xml(), firstDiff(A.xml(), B.xml()));
        A.undo();
        check(`${what}: undone`, A.xml() === xml, firstDiff(xml, A.xml()));
    } else check(`${what}: a note`, a.error === b.error && JSON.parse(A.s.noteInfo(rest.id)).staffKind === 'tab', a.error);
    return info;
}

const voices = groups.find((g) => g.name === 'Vocals').items.map((i) => i.id), common = ['piano', 'grand-piano', 'upright-piano', 'electric-piano', 'drumset'];
const rest = all.map((i) => i.id).filter((i) => !voices.includes(i) && !common.includes(i));
const picked = Array.from({ length: sample }, () => rest.splice(rnd(rest.length), 1)[0]);
for (const i of [...voices, ...common, ...picked]) good(i, { instruments: [i] });

// whole ensembles
const names = (r) => r?.parts.map((p) => p.name).join(', ');
const quartet = good('quartet', { title: 'A & "B" <c>', composer: 'Ä', instruments: ['violin', 'violin', 'viola', 'violoncello'], order: 'orchestra', key: -3, time: '3/4', bars: 32, bpm: 90, beat: '1/4' });
check('numbered names', names(quartet) === 'Violin 1, Violin 2, Viola, Violoncello', names(quartet));
A.load(make({ title: 'A & "B" <c>', composer: 'Ä', instruments: ['violin', 'violin', 'viola', 'violoncello'], order: 'orchestra', key: -3, time: '3/4', bars: 32, bpm: 90 }));
const xml = A.xml(), symbols = JSON.parse(A.s.symbolInfo(A.notes()[0].id, ''));
check('title and composer', xml.includes('A &amp; &quot;B&quot; &lt;c&gt;') && xml.includes('Ä'));
check('key, time and tempo', symbols.key === -3 && symbols.time === '3/4' && symbols.tempo?.bpm === 90, JSON.stringify(symbols));
check('a bracket over all four, one over the violins', /<bracket type="0" span="4"/.test(xml) && /<bracket type="2" span="2"/.test(xml), xml.match(/<bracket.*/g)?.join());
const seconds = JSON.parse(A.s.timeline()).totalMs / 1000;
check('plays 96 beats at 90', Math.abs(seconds - 64) < .01, seconds);
check('two clarinets', names(good('clarinets', { instruments: ['bb-clarinet', 'bb-clarinet', 'horn'], order: 'concert-band', key: 2, time: 'C' })) === 'Clarinet in B♭ 1, Clarinet in B♭ 2, Horn in F');
for (const o of orders) good(o.name, { instruments: ['soprano', 'alto', 'piano', 'drumset', 'violin', ...Array.from({ length: 5 }, () => all[rnd(all.length)].id)], order: o.id, key: rnd(15) - 7, time: ['2/4', '6/8', '5/4', 'cut', 'C', '7/8'][rnd(6)], bars: 1 + rnd(9) });
for (const [what, o] of [['no instrument', { instruments: [] }], ['an unknown one', { instruments: ['piano', 'nose'] }], ['no bars', { instruments: ['piano'], bars: 0 }], ['too many bars', { instruments: ['piano'], bars: 1000 }],
    ['time 4/5', { instruments: ['piano'], time: '4/5' }], ['key 8', { instruments: ['piano'], key: 8 }], ['bpm 1', { instruments: ['piano'], bpm: 1 }]]) {
    const before = A.xml();
    check(`refused: ${what}`, typeof make(o) === 'string' && A.xml() === before);
}
console.log(`${failed ? 'FAILED' : 'ok'}: ${n} checks, ${failed} failed; sample (seed ${seed}): ${picked.join(' ')}`);
process.exit(failed ? 1 : 0);

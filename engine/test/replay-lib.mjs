// Shared by the replay tests: engine instances, the sync client and a simulated server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { default: createScoreModule } = await import(path.join(root, process.env.MSCZ_ENGINE_DIR ?? 'build/engine', 'score.js'));

export class Engine {
    static async create(name) {
        const e = new Engine();
        e.name = name;
        e.m = await createScoreModule({
            print: () => {}, printErr: (s) => { if (process.env.MSCZ_LOG) console.error(`[${name}] ${s}`); },
            preRun: [(m) => {
                m.FS.mkdir('/res');
                m.FS.mount(m.FS.filesystems.NODEFS, { root: path.join(root, 'build/res') }, '/res');
            }],
        });
        e.s = e.m.Session.create('/res');
        if (!e.s) throw new Error('Session.create failed');
        if (process.env.MSCZ_LINE && name === 'B') e.s.setView(true);      // the second engine shows the continuous view: nothing may depend on it
        return e;
    }
    load(bytes) {
        this.m.FS.writeFile('/in.mscz', bytes);
        const r = JSON.parse(this.s.loadScore('/in.mscz'));
        if (!r.ok) throw new Error(`${this.name} load: ${r.error}`);
        return r;
    }
    save() {
        const r = JSON.parse(this.s.save('/out.mscz'));
        if (!r.ok) throw new Error(`${this.name} save: ${r.error}`);
        return this.m.FS.readFile('/out.mscz').slice();
    }
    hash() { return this.s.contentHash(); }
    music() { return this.s.musicHash(); }
    xml() { return this.s.contentXml(); }
    notes() { return JSON.parse(this.s.listNotes()).items; }
    bars() { return JSON.parse(this.s.checkBars()); }
    // Where every note and rest is (bar, tick, staff, voice): derived positions, which the file doesn't hold.
    places() { return JSON.stringify(this.notes()); }
    // Where every bar is drawn: page and box.
    drawnBars() {
        const line = JSON.parse(this.s.viewSize()).line;
        if (line) this.s.setView(false);
        const d = this.s.debugMeasures();
        if (line) this.s.setView(true);
        return d;
    }
    relayout() { this.s.relayout(); }
    apply(cmd) {
        // as every edit from the app now; MSCZ_OLD_IDS=1: as in logs from before commands-8
        const r = JSON.parse(this.s.applyCommand(JSON.stringify(process.env.MSCZ_OLD_IDS ? cmd : { ids: 4, ...cmd })));
        if (!r.ok && !r.skipped) throw new Error(`${this.name} apply ${JSON.stringify(cmd)}: ${r.error}`);
        return r;
    }
    undo() {
        const r = JSON.parse(this.s.undoLast());
        if (!r.ok) throw new Error(`${this.name} undo: ${r.error}`);
    }
}

// Numbers edits and keeps the log. Delivery is up to the test: client.receive(log[i]).
export class Server {
    log = [];
    seen = new Set();
    submit(cmd) {
        if (this.seen.has(cmd.id)) return;
        this.seen.add(cmd.id);
        this.log.push(cmd);
    }
}

// The app's own sync client (Node strips the types).
export { Client } from '../../web/src/sync.ts';

export function firstDiff(a, b) {
    const x = a.split('\n'), y = b.split('\n');
    const i = x.findIndex((l, k) => l !== y[k]);
    if (i < 0) return x.length === y.length ? 'none' : `length ${x.length} / ${y.length}`;
    const cut = (l) => l.slice(Math.max(0, i - 4), i + 5).join('\n');
    return `line ${i + 1}\n--- first\n${cut(x)}\n--- second\n${cut(y)}`;
}

export const readScore = (p) => fs.readFileSync(p);

export function random(seed) {
    let s = seed;
    // mulberry32
    return (n) => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * n);
    };
}

const LENGTHS = ['1/16', '1/8', '3/16', '1/4', '3/8', '1/2', '5/8', '3/4', '1/1', '5/4', '3/2', '2/1'];
const WEIGHTS = { addNote: 4, addLong: 5, addNext: 4, addRest: 3, setNote: 3, deleteNote: 4, deleteRest: 2, setAccidental: 4, setVoice: 4, addInVoice: 4, setDuration: 5, addTuplet: 2, addTie: 2, removeTie: 1, tieRange: 1, untieRange: 1, addTied: 3, setLyric: 6, setMark: 5, setSlur: 3, setLine: 3, setHead: 2, addCount: 3, movePitch: 2, addDrum: 4, setDrum: 1, setDynamic: 4, setKey: 2, setTime: 1, setTempo: 2, setText: 3, setBarLine: 2, setJump: 2, setEnding: 1, addGrace: 3, deleteSign: 4, insertBar: 1, deleteBar: 1, deleteRange: 2, paste: 4, setInstruments: 1 };
export const ALL = Object.keys(WEIGHTS);

// A random command on what the engine holds now, kept to a few bars so that two sides really collide.
// Null if there is nothing to apply the chosen kind to.
const SEVERAL = new Set(['setDuration', 'setAccidental', 'setMark', 'setHead', 'setVoice', 'setDynamic', 'deleteNote', 'movePitch']);
/** Some of them for several notes picked one by one. */
export function randomCommand(e, id, rnd, window, kinds = ALL) {
    const c = oneCommand(e, id, rnd, window, kinds);
    if (!c || !SEVERAL.has(c.type)) return c;
    if (c.type === 'setDuration' && rnd(6) === 0) { delete c.duration; c.dots = rnd(3); }
    if (rnd(4)) return c;
    delete c.last;
    const items = e.notes().filter((x) => x.measure < window), at = items.findIndex((x) => x.id === c.target);
    if (items.length) c.also = Array.from({ length: 1 + rnd(5) }, () => items[rnd(3) ? Math.min(items.length - 1, Math.max(0, at - 6 + rnd(13))) : rnd(items.length)].id);
    return c;
}
function oneCommand(e, id, rnd, window, kinds) {
    const bag = kinds.flatMap((k) => Array(WEIGHTS[k]).fill(k));
    const kind = bag[rnd(bag.length)];
    const barIds = e.bars().bars.map((b) => b[0]);
    if (kind === 'insertBar') {
        const i = rnd(window + 1);
        return { id, type: kind, target: rnd(12) === 0 ? '' : barIds[Math.min(i, barIds.length - 1)], ...(rnd(3) ? {} : { count: 2 + rnd(3) }) };
    }
    if (kind === 'deleteBar') {
        const i = rnd(Math.min(window, barIds.length)), k = i + rnd(3);
        return { id, type: kind, target: barIds[i], ...(k > i && k < barIds.length ? { last: barIds[k] } : {}) };
    }
    if (kind === 'setInstruments') return randomInstruments(e, id, rnd);
    const items = e.notes().filter((x) => x.measure < window);
    const isNote = (x) => x.type === 'note';
    if (kind === 'deleteSign') {        // as a click and Delete do it, with the command that the sign comes with
        const l = JSON.parse(e.s.listSigns()).filter((x) => x.measure < window && x.key.startsWith('sign:')), x = l[rnd(l.length)];
        return x ? { id, type: kind, target: x.key.slice(5) } : null;
    }
    if (kind === 'tieRange' || kind === 'untieRange') {
        const a = items[rnd(items.length)], near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        return { id, type: kind === 'tieRange' ? 'addTie' : 'removeTie', target: a.id, last: near[rnd(near.length)].id };
    }
    if (kind === 'setTime') return { id, type: kind, ...(rnd(4) ? { whole: true } : {}), target: barIds[rnd(Math.min(window, barIds.length))], ...(rnd(4) ? { time: ['3/4', '4/4', '2/4', '6/8', '7/8', 'C', 'cut'][rnd(7)] } : {}) };
    if (['setKey', 'setBarLine', 'setJump', 'setEnding', 'setTempo', 'setText', 'addGrace'].includes(kind)) {
        const l = kind === 'addGrace' ? items.filter(isNote) : items, a = l[rnd(l.length)];
        if (!a) return null;
        const near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        const cmd = { id, type: kind, target: ['setKey', 'setJump'].includes(kind) && rnd(2) ? barIds[a.measure] ?? a.id : a.id };
        if (['setBarLine', 'setEnding'].includes(kind) && rnd(2)) cmd.last = near[rnd(near.length)].id;
        if (kind === 'setKey' && rnd(4)) cmd.key = rnd(15) - 7;
        if (kind === 'setBarLine') { cmd.line = ['normal', 'double', 'final', 'dashed', 'dotted', 'startRepeat', 'endRepeat', 'repeat'][rnd(8)]; cmd.on = rnd(3) > 0; }
        if (kind === 'setJump') { cmd.sign = ['segno', 'coda', 'fine', 'toCoda', 'DC', 'DCalFine', 'DSalCoda'][rnd(7)]; cmd.on = rnd(3) > 0; }
        if (kind === 'setEnding' && rnd(4)) { cmd.ending = 1 + rnd(3); if (rnd(2)) cmd.open = true; }
        if (kind === 'setTempo') { const k = rnd(4); if (k & 1) cmd.text = ['Allegro', 'Swing & <roll>', 'Lento'][rnd(3)]; if (k & 2) { cmd.bpm = 40 + rnd(160); cmd.beat = ['1/4', '1/2', '3/8', '1/8'][rnd(4)]; } }
        if (kind === 'setText') { cmd.style = ['staff', 'expression', 'system', 'rehearsal'][rnd(4)]; if (rnd(5) || cmd.style !== 'rehearsal') cmd.text = ['', 'solo', 'a & b', '<né>', 'B'][rnd(5)]; }
        if (kind === 'setText' && rnd(3) === 0 && cmd.text !== undefined) {       // one that is there, by its id
            const t = JSON.parse(e.s.listTexts()).filter((x) => x.measure < window);
            if (t.length) { cmd.target = t[rnd(t.length)].id; delete cmd.style; }
        } else if (kind === 'setText' && rnd(4) === 0) { cmd.target = ''; cmd.style = ['title', 'subtitle', 'composer', 'lyricist'][rnd(4)]; cmd.text ??= 'T'; }
        else if (kind === 'setText' && rnd(2)) cmd.another = true;
        if (kind === 'addGrace') cmd.grace = ['acciaccatura', 'appoggiatura', 'grace4', 'grace16', 'grace32', 'after8', 'after16', 'after32'][rnd(8)];
        return cmd;
    }
    if (kind === 'setMark' || kind === 'setDynamic') {
        const n = items.filter((x) => x.type !== 'rest' || kind === 'setDynamic' || rnd(12) === 0), a = n[rnd(n.length)];
        if (!a) return null;
        const near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        return { id, type: kind, target: a.id, ...(rnd(3) ? {} : { last: near[rnd(near.length)].id }),
            ...(kind === 'setMark' ? { mark: ['staccato', 'tenuto', 'marcato', 'accent'][rnd(4)], on: rnd(3) > 0 } : { text: ['', 'p', 'mf', 'ff', 'sfz', 'fp'][rnd(6)] }) };
    }
    if (kind === 'setSlur' || kind === 'setLine') {
        const a = items[rnd(items.length)], near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        return { id, type: kind, target: a.id, ...(rnd(2) ? {} : { last: near[rnd(near.length)].id }), on: rnd(3) > 0,
            ...(kind === 'setLine' ? { line: ['cresc', 'dim', 'crescText', 'dimText'][rnd(4)] } : {}) };
    }
    if (kind === 'addCount') {
        const a = items[rnd(items.length)];
        return { id, type: 'addTuplet', target: a.id, count: 2 + rnd(8), ...(rnd(2) ? { duration: LENGTHS[rnd(LENGTHS.length)], offset: ['0/1', '1/8', '1/4', '1/12'][rnd(4)], ...(rnd(3) ? {} : { voice: rnd(2) }) } : {}) };
    }
    if (kind === 'movePitch') {
        const a = items[rnd(items.length)], near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        return { id, type: kind, target: a.id, last: near[rnd(near.length)].id, by: [1, -1, 2, -3, 12, -12][rnd(6)] };
    }
    if (kind === 'setHead') {
        const n = items.filter(isNote), a = n[rnd(n.length)];
        if (!a) return null;
        const near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        return { id, type: kind, target: a.id, ...(rnd(3) ? {} : { last: near[rnd(near.length)].id }), head: ['normal', 'cross', 'diamond', 'slash'][rnd(4)] };
    }
    if (kind === 'addDrum' || kind === 'setDrum') {
        const l = items.filter((x) => (kind === 'addDrum' || isNote(x)) && JSON.parse(e.s.drumInfo(x.id)).ok), a = l[rnd(l.length)];
        if (!a) return null;
        const { drums } = JSON.parse(e.s.drumInfo(a.id)), pitch = drums[rnd(drums.length)].pitch;
        if (kind === 'setDrum') return { id, type: 'setNote', drum: true, target: a.id, pitch };
        return { id, type: 'addNote', drum: true, target: a.id, pitch, offset: ['0/1', '0/1', '1/8', '1/4', '-1/8'][rnd(5)], ...(rnd(4) ? { duration: LENGTHS[rnd(LENGTHS.length)] } : {}) };
    }
    if (kind === 'setLyric') {
        const n = items.filter((x) => rnd(12) === 0 || x.type !== 'rest'), join = [undefined, 'space', 'hyphen', 'hyphen', 'hold', 'hold', 'none', 'none'][rnd(8)];
        return n.length ? { id, type: kind, target: n[rnd(n.length)].id, verse: rnd(3) ? 0 : rnd(3), ...(join ? { join } : {}),
            ...(rnd(5) ? { text: ['', 'la', 'ooh', 'a & b', '<né>'][rnd(5)] } : {}) } : null;
    }
    if (kind === 'addTied') {
        const n = items.filter(isNote);
        return n.length ? { id, type: kind, target: n[rnd(n.length)].id, duration: LENGTHS[rnd(LENGTHS.length)], ...(rnd(2) ? { chord: true } : {}) } : null;
    }
    if (kind === 'deleteRange' || kind === 'paste') {
        const pick = () => items[rnd(items.length)], a = pick(), near = items.filter((x) => Math.abs(x.staff - a.staff) < 3 && Math.abs(x.measure - a.measure) < 3);
        const b = near[rnd(near.length)];
        if (kind === 'deleteRange') return { id, type: kind, target: a.id, last: b.id };
        const data = e.s.copyRange(a.id, b.id);
        return data[0] === '{' ? null : { id, type: kind, target: pick().id, data, ...(rnd(4) ? {} : { grow: true }) };
    }
    const from = items.filter(kind === 'removeTie' ? (x) => x.tied : kind === 'deleteRest' ? (x) => x.type === 'rest' && x.voice > 0
        : kind === 'setDuration' ? () => true : ['setNote', 'deleteNote', 'addTie', 'setAccidental', 'setVoice'].includes(kind) ? isNote : (x) => !isNote(x));
    if (!from.length) return null;
    const cmd = { id, type: ['addLong', 'addNext', 'addInVoice'].includes(kind) ? 'addNote' : kind === 'deleteRest' ? 'deleteNote' : kind, target: from[rnd(from.length)].id };
    if (kind === 'setAccidental') cmd.accidental = ['none', 'natural', 'sharp', 'flat', 'sharp2', 'flat2'][rnd(6)];
    if (kind === 'setVoice') cmd.voice = rnd(3) ? rnd(2) : rnd(4);
    if (kind === 'addInVoice') cmd.voice = rnd(3) ? 1 : rnd(4);
    if (['addNext', 'addRest', 'addInVoice'].includes(kind)) {      // as typing does: a distance from a note, chord or rest
        const t = items[rnd(items.length)], near = items.filter((x) => x.staff === t.staff && x.voice === t.voice && x.measure <= t.measure + 1);
        cmd.target = t.id;
        cmd.offset = rnd(8) ? `${near[rnd(near.length)].tick - t.tick}/1920` : '1/8';
        if (kind !== 'addNext' || rnd(4)) cmd.duration = LENGTHS[rnd(LENGTHS.length)];
        if (kind !== 'addRest') {
            cmd.pitch = 48 + rnd(36);
            // the sharp side of the circle of fifths, or the flat one: C = 14, G = 15, …
            if (rnd(2)) cmd.tpc = 14 + ((cmd.pitch % 12) * 7) % 12 - 12 * (rnd(2) && ((cmd.pitch % 12) * 7) % 12 > 6 ? 1 : 0);
            // typed with a sign that may be there already
            if (cmd.tpc && rnd(2)) cmd.accidental = ['flat2', 'flat', 'natural', 'sharp', 'sharp2'][Math.floor((cmd.tpc + 1) / 7)];
        }
        return cmd;
    }
    if (['addNote', 'addLong', 'setNote'].includes(kind)) cmd.pitch = 48 + rnd(36);
    if (kind === 'addLong' && !rnd(3)) cmd.marks = ['staccato', 'accent', 'staccato,accent', 'tenuto,marcato'][rnd(4)];
    if (['addLong', 'setDuration'].includes(kind)) cmd.duration = LENGTHS[rnd(LENGTHS.length)];
    if (kind === 'addTuplet') cmd.ratio = ['3/2', '5/4', '2/3', '7/4'][rnd(4)];
    return cmd;
}

let templates = null;
const LIKED = ['flute', 'bb-clarinet', 'horn', 'violin', 'soprano', 'tenor', 'piano', 'drumset', 'contrabass', 'bass-guitar', 'eb-alto-saxophone', 'snare-drum', 'violoncello'];
export function allInstruments(e) { return templates ??= JSON.parse(e.s.instruments()).groups.flatMap((g) => g.items.map((i) => i.id)); }
// Some of: a part or two added, removed, moved, or given another instrument.
export function randomInstruments(e, id, rnd) {
    const liked = LIKED.filter((i) => allInstruments(e).includes(i)), { parts } = JSON.parse(e.s.partList()), any = () => (rnd(3) ? liked[rnd(liked.length)] : templates[rnd(templates.length)]);
    const cmd = { id, type: 'setInstruments', target: '' }, some = () => parts[rnd(parts.length)].id, what = 1 + rnd(15);
    if (what & 1 && parts.length < 14) cmd.add = Array.from({ length: 1 + rnd(2) }, (_, i) => ({ instrument: any(), after: i && rnd(2) ? '+0' : rnd(5) ? some() : '' }));
    if (what & 2 && (parts.length > 2 || cmd.add)) cmd.remove = [...new Set(Array.from({ length: 1 + rnd(2) }, some))];
    if (what & 4) {
        const p = parts[rnd(parts.length)], drums = allInstruments(e).filter((i) => ['drumset', 'snare-drum', 'bass-drum', 'timpani'].includes(i));
        if (!cmd.remove?.includes(p.id)) cmd.replace = [{ part: p.id, instrument: p.drums ? drums[rnd(drums.length)] : any() }];
    }
    if (what & 8) { cmd.order = parts.map((p) => p.id); const [x] = cmd.order.splice(rnd(cmd.order.length), 1); cmd.order.splice(rnd(cmd.order.length + 1), 0, x); }
    return cmd;
}

// Bars keep their identity: compared by id, an edit may add or remove bars but never change the length, time
// signature or order of the others. Bar lines may change only at the end of the score (the final bar line moves).
// `types`: of the commands in between; some are there to change just that.
export function barsChanged(before, after, types = []) {
    const time = types.includes('setTime'), lines = time || ['setBarLine', 'setKey', 'setJump'].some((t) => types.includes(t));
    const was = new Map(before.map((b, i) => [b[0], [i, b]]));
    const out = [];
    let last = -1;
    after.forEach((b, i) => {
        const w = was.get(b[0]);
        if (!w) {
            if (b[2] !== b[3]) out.push(`new bar ${i + 1} is ${b[2]} long in ${b[3]}`);
            return;
        }
        const [wi, wb] = w;
        if (wi < last) out.push(`bar ${i + 1} changed order`);
        last = wi;
        if (!time && (wb[2] !== b[2] || wb[3] !== b[3])) out.push(`bar ${i + 1} was ${wb[2]} in ${wb[3]}, is ${b[2]} in ${b[3]}`);
        const atEnd = wi === before.length - 1 || i === after.length - 1;
        if (wb[4] !== b[4] && !atEnd && !lines) out.push(`bar line of bar ${i + 1} was ${wb[4]}, is ${b[4]}`);
    });
    return out;
}

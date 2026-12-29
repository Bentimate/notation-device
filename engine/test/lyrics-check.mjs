// Typing lyrics: does the file hold what was typed? Usage (in Docker): node engine/test/lyrics-check.mjs <score.mscz>...
import path from 'node:path';
import { Engine, firstDiff, readScore } from './replay-lib.mjs';
let failed = 0;
const e = await Engine.create('lyrics'), again = await Engine.create('again');
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz').trim();
    const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : '\n' + String(detail).slice(0, 1200)}`); };
    e.load(readScore(file)); e.load(e.save());
    const info = (id, verse = 0, by = 0) => JSON.parse(e.s.lyricInfo(id, verse, by));
    let n = 0;
    const run = (c) => e.apply({ id: `l${n++}`, type: 'setLyric', verse: 0, ...c });
    // the syllables as stored: text, place in the word, length held
    const stored = () => [...e.xml().matchAll(/<Lyrics>([\s\S]*?)<\/Lyrics>/g)].map(([, l]) => [/<text>(.*?)<\/text>/.exec(l)?.[1], /<syllabic>(.*?)</.exec(l)?.[1] ?? 'single', /<ticks_f>(.*?)</.exec(l)?.[1] ?? '', +(/<no>(.*?)</.exec(l)?.[1] ?? 0)]);
    // six chords in a row without lyrics in verse 9, on a staff with notes
    const notes = e.notes().filter((x) => x.type === 'note' && x.voice === 0);
    const V = 8;
    let row = null;
    for (const s of notes) {
        const r = [s.id];
        while (r.length < 6) { const x = info(r.at(-1), V, 1); if (!x.ok) break; r.push(x.ids[1] ?? x.ids[0]); }
        const at = r.map((id) => info(id, V)), l = e.notes();
        const joined = at.every((p, i) => !i || !l.some((x) => x.type === 'rest' && x.staff === s.staff && x.voice === 0 && x.tick > at[i - 1].tick && x.tick < p.tick));
        if (r.length === 6 && joined) { row = r; break; }
    }
    if (!row) { console.log(`note ${name}: no six notes in a row`); continue; }
    const mine = () => {
        const l = stored().filter((x) => x[3] === V).map((x) => x.slice(0, 3)), half = l.slice(0, l.length / 2);
        return JSON.stringify(half) === JSON.stringify(l.slice(l.length / 2)) ? half : l;      // the same again in the instrument's own part
    }, hash0 = e.hash(), xml0 = e.xml();
    const at = row.map((id) => info(id, V).tick), held = (i, j) => { const g = (a, b) => b ? g(b, a % b) : a, d = at[j] - at[i], k = g(d, 1920); return `${d / k}/${1920 / k}`; };
    const expect = (what, want) => check(what, JSON.stringify(mine()) === JSON.stringify(want), `${JSON.stringify(mine())}\nnot ${JSON.stringify(want)}`);
    run({ target: row[0], verse: V, text: 'Hap', join: 'hyphen' });
    run({ target: row[1], verse: V, text: 'py', join: 'space' });
    run({ target: row[2], verse: V, text: 'day', join: 'hold' });
    expect('a word in two parts, and one that is held a little', [['Hap', 'begin', ''], ['py', 'end', ''], ['day', 'single', '1/1920']]);
    run({ target: row[3], verse: V, join: 'hold' });
    run({ target: row[4], verse: V, join: 'hold' });
    expect('held over two more notes', [['Hap', 'begin', ''], ['py', 'end', ''], ['day', 'single', held(2, 4)]]);
    run({ target: row[4], verse: V, text: 'oh', join: 'space' });
    expect('a syllable where it was held ends it before', [['Hap', 'begin', ''], ['py', 'end', ''], ['day', 'single', held(2, 3)], ['oh', 'single', '']]);
    run({ target: row[1], verse: V, join: 'hyphen' });
    expect('a hyphen joins the next word', [['Hap', 'begin', ''], ['py', 'middle', ''], ['day', 'end', held(2, 3)], ['oh', 'single', '']]);
    run({ target: row[0], verse: V, join: 'space' });
    expect('a space parts a word', [['Hap', 'single', ''], ['py', 'begin', ''], ['day', 'end', held(2, 3)], ['oh', 'single', '']]);
    run({ target: row[2], verse: V, text: '' });
    run({ target: row[2], verse: V, join: 'hyphen' });
    run({ target: row[3], verse: V, join: 'hyphen' });
    expect('a hyphen over notes without a syllable', [['Hap', 'single', ''], ['py', 'begin', ''], ['oh', 'end', '']]);
    run({ target: row[2], verse: V, text: 'ne"w & <b>', join: 'hyphen' });
    expect('a syllable inside a word; signs are text', [['Hap', 'single', ''], ['py', 'begin', ''], ['ne&quot;w &amp; &lt;b&gt;', 'middle', ''], ['oh', 'end', '']]);
    check('and it reads back the same', info(row[2], V).text === 'ne"w & <b>', info(row[2], V).text);
    // Backspace: the last part of a word takes its hyphen along, in front of a syllable it takes the hyphen or hold before it
    run({ target: row[4], verse: V, text: '' });
    expect('the last syllable deleted: its hyphen too', [['Hap', 'single', ''], ['py', 'begin', ''], ['ne&quot;w &amp; &lt;b&gt;', 'end', '']]);
    run({ target: row[2], verse: V, join: 'none' });
    expect('the hyphen before a syllable deleted', [['Hap', 'single', ''], ['py', 'single', ''], ['ne&quot;w &amp; &lt;b&gt;', 'single', '']]);
    run({ target: row[2], verse: V, join: 'hold' }); run({ target: row[3], verse: V, join: 'hold' }); run({ target: row[4], verse: V, join: 'hold' });
    run({ target: row[5], verse: V, join: 'none' });
    expect('a hold one note shorter', [['Hap', 'single', ''], ['py', 'single', ''], ['ne&quot;w &amp; &lt;b&gt;', 'single', held(2, 3)]]);
    run({ target: row[4], verse: V, join: 'none' }); run({ target: row[3], verse: V, join: 'none' });
    expect('and gone', [['Hap', 'single', ''], ['py', 'single', ''], ['ne&quot;w &amp; &lt;b&gt;', 'single', '']]);
    const r = run({ target: row[2], verse: V, text: 'ne"w & <b>' });
    check('the same again is no edit', !r.ok && r.error === 'no change', JSON.stringify(r));
    // someone who opens the saved score has the same one
    again.load(e.save());
    check('saved and loaded: the same score', again.hash() === e.hash(), firstDiff(again.xml(), e.xml()));
    // everything back, in every step what it was
    let k = 0;
    for (;;) { try { e.undo(); k++; } catch { break; } }
    check(`${k} edits undone: as before`, e.hash() === hash0, firstDiff(xml0, e.xml()));
    // where it goes: under the staff, between its neighbours
    const p = row.map((id) => info(id, V));
    check('places are in reading order', p.every((x, i) => x.ok && (!i || x.tick > p[i - 1].tick)), JSON.stringify(p));
    const words = notes.map((x) => info(x.id)).filter((x) => x.text).slice(0, 40);
    if (words.length) check('a click on a syllable finds it', words.every((w) => { const h = JSON.parse(e.s.lyricHit(w.page, w.x, w.y + w.h / 2)); return h.ok && h.text === w.text && h.tick === w.tick; }));
}
process.exit(failed ? 1 : 0);

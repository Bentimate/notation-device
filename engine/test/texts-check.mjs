// Usage (Docker): node engine/test/texts-check.mjs <score.mscz>...
// Texts by their id: several at one note, changing one keeps its formatting, undo, and a saved copy is the same.
import path from 'node:path';
import { Engine, readScore } from './replay-lib.mjs';
let failed = 0;
for (const file of process.argv.slice(2)) {
    const name = path.basename(file, '.mscz'), check = (what, ok, d = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ` ${JSON.stringify(d)}`}`); if (!ok) failed++; };
    const e = await Engine.create('A'), b = await Engine.create('X'), s = e.s;
    e.load(readScore(file)); e.load(e.save());
    let k = 0;
    const go = (c) => e.apply({ id: `t${k++}`, type: 'setText', ...c }), info = (id) => JSON.parse(s.textInfo(id)), list = () => JSON.parse(s.listTexts());
    const n = e.notes().filter((x) => x.type === 'note' && x.measure > 0).slice(2).find((x) => JSON.parse(s.newText(x.id, 'rehearsal')).id === ''), start = e.xml(), were = list().length;
    for (const style of ['staff', 'system', 'expression', 'rehearsal']) {
        const p = JSON.parse(s.newText(n.id, style)), h = JSON.parse(s.noteInfo(n.id));
        check(`${style}: a place for a new one`, p.ok && p.points > 5 && Math.abs(p.x - h.x) < 400 && p.page === h.page && (p.id !== '' || (p.w === 0 && !!p.text === (style === 'rehearsal'))), p);
        const x = go({ target: n.id, style, text: 'one\ntwo <&>', another: true }), t = info(x.created);
        check(`${style}: added`, x.ok && t.ok && t.style === style && t.text === 'one\ntwo <&>' && t.w > 50, [x, t]);
        check(`${style}: near the place that was shown`, Math.abs(t.x - p.x) < 900 && Math.abs(t.base - p.base) < 1500, [p.x, p.base, t.x, t.base]);
        const hit = JSON.parse(s.textAtPoint(t.page, t.x + t.w / 2, t.y + t.h / 2));
        check(`${style}: found where it is drawn`, hit.ok && hit.id === x.created, hit);
        s.setView(true);
        const l = info(x.created), lh = JSON.parse(s.textAtPoint(l.page, l.x + l.w / 2, l.y + l.h / 4));
        check(`${style}: also in the continuous view`, lh.ok && lh.id === x.created, [l, lh]);
        s.setView(false);
        const y = go({ target: n.id, style, text: 'more', another: true });
        check(`${style}: ${style === 'rehearsal' ? 'one mark at a place' : 'another one beside it'}`, style === 'rehearsal' ? info(x.created).text === 'more' : y.created !== x.created && info(x.created).ok && info(y.created).ok, y);
        check(`${style}: changed by its id`, go({ target: x.created, text: 'three' }).ok && info(x.created).text === 'three');
        check(`${style}: the same again is no change`, go({ target: x.created, text: 'three' }).error === 'no change');
        const now = e.xml(); b.load(e.save()); check(`${style}: a saved copy is the same`, b.xml() === now);
        check(`${style}: deleted`, go({ target: x.created, text: '' }).ok && !info(x.created).ok);
        check(`${style}: gone, it can't be changed`, go({ target: x.created, text: 'x' }).ok === false);
        e.undo(); check(`${style}: undone`, info(x.created).text === 'three');
        e.undo(); e.undo(); e.undo(); check(`${style}: all undone`, e.xml() === start && list().length === were);
    }
    // in the frame at the top: one of each
    for (const style of ['title', 'subtitle', 'composer', 'lyricist']) {
        const p = JSON.parse(s.newText('', style)), had = p.id !== '', many = list().filter((l) => l.style === style).length, before = e.xml(), bars = e.bars().bars.length;
        check(`${style}: a place`, p.ok && p.page === 0 && p.bar === 0 && p.points > 5 && (had || p.align === { title: 'center', subtitle: 'center', composer: 'right', lyricist: 'left' }[style]), p);
        const x = go({ target: '', style, text: 'One & <two>' }), id = x.created || p.id, t = info(id);
        check(`${style}: written`, x.ok && t.text === 'One & <two>' && t.style === style && list().filter((l) => l.style === style).length === Math.max(1, many), [x, t]);
        if (!had) check(`${style}: near the place that was shown`, Math.abs(p.x - { center: t.x + t.w / 2, right: t.x + t.w, left: t.x }[p.align]) < 100 && Math.abs(p.base - t.base) < 1500, [p, t]);
        const hit = JSON.parse(s.textAtPoint(t.page, t.x + t.w / 2, t.y + t.h / 2));
        check(`${style}: found where it is drawn`, hit.id === id, hit);
        check(`${style}: again changes that one`, go({ target: '', style, text: 'Two' }).ok && info(id).text === 'Two' && e.bars().bars.length === bars);
        const now = e.xml(); b.load(e.save()); check(`${style}: a saved copy is the same`, b.xml() === now);
        check(`${style}: deleted`, go({ target: id, text: '' }).ok && !info(id).ok);
        e.undo(); check(`${style}: undone`, info(id).text === 'Two' && e.xml() === now);
        s.setView(true); check(`${style}: the continuous view doesn't mind`, typeof JSON.parse(s.newText('', style)).ok === 'boolean'); s.setView(false);
        e.undo(); e.undo(); check(`${style}: all undone`, e.xml() === before);
    }
}
process.exit(failed ? 1 : 0);

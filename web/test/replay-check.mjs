// Usage (Docker): node web/test/replay-check.mjs <page.json>
// Runs drawPage against a recording mock ctx and prints call counts, ctx.font strings and sanity checks.
import fs from 'node:fs';
import { drawPage } from '../src/replay.ts';

const file = process.argv[2];
const page = JSON.parse(fs.readFileSync(file, 'utf8'));

globalThis.Path2D = class { constructor() { this.n = 0; } moveTo() { this.n++; } lineTo() { this.n++; } bezierCurveTo() { this.n++; } closePath() {} };
const counts = {}; const fonts = new Set(); const transforms = []; const texts = [];
let font = '';
const bump = (k) => { counts[k] = (counts[k] ?? 0) + 1; };
const ctx = new Proxy({}, {
  get(_, k) {
    if (k === 'font') return font;
    return (...a) => {
      bump(k);
      if (k === 'setTransform') transforms.push(a);
      if (k === 'fillText') texts.push({ font, a });
    };
  },
  set(_, k, v) { if (k === 'font') { font = v; fonts.add(v); } else bump('set:' + k); return true; },
});
const skipped = new Set();
const scale = 1;
drawPage(ctx, page, scale, { onSkip: (s) => skipped.add(s) });
console.log('page', page.page, page.width, 'x', page.height);
console.log('fillText', counts.fillText ?? 0, 'stroke', counts.stroke ?? 0, 'fill', counts.fill ?? 0, 'setTransform', counts.setTransform ?? 0);
console.log('skipped:', [...skipped]);
console.log('distinct fonts:', fonts.size);
for (const f of [...fonts].sort()) console.log('  ', f);

let fail = 0;
const check = (ok, msg) => { console.log(ok ? 'ok  ' : 'FAIL', msg); if (!ok) fail++; };
const leland = [...fonts].filter((f) => f.includes('"Leland"')).map((f) => parseFloat(f.match(/([\d.]+)px/)[1]));
check(leland.some((s) => Math.abs(s - 330.7) < 1), `Leland em size ~330.7 units at scale 1 (got ${leland.join(', ')})`);
const tx = transforms.map((t) => Math.hypot(t[4], t[5]));
const maxT = Math.max(...tx);
check(maxT > 100 && maxT < Math.hypot(page.width, page.height) * 1.5, `max translation ${maxT.toFixed(1)} within page diagonal (raw JSON is x1000)`);
check(transforms.every((t) => Math.abs(Math.abs(t[0]) - 1) < 0.01 || Math.abs(t[0]) < 100), 'transform scale entries are ~1 (divided by 1000)');
const bad = texts.filter((t) => !t.font);
check(bad.length === 0, `every fillText has a font set (${bad.length} without)`);
const wide = texts.filter((t) => Math.abs(t.a[1]) > page.width * 1.5 || Math.abs(t.a[2]) > page.height * 1.5);
check(wide.length === 0, `text coordinates are in page units (${wide.length} out of range)`);
process.exit(fail ? 1 : 0);

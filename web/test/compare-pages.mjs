// Usage (Docker): node web/test/compare-pages.mjs [--dpi 150] [--score substring] [--port 5174]
// For each /scores/X.mscz with X.pdf: renders pages in headless Chromium through the real worker +
// replay code (web/capture.html), rasterizes the PDF with pdftoppm, writes rasters, overlays and
// build/compare/report.md.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const dpi = Number(arg('dpi', 150)), port = Number(arg('port', 5174)), only = arg('score', '');
const scoresDir = process.env.SCORES_DIR ?? '/scores';
const outRoot = path.join(root, 'build/compare');
const INK = 160;   // gray < INK counts as ink

const server = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'),
  server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', (c) => { if (['error', 'warning'].includes(c.type())) console.log('  [browser]', c.text()); });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
await page.goto(`http://127.0.0.1:${port}/capture.html`);
await page.waitForFunction(() => window.cap, null, { timeout: 30000 });
const init = await page.evaluate(() => window.cap.init());
console.log(`fonts: ${init.fonts} files, ${init.failed.length} failed`, init.failed);

const toGray = (png) => { const g = new Uint8Array(png.width * png.height);
  for (let i = 0; i < g.length; i++) { const a = png.data[i * 4 + 3] / 255; g[i] = Math.round(png.data[i * 4] * a + 255 * (1 - a)); } return g; };
function fit(g, w, h, W, H) {   // pad with white to W x H (top-left aligned)
  if (w === W && h === H) return g;
  const o = new Uint8Array(W * H).fill(255);
  for (let y = 0; y < Math.min(h, H); y++) o.set(g.subarray(y * w, y * w + Math.min(w, W)), y * W);
  return o;
}
function dilate(ink, W, H) {
  const o = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let dy = -1; dy <= 1 && !v; dy++) { const yy = y + dy; if (yy < 0 || yy >= H) continue;
      for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx >= 0 && xx < W && ink[yy * W + xx]) { v = 1; break; } } }
    o[y * W + x] = v;
  }
  return o;
}
function savePng(file, W, H, rgba) { const p = new PNG({ width: W, height: H }); p.data = Buffer.from(rgba); fs.writeFileSync(file, PNG.sync.write(p)); }

const rows = [];
const names = fs.readdirSync(scoresDir).filter((f) => f.endsWith('.mscz') && f.includes(only)).sort();
for (const f of names) {
  const base = f.replace(/\.mscz$/, '');
  const pdf = path.join(scoresDir, base + '.pdf');
  if (!fs.existsSync(pdf)) { console.log(`skip ${f}: no pdf`); continue; }
  const dir = path.join(outRoot, base);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  execFileSync('pdftoppm', ['-r', String(dpi), '-gray', '-png', pdf, path.join(dir, 'pdf')]);
  const pdfFiles = fs.readdirSync(dir).filter((x) => /^pdf-\d+\.png$/.test(x)).sort();
  console.log(`\n== ${base}: pdf ${pdfFiles.length} pages`);
  const { pages } = await page.evaluate(([b, n]) => window.cap.open(b, n), [fs.readFileSync(path.join(scoresDir, f)).toString('base64'), f]);
  console.log(`ours ${pages} pages`);
  for (let i = 0; i < Math.max(pages, pdfFiles.length); i++) {
    const n = String(i + 1).padStart(2, '0');
    const row = { score: base, page: i + 1, pageCount: pages === pdfFiles.length };
    if (i >= pages || i >= pdfFiles.length) { row.note = i >= pages ? 'missing in ours' : 'missing in pdf'; rows.push(row); continue; }
    const r = await page.evaluate(([i, d]) => window.cap.renderPng(i, d), [i, dpi]);
    const ours = PNG.sync.read(Buffer.from(r.png, 'base64'));
    fs.writeFileSync(path.join(dir, `ours-${n}.png`), Buffer.from(r.png, 'base64'));
    const theirs = PNG.sync.read(fs.readFileSync(path.join(dir, pdfFiles[i])));
    fs.renameSync(path.join(dir, pdfFiles[i]), path.join(dir, `pdf-${n}.png`));
    const W = Math.max(ours.width, theirs.width), H = Math.max(ours.height, theirs.height);
    const a = fit(toGray(ours), ours.width, ours.height, W, H), b = fit(toGray(theirs), theirs.width, theirs.height, W, H);
    const ia = new Uint8Array(W * H), ib = new Uint8Array(W * H);
    let inkA = 0, inkB = 0, strict = 0, union = 0;
    for (let k = 0; k < W * H; k++) { ia[k] = a[k] < INK ? 1 : 0; ib[k] = b[k] < INK ? 1 : 0; inkA += ia[k]; inkB += ib[k];
      if (ia[k] || ib[k]) union++; if (ia[k] !== ib[k]) strict++; }
    const da = dilate(ia, W, H), db = dilate(ib, W, H);
    let tol = 0; const rgba = new Uint8Array(W * H * 4);
    for (let k = 0; k < W * H; k++) {
      const onlyA = ia[k] && !db[k], onlyB = ib[k] && !da[k];
      if (onlyA || onlyB) tol++;
      let c;
      if (ia[k] && ib[k]) c = [0, 0, 0]; else if (onlyA) c = [255, 0, 0]; else if (onlyB) c = [0, 90, 255];
      else if (ia[k] || ib[k]) c = [190, 190, 190]; else c = [255, 255, 255];
      rgba.set([...c, 255], k * 4);
    }
    savePng(path.join(dir, `overlay-${n}.png`), W, H, rgba);
    Object.assign(row, { sizeOurs: `${ours.width}x${ours.height}`, sizePdf: `${theirs.width}x${theirs.height}`,
      sizeMatch: ours.width === theirs.width && ours.height === theirs.height,
      strictPct: (100 * strict) / (W * H), tolPct: (100 * tol) / (W * H), strictOfInk: (100 * strict) / (union || 1), tolOfInk: (100 * tol) / (union || 1),
      inkOurs: inkA, inkPdf: inkB });
    rows.push(row);
    console.log(`  p${n}: size ${row.sizeOurs} vs ${row.sizePdf}  strict ${row.strictPct.toFixed(2)}%  tolerant ${row.tolPct.toFixed(2)}%  (of ink ${row.tolOfInk.toFixed(1)}%)`);
  }
}
const errs = await page.evaluate(() => window.cap.errors());
await browser.close(); await server.close();

const f2 = (v) => (v === undefined ? '' : v.toFixed(2));
let md = `# Page comparison (${dpi} dpi, ink = gray < ${INK})\n\nours = worker + replay in headless Chromium; pdf = desktop export via pdftoppm.\n`
  + `Diff % is of the whole page area; "of ink" is relative to pixels inked in either image. Tolerant = ink with no ink within 1 px in the other image.\n\n`
  + `| score | page | page count match | size ours / pdf | size match | strict % | tolerant % | tolerant % of ink | ink ours / pdf |\n|---|---|---|---|---|---|---|---|---|\n`;
for (const r of rows) md += r.note ? `| ${r.score} | ${r.page} | ${r.pageCount ? 'yes' : 'NO'} | ${r.note} | | | | | |\n`
  : `| ${r.score} | ${r.page} | ${r.pageCount ? 'yes' : 'NO'} | ${r.sizeOurs} / ${r.sizePdf} | ${r.sizeMatch ? 'yes' : 'NO'} | ${f2(r.strictPct)} | ${f2(r.tolPct)} | ${f2(r.tolOfInk)} | ${r.inkOurs} / ${r.inkPdf} |\n`;
if (errs.length) md += `\nEngine errors:\n${errs.map((e) => '- ' + e).join('\n')}\n`;
fs.writeFileSync(path.join(outRoot, 'report.md'), md);
console.log(`\nreport: build/compare/report.md`);

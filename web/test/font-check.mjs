// Usage (Docker): node web/test/font-check.mjs
// Loads every font file the engine names (Session.fontFiles()) and every font file under
// build/res/fonts as a FontFace in headless Chromium; reports the ones Chrome rejects.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const resDir = path.join(root, 'build/res');

const { default: createScoreModule } = await import(path.join(root, 'build/engine/score.js'));
const m = await createScoreModule();
for (const f of JSON.parse(fs.readFileSync(path.join(resDir, 'manifest.json'), 'utf8'))) {
  const rel = typeof f === 'string' ? f : f.path;
  let cur = ''; for (const p of path.posix.dirname('/res/' + rel).split('/').filter(Boolean)) { cur += '/' + p; try { m.FS.mkdir(cur); } catch {} }
  m.FS.writeFile('/res/' + rel, fs.readFileSync(path.join(resDir, rel)));
}
const engineFonts = JSON.parse(m.Session.create('/res') && m.Session.fontFiles());   // [{family,bold,italic,path:'/res/...'}]

const all = fs.globSync('fonts/**/*.{otf,ttf}', { cwd: resDir }).sort();
const server = http.createServer((req, res) => {
  const f = path.join(resDir, decodeURIComponent(req.url.replace(/^\/res\//, '').split('?')[0]));
  if (!f.startsWith(resDir) || !fs.existsSync(f)) { res.statusCode = 404; return res.end(); }
  res.setHeader('Access-Control-Allow-Origin', '*'); res.end(fs.readFileSync(f));
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
const consoleMsgs = [];
page.on('console', (c) => consoleMsgs.push(c.text()));
await page.goto(`http://127.0.0.1:${port}/res/fonts/fonts_figuredbass.xml`);   // any same-origin page
const tests = [...new Map([...engineFonts.map((f) => ({ ...f, rel: f.path.replace(/^\/res\//, ''), engine: true })),
  ...all.map((rel) => ({ rel, family: 'check-' + rel, engine: false }))].map((t) => [t.rel + '|' + t.family, t])).values()];
const results = await page.evaluate(async ({ tests, port }) => {
  const out = [];
  for (const t of tests) {
    try {
      const face = new FontFace(t.family, `url("http://127.0.0.1:${port}/res/${t.rel}")`);
      await face.load(); out.push({ ...t, ok: true });
    } catch (e) { out.push({ ...t, ok: false, error: String(e) }); }
  }
  return out;
}, { tests, port });
await browser.close(); server.close();

const bad = results.filter((r) => !r.ok);
console.log(`engine fontFiles: ${engineFonts.length}; files under fonts/: ${all.length}; loads tried: ${results.length}`);
for (const r of bad) console.log(`REJECTED ${r.rel} (${r.engine ? 'engine family ' + r.family : 'file scan'}): ${r.error}`);
const badFiles = new Set(bad.map((r) => r.rel));
console.log(badFiles.size ? `${badFiles.size} file(s) rejected` : 'all font files accepted');
if (consoleMsgs.length) console.log('console:', consoleMsgs.join('\n'));
process.exit(badFiles.size ? 1 : 0);

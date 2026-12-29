// Usage (Docker): node web/test/cursor-shots.mjs [--score substring] [--port 5175]
// Opens each /scores/*.mscz in the real viewer (headless Chromium), moves the cursor to a few
// positions, checks click-to-play and playing, and saves build/cursor/<score>-N.png.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const port = Number(arg('port', 5175)), only = arg('score', '');
const dir = process.env.SCORES_DIR ?? '/scores';
const out = path.join(root, 'build/cursor');
fs.mkdirSync(out, { recursive: true });

const server = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'),
  server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await chromium.launch({ args: ['--no-sandbox'] });
let failures = 0;
const check = (ok, msg) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mscz') && x.includes(only)).sort()) {
  const base = f.replace(/\.mscz$/, '').replace(/[^A-Za-z0-9]+/g, '_');
  console.log(`\n== ${f}`);
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.on('console', (c) => { if (['error', 'warning'].includes(c.type())) console.log('  [browser]', c.text()); });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
  await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => window.__player);
  await page.setInputFiles('#file', path.join(dir, f));
  await page.waitForFunction(() => document.querySelector('#pages canvas') && window.__player?.state().spans > 0, null, { timeout: 60000 });
  await page.waitForFunction(() => !document.querySelector('#play').disabled);
  const total = (await page.evaluate(() => window.__player.state())).totalMs;
  await sleep(1500);   // let the first page draw
  const shots = [0, 0.3, 0.7];
  for (let i = 0; i < shots.length; i++) {
    await page.evaluate((ms) => window.__player.setPositionMs(ms, true), total * shots[i]);
    await sleep(1200);   // scroll + page draws
    await page.screenshot({ path: path.join(out, `${base}-${i + 1}.png`) });
    console.log(`  ${await page.textContent('#pos')} -> ${base}-${i + 1}.png`);
  }
  // click-to-play: park the cursor at 40%, remember where it is, go back to 0, click 60 px right of it
  // (inside the same bar, music height); the position must come back near 40% of the way.
  await page.evaluate((ms) => window.__player.setPositionMs(ms, true), total * 0.4);
  await sleep(800);
  const ref = await page.evaluate(() => ({ ms: window.__player.state().posMs, sy: document.querySelector('#score').scrollTop, c: document.querySelector('#cursor').getBoundingClientRect().toJSON() }));
  await page.evaluate(() => { window.__player.setPositionMs(0, false); });
  await page.evaluate((y) => document.querySelector('#score').scrollTo(0, y), ref.sy);
  await sleep(200);
  const cx = ref.c.x + 60, cy = ref.c.y + ref.c.height / 2;
  const before = (await page.evaluate(() => window.__player.state())).posMs;
  await page.mouse.click(cx, cy);
  await sleep(500);
  const afterClick = await page.evaluate(() => ({ s: window.__player.state(), c: document.querySelector('#cursor').getBoundingClientRect().toJSON() }));
  console.log(`  click at (${cx.toFixed(0)},${cy.toFixed(0)}): ${await page.textContent('#pos')}, cursor x=${afterClick.c.x.toFixed(0)} (ref ${ref.c.x.toFixed(0)}, ref ms ${ref.ms.toFixed(0)})`);
  check(before === 0 && afterClick.s.posMs > 0, 'click moved the position');
  check(Math.abs(afterClick.s.posMs - ref.ms) < 4000, `position within 4 s of the bar clicked (${afterClick.s.posMs.toFixed(0)} vs ${ref.ms.toFixed(0)})`);
  check(Math.abs(afterClick.c.x - ref.c.x) < 150 && Math.abs(afterClick.c.y - ref.c.y) < 5, 'cursor is in the clicked bar');
  await page.screenshot({ path: path.join(out, `${base}-click.png`) });
  // click-to-play while playing continues from there
  await page.click('#play');
  await page.waitForFunction(() => window.__player.state().playing && window.__player.audio().isRunning, null, { timeout: 60000 });
  const p0 = (await page.evaluate(() => window.__player.state())).posMs;
  await sleep(1500);
  const p1 = (await page.evaluate(() => window.__player.state())).posMs;
  check(p1 - p0 > 1000 && p1 - p0 < 2500, `play advanced ${(p1 - p0).toFixed(0)} ms in 1500 ms`);
  await page.mouse.click(cx, cy);
  await sleep(300);
  const p2 = (await page.evaluate(() => window.__player.state()));
  check(p2.playing && Math.abs(p2.posMs - afterClick.s.posMs) < 1500, 'click while playing continues from the clicked bar');
  await page.click('#play');
  check(!(await page.evaluate(() => window.__player.state())).playing, 'pause');
  await page.click('#stop');
  check((await page.evaluate(() => window.__player.state())).posMs === 0, 'stop returns to 0');
  await page.close();
}
await browser.close(); await server.close();
if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nok');

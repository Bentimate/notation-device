// Usage (Docker): node web/test/play-wait-check.mjs <score.mscz>
// Play waits for the sound: pressing it again cancels, and a SoundFont that can't be loaded can be tried again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { root } from '../../engine/test/replay-lib.mjs';
let failed = 0;
const check = (what, ok, more = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what} ${ok ? '' : more}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-'));
const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: tmp, server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const b = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const c = await b.newContext(), p = await c.newPage();
let broken = false;
await c.route('**/sounds/**', (r) => (broken ? r.fulfill({ status: 503, body: '' }) : r.continue()));
const state = () => p.evaluate(() => ({ ...window.__player.state(), text: document.querySelector('#play').getAttribute('aria-label'), audio: window.__player.audio().state, status: window.__player.audio().status }));
const until = (f) => p.waitForFunction(f, null, { timeout: 40000, polling: 20 });
const open = async () => { await p.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`); await p.waitForFunction(() => window.__player); await p.setInputFiles('#file', process.argv[2]); await until(() => window.__player?.state().spans > 0); };

await open();
await p.click('#play'); await p.click('#play');
await until(() => window.__player.audio().isReady); await p.waitForTimeout(700);
let s = await state();
check('cancelled while loading: stays silent at the start', !s.playing && !s.waiting && s.posMs === 0 && s.status !== 2 && s.text === 'Play', JSON.stringify(s));
await p.click('#play'); await p.waitForTimeout(1200); s = await state();
check('then Play starts at once', s.playing && s.posMs > 300 && s.text === 'Pause', JSON.stringify(s));

broken = true;
await open();
await p.click('#play');
await until(() => window.__player.audio().state === 'failed'); s = await state();
check('no sound to load: nothing plays', !s.playing && !s.waiting && s.posMs === 0 && s.text === 'Play', JSON.stringify(s));
broken = false;
await p.click('#play'); await until(() => window.__player.audio().isRunning); await p.waitForTimeout(700); s = await state();
check('Play again loads it and starts', s.playing && s.posMs > 100, JSON.stringify(s));
await b.close(); await vite.close(); fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

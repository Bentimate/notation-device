// Sounds on demand: a score with pizzicato, mutes and distortion must sound to the last digit as if all sounds were loaded; so must one that is
// opened when the engine already plays another; and a missing technique must be noticed by this test.
// Usage (Docker): node --no-warnings web/test/sounds-check.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { Engine, root } from '../../engine/test/replay-lib.mjs';

let failed = 0;
const check = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} sounds: ${what}${ok ? '' : ' ' + detail}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sounds-')), plain = path.join(tmp, 'plain.mscz'), special = path.join(tmp, 'special.mscz');

// violin, trumpet, electric guitar: quarter notes, from the 5th on with a technique, from the 9th on normal again
const e = await Engine.create('made'), made = JSON.parse(e.s.newScore(JSON.stringify({ time: '4/4', bars: 4, instruments: ['violin', 'bb-trumpet', 'electric-guitar'] }), '/new.mscz'));
if (!made.ok) throw new Error(made.error);
e.load(e.m.FS.readFile('/new.mscz').slice());
for (const staff of [0, 1, 2]) {
    let at = e.notes().find((n) => n.staff === staff).id;
    for (let i = 0; i < 12; i++) {
        const r = e.apply({ id: `n${staff}-${i}`, type: 'addNote', target: at, pitch: 64 + i % 5, duration: '1/4' });
        if (!r.ok) throw new Error(r.error);
        const mine = e.notes().filter((n) => n.staff === staff), k = mine.findIndex((n) => n.id === r.created);
        at = mine[k + 1].id;
    }
}
fs.writeFileSync(plain, e.save());
execFileSync('python3', ['-I', '-c', `
import re, sys, zipfile
kinds = ['pizzicato', 'mute', 'distortion']
with zipfile.ZipFile(sys.argv[1]) as z, zipfile.ZipFile(sys.argv[2], 'w') as o:
    for name in z.namelist():
        data = z.read(name)
        if name.endswith('.mscx') and 'Excerpts' not in name:
            staves = re.split('(?=<Staff id=)', data.decode())
            k = 0
            for i, s in enumerate(staves):
                if '<Measure>' in s:
                    n, kind = [0], kinds[k]
                    k += 1
                    def put(m):
                        n[0] += 1
                        t = {5: kind, 9: 'natural'}.get(n[0])
                        return ('<PlayTechAnnotation><playTechType>%s</playTechType><text>x</text></PlayTechAnnotation>' % t if t else '') + m[0]
                    staves[i] = re.sub('<Chord>', put, s)
            data = ''.join(staves).encode()
        o.writestr(name, data)
`, plain, special]);

const vite = await createServer({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), cacheDir: path.join(tmp, 'vite'), server: { host: '127.0.0.1', port: 0, strictPort: false }, logLevel: 'error' });
await vite.listen();
const browser = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
/** The files one after the other in one engine; what the last one sounds like. `change`: the list of sounds as the page gets it. */
async function sound(files, change) {
    const p = await browser.newPage(), got = new Set();
    p.on('pageerror', (x) => check('no errors', false, x.message));
    p.on('request', (r) => { const m = /\/sounds\/files\/(\d+)\./.exec(r.url()); if (m) got.add(+m[1]); });
    await p.addInitScript(() => { window.__soundLater = true; });
    if (change) await p.route('**/sounds/index.json', async (r) => { const a = await r.fetch(), i = await a.json(); change(i); await r.fulfill({ json: i }); });
    await p.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`); await p.waitForFunction(() => window.__player);
    for (const f of files) {
        const before = await p.evaluate(() => window.__player?.gen() ?? 0);
        await p.setInputFiles('#file', f);
        await p.waitForFunction((g) => window.__player.gen() !== g && window.__player.state().spans > 0, before, { timeout: 60000 });
        await p.evaluate(async () => {
            const P = window.__player;
            if (!window.__a) { window.__ctx = new OfflineAudioContext(2, 44100 * 8, 44100); window.__a = P.newAudio({ context: window.__ctx }); await window.__a.start(); }
            await window.__a.prepare(P.gen());
        });
    }
    const x = await p.evaluate(async () => {
        const a = window.__a;
        a.seek(0); a.play();
        for (const end = Date.now() + 15000; a.status !== 2 && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));
        return Array.from((await window.__ctx.startRendering()).getChannelData(0));
    });
    await p.close();
    return { x, files: [...got] };
}
const all = (i) => { const every = i.files.map((_, n) => n); for (const k of Object.keys(i.presets)) i.presets[k] = every; };
const without = (i) => { for (const k of ['20/45', '0/59', '0/30']) delete i.presets[k]; };
const [ref, some, later, normal, less] = await Promise.all([sound([special], all), sound([special]), sound([plain, special]), sound([plain]), sound([special], without)]);
const apart = (a, b) => a.x.reduce((m, v, i) => Math.max(m, Math.abs(v - b.x[i])), 0), loud = ref.x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
console.log(`     loudest ${loud.toFixed(3)}; files: all ${ref.files.length}, on demand ${some.files.length}, without techniques ${normal.files.length}`);
check('something is heard', loud > 0.01);
check('all the sounds were loaded to compare with', ref.files.length > 150, String(ref.files.length));
check('only a few on demand', some.files.length < 40 && normal.files.length < some.files.length);
check('the same as with all of them', apart(ref, some) === 0, String(apart(ref, some)));
check('also when they come after another score', apart(ref, later) === 0, String(apart(ref, later)));
check('the techniques can be heard', apart(ref, normal) > 0.005, String(apart(ref, normal)));
check('without their recordings it would be noticed', apart(ref, less) > 0.005, String(apart(ref, less)));
await browser.close(); await vite.close();
process.exit(failed ? 1 : 0);

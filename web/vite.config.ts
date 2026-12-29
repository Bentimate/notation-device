import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// Serves the engine (build/engine/score.{js,wasm}) at /engine/* and the resources (build/res/**)
// at /res/* straight from build/, so nothing is copied into web/. `vite build` copies those that
// the app loads (`published`) into build/site, which is all that goes online.
const root = path.resolve(__dirname, '..');
const mounts: Record<string, string> = {
  '/engine/': path.join(root, 'build/engine'),
  '/res/': path.join(root, 'build/res'),
  '/audio-engine/': path.join(root, 'build/audio-engine'),   // MuseAudio.js, MuseAudioPack.js (scripts/build-audio.sh)
  '/audio/': path.join(__dirname, 'audio'),                   // worklet.js (the audio processor)
  '/icons/': path.join(root, 'third_party/musescore/src/framework/ui/data'),   // MusescoreIcon.ttf: the buttons, as on desktop
  '/sounds/': path.join(root, 'build/sounds'),               // MS Basic.sf3 in pieces (scripts/gen-sounds.py)
};
const published = [/^\/engine\/score\.(js|wasm)$/, /^\/res\//, /^\/audio-engine\/MuseAudio(Pack)?\.js$/, /^\/audio\/worklet\.js$/, /^\/icons\/MusescoreIcon\.ttf$/, /^\/sounds\/(index\.json|files\/)/];
const types: Record<string, string> = {
  '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json',
  '.otf': 'font/otf', '.ttf': 'font/ttf', '.xml': 'application/xml',
};

function buildArtifacts(): Plugin {
  let outDir = '', building = false;
  return {
    name: 'mscz-build-artifacts',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
        for (const [prefix, dir] of Object.entries(mounts)) {
          if (!url.startsWith(prefix)) continue;
          const file = path.normalize(path.join(dir, url.slice(prefix.length)));
          if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) break;
          res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
          res.setHeader('Content-Length', fs.statSync(file).size);
          res.setHeader('Cache-Control', prefix === '/sounds/' && url.endsWith('.bin') ? 'public, max-age=31536000, immutable' : 'no-cache');
          fs.createReadStream(file).pipe(res);
          return;
        }
        next();
      });
    },
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); building = c.command === 'build'; },
    closeBundle() {
      if (!building) return;                // a dev server that closes comes here too
      for (const [prefix, dir] of Object.entries(mounts)) {
        for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
          if (published.some((p) => p.test(prefix + f)) && fs.statSync(path.join(dir, f)).isFile()) fs.cpSync(path.join(dir, f), path.join(outDir, prefix, f));
        }
      }
      // the addresses of the sounds change with their contents
      fs.writeFileSync(path.join(outDir, '_headers'), '/*\n  Strict-Transport-Security: max-age=31536000\n  X-Frame-Options: DENY\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: same-origin\n'
        + '/sounds/files/*\n  Cache-Control: public, max-age=31536000, immutable\n');
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [buildArtifacts()],
  server: {
    host: '0.0.0.0', port: 5173, strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${process.env.MSCZ_LIVE_PORT ?? 8787}`, ws: true } },   // server/server.ts
  },
  worker: { format: 'es' },
  build: { outDir: path.join(root, 'build/site'), emptyOutDir: true, target: 'es2022' },
});

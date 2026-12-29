// Smoke test: instantiate score.js in Node with build/res mounted at /res through NODEFS.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const { default: createScoreModule } = await import(path.join(root, 'build/engine/score.js'));

const m = await createScoreModule({
    preRun: [(mod) => {
        mod.FS.mkdir('/res');
        mod.FS.mount(mod.FS.filesystems.NODEFS, { root: path.join(root, 'build/res') }, '/res');
    }],
});
console.log('ok');

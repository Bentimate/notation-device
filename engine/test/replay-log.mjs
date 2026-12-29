// Replays a failed log written by replay-check.mjs and finds the first edit after which save + reload changes the score.
// Usage (in Docker): node engine/test/replay-log.mjs <log.json>
import fs from 'node:fs';
import { Engine, firstDiff } from './replay-lib.mjs';
const { snap0, log } = JSON.parse(fs.readFileSync(process.argv[2]));
const [e, c] = await Promise.all([Engine.create('live'), Engine.create('reloaded')]);
e.load(Buffer.from(snap0, 'base64'));
let before = e.xml(), good = Buffer.from(snap0, 'base64');
for (const [i, cmd] of log.entries()) {
    const target = e.notes().find((x) => x.id === cmd.target);
    const r = e.apply(cmd);
    if (r.dirty) e.load(good);     // as Client.rebuild()
    if (!r.ok) continue;
    const x = e.xml();
    const saved = e.save();
    c.load(saved);
    if (c.xml() !== x) {
        console.log(`edit ${i + 1}: ${JSON.stringify(cmd)}\non ${JSON.stringify(target)}\n\nsave + reload:\n${firstDiff(x, c.xml())}\n\nthe edit itself:\n${firstDiff(before, x)}`);
        process.exit(1);
    }
    before = x;
    good = saved;
}
console.log('no difference');

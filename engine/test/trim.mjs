// Cuts a score down to a few bars, so that the random tests get through many more commands. Usage (in Docker):
// node engine/test/trim.mjs <in.mscz> <out.mscz> [first bar, from 0] [bars]
import fs from 'node:fs';
import path from 'node:path';
import { Engine, readScore } from './replay-lib.mjs';
const [from, to, first = 0, count = 12] = process.argv.slice(2);
const e = await Engine.create('trim');
e.load(readScore(from)); e.load(e.save());
const bars = e.bars().bars, start = Math.min(+first, Math.max(0, bars.length - count));
for (let i = bars.length - 1; i >= 0; i--) if (i < start || i >= start + +count) e.apply({ id: `trim-${i}`, type: 'deleteBar', target: bars[i][0] });
fs.mkdirSync(path.dirname(to), { recursive: true });
fs.writeFileSync(to, e.save());

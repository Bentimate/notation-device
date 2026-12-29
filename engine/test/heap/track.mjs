// For scripts/heap-check.sh: reports a block that is freed twice, or handed out while still in use.
import fs from 'node:fs';
const N = 1 << 27, live = new Uint8Array(N), size = new Uint32Array(N);      // one entry per 8 bytes, up to 1 GB
let reports = 0;
function report(what, p) {
    if (++reports > 3) return;
    const stack = new Error().stack.split('\n').slice(3, 20).map((l) => l.replace(/\(wasm.*:(0x\w+)\)/, '$1').replace(/score\.wasm\.|std::__2::|mu::engraving::|\[abi:\w+\]/g, '').slice(0, 160));
    fs.writeSync(1, `FAIL heap: ${what}: ${p}, ${size[p >> 3]} bytes\n${stack.join('\n')}\n`);
    process.exitCode = 1;
}
globalThis.TRK = {
    on(p, n) { if (p) { if (live[p >> 3]) report('handed out while in use', p); live[p >> 3] = 1; size[p >> 3] = n; } },
    off(p) { if (p) { if (!live[p >> 3]) report('freed but not in use', p); live[p >> 3] = 0; } },
};

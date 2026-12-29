// MS Basic.sf3, loaded sound by sound: the worklet's copy of the file has all its lists, but only the recordings that were needed so far.
// scripts/gen-sounds.py makes the pieces. The engine reads the recordings of a preset when a track starts to use it, so they have to be there
// before: one that was missing then stays silent.
const NAME = 'MS Basic.sf3';
export const METHOD_ADD_SOUNDFONT = 53;       // position in `enum class Method` (irpcchannel.h); render-audio.mjs checks it

interface Index { version: string; size: number; head: number; tail: number; presets: Record<string, number[]>; files: number[][] }
/** For the worklet: puts `bytes` into the file at these places (at, length, …), which is made `size` bytes long. */
export interface FileWrite { file: string; size: number; places: number[]; bytes: Uint8Array }

export class Sounds {
  private index!: Index;
  private readonly there = new Set<number>();
  private readonly coming = new Map<number, Promise<void>>();
  private readonly base: string;
  private readonly port: MessagePort;
  constructor(base: string, port: MessagePort) { this.base = base; this.port = port; }

  /** The lists: the engine knows all presets then. */
  async start() {
    const r = await fetch(`${this.base}/index.json`);
    if (!r.ok) throw new Error(`sounds: HTTP ${r.status}`);
    this.index = await r.json() as Index;
    const { size, head, tail } = this.index, bytes = await this.fetch('lists');
    this.write([0, head, tail, size - tail], bytes);
    // Request AddSoundFont(uri), as RpcPacker::pack makes it: 1, callId, method, type=Request, bin(str(uri))
    const uri = new TextEncoder().encode('file:///' + encodeURIComponent(NAME));
    if (uri.length > 31) throw new Error('SoundFont file name too long');
    const frame = new Uint8Array([1, 1, METHOD_ADD_SOUNDFONT, 2, 0xc4, uri.length + 1, 0xa0 | uri.length, ...uri]);
    this.port.postMessage(frame, [frame.buffer]);
  }

  /** The files with these presets ("bank/program") that aren't in the engine yet. A preset that doesn't exist: FluidSynth takes a related one. */
  private missing(presets: string[]) {
    const files = new Set<number>(), { presets: known } = this.index;
    for (const p of presets) {
      const [bank, program] = p.split('/');
      const ids = known[p] ? [p] : bank === '128' ? ['128/0'] : [`0/${program}`, '0/0'];
      for (const id of ids) for (const f of known[id] ?? []) if (!this.there.has(f)) files.add(f);
    }
    return [...files];
  }
  has(presets: string[]) { return !!this.index && !this.missing(presets).length; }

  /** Resolves when the engine has them. Files that couldn't be loaded are tried again the next time. */
  async need(presets: string[], onProgress: (loaded: number, total: number) => void = () => {}) {
    const files = this.missing(presets), size = (f: number) => this.index.files[f]!.reduce((n, x, i) => n + (i % 2 ? x : 0), 0);
    const total = files.reduce((n, f) => n + size(f), 0);
    let loaded = 0;
    if (total) onProgress(0, total);
    await Promise.all(files.map(async (f) => {
      let p = this.coming.get(f);
      if (!p) {
        p = this.fetch(String(f), size(f)).then((bytes) => { this.write(this.index.files[f]!, bytes); this.there.add(f); }).finally(() => this.coming.delete(f));
        this.coming.set(f, p);
      }
      await p;
      onProgress(loaded += size(f), total);
    }));
  }

  private async fetch(name: string, length?: number) {
    const r = await fetch(`${this.base}/files/${name}.bin?${this.index.version}`);
    if (!r.ok) throw new Error(`sounds ${name}: HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (length !== undefined && bytes.length !== length) throw new Error(`sounds ${name}: ${bytes.length} bytes instead of ${length}`);
    return bytes;
  }
  private write(places: number[], bytes: Uint8Array) {
    const m: FileWrite = { file: '/' + NAME, size: this.index.size, places, bytes };
    this.port.postMessage(m, [bytes.buffer as ArrayBuffer]);
  }
}

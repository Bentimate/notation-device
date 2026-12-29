// Test harness for scripts/compare-pages.sh: same worker, font loading and replay as the real app,
// but renders every page at a fixed dpi and hands back PNGs. Driven by web/test/compare-pages.mjs.
import { drawPage } from './replay';
import type { FontFileInfo, FromWorker, PageData, ToWorker } from './types';

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const send = (m: ToWorker) => worker.postMessage(m);
const waiters: ((m: FromWorker) => boolean)[] = [];
let fonts: FontFileInfo[] | null = null;
const fontResults: { family: string; path: string; ok: boolean; error?: string }[] = [];
const errors: string[] = [];
let gen = 0;
const pageData = new Map<number, PageData>();
const msgLog: FromWorker[] = [];

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  if (m.type === 'error') errors.push(m.message);
  msgLog.push(m);
  for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!(m)) waiters.splice(i, 1);
};
const wait = <T extends FromWorker['type']>(type: T, pred: (m: Extract<FromWorker, { type: T }>) => boolean = () => true) =>
  new Promise<Extract<FromWorker, { type: T }>>((res, rej) => {
    const seen = msgLog.find((m) => m.type === type && pred(m as never));
    if (seen && type === 'ready') return res(seen as never);
    waiters.push((m) => {
      if (m.type === 'error') { rej(new Error(m.message)); return true; }
      if (m.type === type && pred(m as never)) { res(m as never); return true; }
      return false;
    });
  });

/** Loads every font file and waits for ALL of them to settle (the real app never blocks on fonts). */
async function loadAllFonts(list: FontFileInfo[]) {
  await Promise.all(list.map(async (f) => {
    const face = new FontFace(f.family, `url("${f.path}")`, { weight: f.bold ? '700' : '400', style: f.italic ? 'italic' : 'normal' });
    try { await face.load(); document.fonts.add(face); fontResults.push({ family: f.family, path: f.path, ok: true }); }
    catch (e) { fontResults.push({ family: f.family, path: f.path, ok: false, error: String(e) }); }
  }));
  await document.fonts.ready;
}

const api = {
  async init() {
    const r = await wait('ready');
    fonts = r.fonts;
    await loadAllFonts(fonts);
    return { fonts: fonts.length, failed: fontResults.filter((x) => !x.ok), errors };
  },
  async open(b64: string, name: string): Promise<{ pages: number }> {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    pageData.clear();
    const p = wait('opened');
    send({ type: 'open', bytes: bytes.buffer, name });
    const o = await p;
    gen = o.gen;
    return { pages: o.info.pages };
  },
  async renderPng(i: number, dpi: number): Promise<{ png: string; w: number; h: number }> {
    let data = pageData.get(i);
    if (!data) {
      const p = wait('page', (m) => m.i === i && m.gen === gen);
      send({ type: 'page', i, gen });
      data = (await p).data;
      pageData.set(i, data);
    }
    const w = Math.round((data.width / 1200) * dpi), h = Math.round((data.height / 1200) * dpi);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    await document.fonts.ready;
    drawPage(ctx, data, w / data.width);
    return { png: canvas.toDataURL('image/png').split(',')[1]!, w, h };
  },
  errors: () => errors.slice(),
};
(window as unknown as { cap: typeof api }).cap = api;

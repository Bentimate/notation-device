import { AudioController, type AudioOptions } from './audio';
import { tupletBase } from './entry';
import { closeMenu, menuBar, menuOf, openMenu, type Items, type MenuItem } from './menu';
import { makePalette } from './palette';
import { makeNewScore } from './newscore';
import { drawPage, drawSign } from './replay';
import { cursorAtMs, mmss, msAtUtick } from './transport';
import type { LiveStatus } from './live';
import { createComments } from './comments';
import type { EntryKey, Change, CursorSpan, FontFileInfo, FromWorker, LineSize, LoadInfo, NoteInfo, PageData, PlaceInfo, Timeline, ToWorker, RangeInfo, RangeMove, LyricInfo, LyricKey, Other, Drum, AudioTrack, MixLevels, TextInfo, SignInfo } from './types';
import { logOut, me, nameFor, peopleWindow, shareWindow, showScores } from './account';
import { type Accidental, type Line, type LyricJoin, type Mark, type TextStyle } from './protocol';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $('status'), pagesEl = $('pages'), scoreEl = $('score'), warnEl = $('warnings'), zoomEl = $('zoom');

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const EDITS = new Set<ToWorker['type']>(['setInstruments', 'change', 'undo', 'paste', 'bar', 'nudge', 'copy', 'enter', 'lyric', 'text']);
const send = (m: ToWorker, transfer: Transferable[] = []) => { worker.postMessage(m, transfer); if (EDITS.has(m.type)) working(); };

// ---- an edit that takes longer than half a second says so, until it is done ----
const WORKING = 'Working...';
let workNo = 0, workTimer: ReturnType<typeof setTimeout> | null = null;
function working() {
  worker.postMessage({ type: 'working', n: ++workNo } satisfies ToWorker);
  workTimer ??= setTimeout(() => toast(WORKING, false, true), 500);
}
function worked(n: number) {
  if (n !== workNo) return;                        // there is another one behind it
  if (workTimer) clearTimeout(workTimer);
  workTimer = null;
  if ($('toast').textContent === WORKING) $('toast').hidden = true;
}
// What the user reads is a few words; the details go to the console.
let statusTimer: ReturnType<typeof setTimeout> | null = null;
const setStatus = (t: string) => { if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; } statusEl.textContent = t; statusEl.classList.toggle('idle', t === 'Ready' || (t === 'Loading' && !pending)); showSave(); };
/** Beside the title: whether it can be edited, and whether what was edited is on the server. */
function showSave() {
  const s = liveStatus, unsent = s?.pending ? `, ${s.pending} not sent` : '';
  $('save').textContent = !s || (s.role === 'view' && s.state === 'online' && !s.pending) ? (title && statusEl.textContent === title ? '(View Only)' : '')
    : s.state === 'online' ? (s.pending ? 'Saving...' : 'Saved') : s.state === 'offline' ? `Offline${unsent}` : s.state === 'connecting' ? `Connecting...${unsent}` : 'Stopped';
  $('save').classList.toggle('bad', !!s && s.state !== 'online');
}
/** Shown for a while, then the score's title again. */
/** In a text field: the keys aren't for the score. */
const typing = (e: Event) => e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
function say(text: string) { setStatus(text); statusTimer = setTimeout(() => setStatus(title), 8000); }

// ---- fonts: never block drawing; redraw pages when a font arrives ----
const fontsLoaded = new Set<string>();   // lower-case family names with at least one loaded face
const warned = new Set<string>();
function warn(msg: string, detail: string) {
  console.warn(detail);
  if (warned.has(msg)) return;
  warned.add(msg);
  const li = document.createElement('li');
  li.textContent = msg;
  warnEl.appendChild(li);
  warnEl.style.display = 'block';
}

function loadFonts(files: FontFileInfo[]) {
  for (const f of files) {
    const url = f.path;   // engine MEMFS path /res/... is also the URL
    const face = new FontFace(f.family, `url("${url}")`, {
      weight: f.bold ? '700' : '400', style: f.italic ? 'italic' : 'normal',
    });
    face.load().then(() => {
      document.fonts.add(face);
      fontsLoaded.add(f.family.toLowerCase());
      redrawUsing(f.family);
    }, (e) => warn('A font is missing', `font failed: ${f.family}${f.bold ? ' bold' : ''}${f.italic ? ' italic' : ''} (${url}): ${e}`));
  }
}

// ---- pages, or the continuous view: one line drawn in strips that lie side by side without a gap ----
// The worker's places in it are all on page 0, which begins where the first strip does.
const STRIP = 10000;                   // in engraving units, as in engine/src/session.cpp
let lineView: LineSize | null = null;
interface Entry {
  i: number; canvas: HTMLCanvasElement;
  visible: boolean; requested: boolean; drawn: boolean;
  stale: boolean;           // the score changed since `data`; keep showing it until the new page is in
  data?: PageData; families?: Set<string>;
}
let entries: Entry[] = [];
let gen = 0;
let zoom = 1;
let pageInches: [number, number] = [8.27, 11.69];
let title = '';
const renderMs: number[] = [];
const CSS_PX_PER_INCH = 96;

const observer = new IntersectionObserver((list) => {
  for (const o of list) {
    const e = entries[Number((o.target as HTMLElement).dataset.i)];
    if (!e) continue;
    e.visible = o.isIntersecting;
    if (e.visible) ensurePage(e);
  }
}, { root: scoreEl, rootMargin: '800px' });

/** Where a strip begins and ends, in whole pixels of the screen, so that the next one fits without a seam. */
function stripAt(i: number): [number, number] {
  const k = unitPx() * (window.devicePixelRatio || 1);
  return [Math.round(i * STRIP * k), Math.round(Math.min((i + 1) * STRIP, lineView!.width) * k)];
}
function cssSize(e: Entry): [number, number] {
  if (lineView) { const [from, to] = stripAt(e.i); return [Math.max(1, to - from) / (window.devicePixelRatio || 1), lineView.height * unitPx()]; }
  const [w, h] = e.data ? [e.data.width / 1200, e.data.height / 1200] : pageInches;
  return [w * CSS_PX_PER_INCH * zoom, h * CSS_PX_PER_INCH * zoom];
}

function sizeCanvas(e: Entry) {
  const [w, h] = cssSize(e);
  e.canvas.style.width = `${w}px`;
  e.canvas.style.height = `${h}px`;
}

function ensurePage(e: Entry) {
  if (e.data && !e.drawn) draw(e);
  if (e.data && !e.stale) return;
  if (!e.requested) {
    e.stale = false; e.requested = true; send({ type: 'page', i: e.i, gen });
  }
}

function draw(e: Entry) {
  if (!e.data) return;
  const t = performance.now();
  const dpr = window.devicePixelRatio || 1;
  sizeCanvas(e);
  const [w, h] = cssSize(e);
  e.canvas.width = Math.max(1, Math.round(w * dpr));
  e.canvas.height = Math.max(1, Math.round(h * dpr));
  const ctx = e.canvas.getContext('2d');
  if (!ctx) return;
  const skipped = new Set<string>();
  // canvas px per engraving unit
  drawPage(ctx, e.data, lineView ? unitPx() * dpr : (w * dpr) / e.data.width, { onSkip: (s) => skipped.add(s), left: lineView ? stripAt(e.i)[0] : 0 });
  for (const s of skipped) console.info(`page ${e.i + 1}: skipped ${s}`);
  e.drawn = true;
  const ms = performance.now() - t;
  console.debug(`page ${e.i + 1}: engine ${(e.data as PageData & { _ms?: number })._ms?.toFixed(0) ?? '?'} ms, draw ${ms.toFixed(0)} ms`);
}

function familiesOf(data: PageData): Set<string> {
  const s = new Set<string>();
  for (const st of Object.values(data.draw.states)) if (st.font.family) s.add(st.font.family.toLowerCase());
  return s;
}

function redrawUsing(family: string) {
  const fam = family.toLowerCase();
  for (const e of entries) if (e.data && e.drawn && e.families?.has(fam)) draw(e);
}

/** After a change of the layout: everything that lies on the pages. */
function redrawMarks() { const n = note, r = range; showCursor(false); showNote(n, several); if (r) showRange(r); showPlace(place, false); placeLyric(false); showText(textNow); showSign(signNow); placeBox(); showOthers(); comments.place(); }
function setZoom(z: number) {
  zoom = Math.min(4, Math.max(0.25, z));
  requestAnimationFrame(redrawMarks);
  zoomEl.textContent = `${Math.round(zoom * 100)}%`;
  for (const e of entries) {
    sizeCanvas(e);
    if (e.visible) draw(e);
    else if (e.drawn) { e.drawn = false; e.canvas.width = e.canvas.height = 1; }   // free backing store
  }
}
// How a score opens: at 150%, or smaller if the page wouldn't fit the window's width, or the line its height (but not below 100%).
function firstZoom(): number {
  if (lineView) return Math.max(1, Math.min(1.5, (scoreEl.offsetHeight - 40) / (lineView.height * CSS_PX_PER_INCH / 1200)));      // all of its height; 40: the edges and the scroll bar
  const v = view(), avail = Math.max(200, v.right - v.left - 48);
  return Math.min(1.5, avail / (pageInches[0] * CSS_PX_PER_INCH));
}

// Browser zoom (Ctrl +/-) or moving to another monitor changes devicePixelRatio: redraw so the
// backing store matches the new density instead of being stretched.
function watchDpr() {
  const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  mq.addEventListener('change', () => { setZoom(zoom); watchDpr(); }, { once: true });
}
watchDpr();

$('zoom-in').onclick = () => keepPlace(() => setZoom(zoom * 1.25));
$('zoom-out').onclick = () => keepPlace(() => setZoom(zoom / 1.25));
// Ctrl+wheel, and pinching, which browsers report as that: the score, not the whole window. Around the mouse, or the middle if it is elsewhere.
let zoomBy = 1, zoomAt: { x: number; y: number } | undefined;
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (!entries.length || !e.deltaY) return;
  const d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 100 : 1);
  if (zoomBy === 1) requestAnimationFrame(() => { const by = zoomBy; zoomBy = 1; keepPlace(() => setZoom(zoom * by), zoomAt); });      // several come between two pictures
  zoomBy *= Math.exp(-Math.max(-150, Math.min(150, d)) * (Math.abs(d) < 40 ? 0.01 : 0.002));           // pinching gives small steps
  zoomAt = e.target instanceof Node && scoreEl.contains(e.target) ? { x: e.clientX, y: e.clientY } : undefined;
}, { passive: false, capture: true });
$('view-mode').onclick = () => menuOf($('view-mode'), [
  { text: 'Page view', on: !lineView, run: () => { if (lineView) $('line').click(); } }, { text: 'Continuous view', on: !!lineView, run: () => { if (!lineView) $('line').click(); } }, null,
  { text: 'Pages side by side', on: sideways && !lineView, off: !!lineView, run: () => $('sideways').click() }]);
zoomEl.onclick = () => {
  const v = view(), w = v.right - v.left - 48, h = v.bottom - v.top - 24, page = entries.find((e) => e.data)?.data;
  const [pw, ph] = (page ? [page.width / 1200, page.height / 1200] : pageInches).map((x) => x * CSS_PX_PER_INCH) as [number, number];
  const to = (text: string, z: number, off = false) => ({ text, on: !off && Math.abs(z - zoom) < 0.005, off, run: () => keepPlace(() => setZoom(z)) });
  menuOf(zoomEl, [...[25, 50, 75, 100, 150, 200, 400].map((p) => to(`${p}%`, p / 100)), null, to('Page width', w / pw, !!lineView), to('Whole page', Math.min(w / pw, h / ph), !!lineView)]);
};

/** The part of the window that shows the score. */
function view() {
  const r = scoreEl.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.left + scoreEl.clientWidth, bottom: r.top + scoreEl.clientHeight };
}
/** Scrolls what is at this place of the window into view, if it isn't: a third from the top, and with its whole page if that fits. */
function reveal(x: number, y: number, w: number, h: number, margin: number, page?: HTMLElement) {
  const v = view();
  let dx = 0, dy = 0;
  if (y < v.top + 8 || y + h > v.bottom - 8) dy = y - v.top - Math.max(margin, (v.bottom - v.top - h) / 3);
  if (x < v.left + 8 || x + w > v.right - 8) {
    page ??= entries.map((e) => e.canvas).find((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; });
    const p = lineView ? undefined : page?.getBoundingClientRect();
    dx = p && p.width <= v.right - v.left ? p.left - v.left - (v.right - v.left - p.width) / 2 : x - v.left - (v.right - v.left) / 5;
  }
  if (dx || dy) scoreEl.scrollBy(dx, dy);
}

/** Runs a change of the layout, with the same spot of the score in the middle of the window after it. */
function keepPlace(change: () => void, at?: { x: number; y: number }) {
  const v = view(), { x, y } = at ?? { x: (v.left + v.right) / 2, y: (v.top + v.bottom) / 2 };
  const far = (c: HTMLElement) => { const r = c.getBoundingClientRect(); return Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom)); };
  const page = entries.length ? entries.map((e) => e.canvas).reduce((a, b) => (far(b) < far(a) ? b : a)) : null;
  const part = (at: number, from: number, size: number) => Math.min(1, Math.max(0, (at - from) / size));
  const r = page?.getBoundingClientRect(), fx = r ? part(x, r.left, r.width) : 0, fy = r ? part(y, r.top, r.height) : 0;
  change();
  if (!page) return;
  const n = page.getBoundingClientRect();
  scoreEl.scrollBy(n.left + fx * n.width - x, n.top + fy * n.height - y);
}

// ---- pages below each other or side by side; kept in this browser ----
const DIRECTION = 'pages';
let sideways = false;
try { sideways = localStorage.getItem(DIRECTION) === 'sideways'; } catch { /* no storage: below each other */ }
function setSideways(on: boolean) {
  sideways = on;
  showDirection();
}
function showDirection() {
  document.body.classList.toggle('sideways', sideways || !!lineView);
  document.body.classList.toggle('line', !!lineView);
  $('sideways').setAttribute('aria-pressed', String(sideways));
  $('sideways').toggleAttribute('disabled', !!lineView);
  $('line').setAttribute('aria-pressed', String(!!lineView));
  const b = $('view-mode');
  b.dataset.icon = lineView ? '\uEF1C' : '\uEF1B';
  b.textContent = lineView ? 'Continuous view' : 'Page view';
}
setSideways(sideways);
$('sideways').onclick = () => {
  keepPlace(() => setSideways(!sideways));
  requestAnimationFrame(redrawMarks);
  try { localStorage.setItem(DIRECTION, sideways ? 'sideways' : 'down'); } catch { /* only for this visit */ }
};
// The continuous view: for this browser only, whatever score it is.
const VIEW = 'view';
let lineAsked = false;
try { lineAsked = localStorage.getItem(VIEW) === 'line'; } catch { /* pages */ }
if (lineAsked) send({ type: 'view', line: true });
let viewAt = { x: 0, y: 0 };            // in the window: what was here before stays here
$('line').onclick = () => {
  lineAsked = !lineAsked;
  try { localStorage.setItem(VIEW, lineAsked ? 'line' : 'pages'); } catch { /* only for this visit */ }
  const v = view(), k = unitPx();
  viewAt = { x: (v.left + v.right) / 2, y: (v.top + v.bottom) / 2 };
  for (const el of [note ? noteEl : null, rangeEls[0]]) {       // or what is selected, if it is in view
    const r = el?.getBoundingClientRect(), x = r ? r.left + Math.min(r.width, 40) / 2 : 0, y = r ? r.top + Math.min(r.height, 40) / 2 : 0;
    if (r && x > v.left && x < v.right && y > v.top && y < v.bottom) { viewAt = { x, y }; break; }
  }
  const far = (e: Entry) => { const r = e.canvas.getBoundingClientRect(); return Math.hypot(Math.max(r.left - viewAt.x, 0, viewAt.x - r.right), Math.max(r.top - viewAt.y, 0, viewAt.y - r.bottom)); };
  const e = lineView ? entries[0] : entries.length ? entries.reduce((a, b) => (far(b) < far(a) ? b : a)) : undefined, r = e?.canvas.getBoundingClientRect();
  send({ type: 'view', line: lineAsked, ...(e && r ? { at: { page: e.i, x: (viewAt.x - r.left) / k, y: (viewAt.y - r.top) / k } } : {}) });
};
let otherZoom: number | null = null;     // of the view that isn't shown
/** Another view, or the line got longer. */
function setLine(to: LineSize | null) {
  const other = !lineView !== !to;
  if (!other && lineView?.width === to?.width && lineView?.height === to?.height) return;
  lineView = to;
  if (other) {
    const back = otherZoom ?? firstZoom();         // pages and the line each keep their own
    otherZoom = zoom; zoom = back;
    zoomEl.textContent = `${Math.round(zoom * 100)}%`;
    showDirection();
    for (const e of entries) { e.data = undefined; e.drawn = false; e.canvas.width = e.canvas.height = 1; }
  }
  for (const e of entries) sizeCanvas(e);
}
const scrollsDown = () => scoreEl.scrollHeight > scoreEl.clientHeight + 1;
// In the continuous view the wheel goes along the line, and with Shift up and down. Side by side it goes sideways if there is nothing to scroll down to.
scoreEl.addEventListener('wheel', (e) => {
  if (e.ctrlKey) return;
  const d = lineView && e.shiftKey ? e.deltaY || e.deltaX : e.deltaY;             // with Shift, some systems give it as deltaX
  if (!d || (!e.shiftKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) || !(lineView || (sideways && !e.shiftKey && !scrollsDown()))) return;
  e.preventDefault();
  const by = d * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? scoreEl.clientWidth : 1);
  if (lineView && e.shiftKey) scoreEl.scrollBy(0, by); else scoreEl.scrollBy(by, 0);
}, { passive: false });

function buildPages(info: LoadInfo) {
  observer.disconnect();
  showNote(null);
  pagesEl.replaceChildren(cursorEl, noteEl, placeEl, lyricEl, textMark, textBox);
  showText(null); showSign(null); hideBox();
  document.title = info.title ? `${info.title} - notation device` : 'notation device';
  entries = [];
  if (info.pageSizeInches && !lineView) pageInches = info.pageSizeInches;       // in the line: the size of all of it
  zoom = firstZoom(); otherZoom = null;
  zoomEl.textContent = `${Math.round(zoom * 100)}%`;
  addPages(info.pages);
}

function addPages(count: number) {
  for (let i = entries.length; i < count; i++) {
    const canvas = document.createElement('canvas');
    canvas.dataset.i = String(i);
    canvas.width = canvas.height = 1;
    const e: Entry = { i, canvas, visible: false, requested: false, drawn: false, stale: false };
    sizeCanvas(e);
    entries.push(e);
    pagesEl.appendChild(canvas);
    observer.observe(canvas);
  }
}

/** The score changed: fetch the visible pages again, the others when they come into view. */
function pagesChanged(count: number) {
  for (const e of entries.splice(count)) { observer.unobserve(e.canvas); e.canvas.remove(); }
  for (const e of entries) {
    e.stale = true;
    if (e.visible) ensurePage(e);
  }
  addPages(count);
  showOthers();
  comments.place();
}

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case 'status': setStatus(m.text); break;
    case 'ready':
      console.info(`engine ready (${m.initMs.toFixed(0)} ms), ${m.fonts.length} font files`);
      setStatus('Ready');
      loadFonts(m.fonts);
      engineReady = true;
      $('new').toggleAttribute('disabled', false);
      if (pending) { openFile(pending); pending = null; } else joinFromUrl();
      break;
    case 'opened':
      gen = m.gen;
      title = m.info.title ?? '';
      console.info(`${m.info.pages} pages, loaded in ${m.loadMs.toFixed(0)} ms`);
      setStatus(title);
      openMix(m.mixer);
      lineView = m.line; showDirection();
      buildPages(m.info);
      timeline = m.timeline; spans = m.spans;
      playing = false; waiting = false; audioStale = false; hitReq++; showPlayButton();
      startTick = null; speed = 1; showSpeed(1);
      $('share').toggleAttribute('disabled', false);
      if (fromFile && me) $('share').click();             // online at once, so that it is saved and can be edited
      fromFile = false;
      $('download').toggleAttribute('disabled', false);
      audio.forget();
      if (audioStarted) tracksSoon();               // tracks of the new score (the engine drops the old ones)
      $('play').toggleAttribute('disabled', !timeline); $('stop').toggleAttribute('disabled', !timeline);
      showPlayButton();
      setPositionMs(0);
      scoreEl.scrollTo(0, 0);
      break;
    case 'page': {
      if (m.gen !== gen) break;
      const e = entries[m.i];
      if (!e) break;
      e.requested = false;
      e.data = m.data;
      e.drawn = false;
      (e.data as PageData & { _ms?: number })._ms = m.ms;
      e.families = familiesOf(m.data);
      renderMs[m.i] = m.ms;
      if (e.visible) draw(e); else sizeCanvas(e);
      if (e.stale && e.visible) ensurePage(e);     // changed again meanwhile
      break;
    }
    case 'same': {
      const e = m.gen === gen ? entries[m.i] : undefined;
      if (!e) break;
      e.requested = false;
      if (e.stale && e.visible) ensurePage(e);
      break;
    }
    case 'changed':
      if (m.gen !== gen) break;
      setLine(m.line);
      pagesChanged(m.pages);
      if (!m.layoutOnly) audioStale = true;
      if (m.at) {
        const r = entries[m.at.page]?.canvas.getBoundingClientRect(), k = unitPx(), v = view();
        if (r) scoreEl.scrollBy(r.left + m.at.x * k - (lineView || sideways ? viewAt.x : v.left + (v.right - v.left) / 2), r.top + m.at.y * k - viewAt.y);
      }
      break;
    case 'timing':
      if (m.gen !== gen) break;
      timeline = m.timeline; spans = m.spans;
      if (m.speed !== speed) { newSpeed(m.speed, !!m.fresh); break; }
      if (!playing) setPositionMs(startTick === null ? posMs : msOfTick(startTick));
      break;
    case 'text':
      if (m.seq !== undefined) { if (m.seq === textSeq) showBox(m.text); break; }
      showText(m.text);
      if (m.text?.bar && m.picked) startAt(m.text.tick, true);
      break;
    case 'sign':
      if (m.sign) showSign(m.sign); else { showSign(null); showNote(null); }
      if (m.sign && m.picked) startAt(m.sign.tick, true);
      break;
    case 'note': {
      if (m.note && deselecting) { noteReplies++; break; }
      if (!m.note && m.picked) deselecting = false;
      showText(null);
      const was = note;
      showNote(m.note);
      if (m.note && (m.picked || m.note.id !== was?.id || m.note.tick !== was.tick)) startAt(m.note.tick, m.picked);
      else if (!m.note && m.picked && entryOn && place) startAt(place.tick, true);       // an empty spot while writing: where the cursor went
      if (m.follow && m.note) scrollTo(noteEl); noteReplies++; break;
    }
    case 'several': {
      showText(null);
      const last = m.notes.at(-1)!;
      showNote(last, m.notes);
      if (m.picked) startAt(last.tick, true);
      noteReplies++;
      break;
    }
    case 'range':
      if (m.range) showText(null);
      if (m.range && (m.picked || range?.tick !== m.range.tick)) startAt(m.range.tick);       // also when only its end moved, as on desktop
      showNote(null);
      showRange(m.range);
      if (m.follow && m.range) { const el = rangeEls[m.range.tick < rangeTick ? 0 : rangeEls.length - 1]; if (el) scrollTo(el); }
      if (m.range) rangeTick = m.range.tick;
      noteReplies++;
      break;
    case 'worked': worked(m.n); break;
    case 'symbols': if (m.req === symbolReq) palette.show(m.info); break;
    case 'context': if (m.on) contextMenu(m.on); break;
    case 'lyric': if (m.seq === lyricSeq) showLyric(m.lyric); break;
    case 'copied':
      toClipboard(m.data);
      say(m.cut ? 'Cut' : 'Copied');
      break;
    case 'lost':
      lost = m;
      $('lost-what').textContent = m.what.replace(/,.*/, '');
      if (!lostEl.open) lostEl.showModal();
      break;
    case 'length':
      if (m.req !== entryReq || lengthSet) break;
      lengthNo = LENGTHS.indexOf(m.base); dots = m.dots; lengthSet = true;
      showLength();
      break;
    case 'live': showLive(m.status); break;
    case 'comments': comments.set(m.list); break;
    case 'commentAt': comments.begin(m.at, m.label); break;
    case 'others': others = m.others; showOthers(); break;
    case 'history': $('undo').toggleAttribute('disabled', !m.undo); $('redo').toggleAttribute('disabled', !m.redo); break;
    case 'entry':
      if (m.req !== entryReq) break;                // from before the last switch
      entryOn = m.on;
      rangeToMix();
      showDrums(m.on ? m.drums ?? (m.place ? null : drums) : null);
      showPlace(m.place, m.follow);
      break;
    case 'notice': if (m.refused) toast(m.text, true); else say(m.text); break;
    case 'instruments': newScore.fill(m.list); break;
    case 'parts': newScore.change(m.list); break;
    case 'newParts': if (audioStarted && !playing) tracksSoon(); break;      // so that the mixer shows them
    case 'shared': {
      if (m.no !== undefined && m.no !== opens) break;     // another file was opened meanwhile; that one is in the list
      const url = new URL(location.href);
      url.searchParams.set('score', m.id);
      keepMix(m.id);
      history.pushState(null, '', url);
      joinFromUrl();
      break;
    }
    case 'hit': {
      if (m.gen !== gen || m.req !== hitReq || !m.hit || !timeline) break;
      startAt(m.onNote ? m.hit.tick : m.hit.measureTick, true);      // an empty spot stands for its bar
      break;
    }
    case 'file': void saveFile(m.bytes, saveTo.shift() ?? null); break;
    case 'audio': audio.handle(m.ev); break;
    case 'error':
      $('share').toggleAttribute('disabled', !liveOn && !timeline);
      console.warn(`engine: ${m.message}`);
      if (m.message.startsWith('sharing') && me) toast('Not saved. Click Share to try again', true);
      setStatus(/reload the page/.test(m.message) ? 'Error, reload the page' : m.message.startsWith('load:') ? 'Can\'t open this file' : m.message.startsWith('sharing') ? 'Not saved' : 'Error');
      break;
  }
};
worker.onerror = (e) => warn('Error, reload the page', `worker error: ${e.message}`);

// ---- opening files ----
let pending: File | null = null;
let engineReady = false;
let opens = 0;                         // files opened so far
let fromFile = false;                  // what is being opened is a file of one's own, which isn't on the server

async function openFile(f: File) {
  if (!engineReady) { pending = f; setStatus('Loading'); return; }
  if (liveStatus?.pending) return toast('Not everything is saved yet', true);     // those edits are only in this window
  if (sameName.open) return;
  let name = f.name.replace(/\.mscz$/i, '').trim();
  const { saved, free } = await nameFor(name);
  if (saved) {
    const what = await askSameName(saved.title);
    if (what === 'saved') return openShared(saved.id);
    if (what !== 'copy') return;
    name = free;
  }
  setStatus('Opening');
  const bytes = await f.arrayBuffer();
  renderMs.length = 0;
  fromFile = true; opens++;
  leaveShared();     // a file from disk is a score of its own, not the shared one
  send({ type: 'open', bytes, name }, [bytes]);
}
const sameName = $<HTMLDialogElement>('same-name');
function askSameName(title: string): Promise<string> {
  $('same-title').textContent = `You already have "${title}"`;
  sameName.returnValue = '';
  sameName.showModal();
  return new Promise((ok) => { sameName.onclose = () => ok(sameName.returnValue); });
}

function leaveShared() {
  if (!liveOn) return;
  const url = new URL(location.href);
  url.searchParams.delete('score');
  history.pushState(null, '', url);
  showLive(null);
}

const newEl = $<HTMLDialogElement>('new-score');
const newScore = makeNewScore(newEl, () => send({ type: 'instruments' }), async (score) => {
  if (liveStatus?.pending) return toast('Not everything is saved yet', true);
  const { free } = await nameFor(score.title || 'Untitled score');
  fromFile = false;
  setStatus('Creating');
  renderMs.length = 0;
  leaveShared();
  send({ type: 'create', score, name: free });
}, (change) => send({ type: 'setInstruments', change }));
$('instruments').onclick = () => send({ type: 'parts' });
$('new').onclick = () => newScore.open();

$<HTMLInputElement>('file').onchange = (ev) => {
  const input = ev.target as HTMLInputElement, f = input.files?.[0];
  input.value = '';                    // or the same file can't be chosen again
  if (f) void openFile(f);
};
for (const t of ['dragenter', 'dragover']) {
  window.addEventListener(t, (e) => { e.preventDefault(); document.body.classList.add('drag'); });
}
window.addEventListener('dragleave', () => document.body.classList.remove('drag'));
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drag');
  const f = e.dataTransfer?.files[0];
  if (f) void openFile(f);
});


// ---- audio: SoundFont + engine start on the first play; tracks are rebuilt for every score ----
let audio = new AudioController((m, t) => send(m, t ?? []));
/** Only while Play waits for it: sounds also load by themselves, for the notes one selects. */
let loadingShown = false;
function showLoading(text: string | null) {
  if (text && waiting && !soundLoaded()) { loadingShown = true; setStatus(text); }
  else if (!text && loadingShown) { loadingShown = false; setStatus(title); }
}
function wireAudio(a: AudioController) {
  a.onState = (s, detail) => {
    if (s === 'loading') showLoading('Loading sound');
    else if (s === 'failed') { const asked = waiting || playing; setPlaying(false); console.warn(`sound: ${detail}`); if (asked) say('Sound failed to load'); }     // Play tries again
    else if (s === 'ready') showLoading(null);
  };
  a.onProgress = (loaded, total) => showLoading(`Loading sound ${Math.round(100 * loaded / total)}%`);
  a.onPrepared = (p) => {
    console.info(`sound ready: ${p.tracks.length} tracks, ${p.stats.notes} notes`);
    showLoading(null);
    showMixer();
    sendMix();                                    // solo also silences tracks that no setting mentions
    engageAudio();
  };
  a.onSounds = () => { stripKeys = ''; showMixer(); };
  a.onStatus = (st) => {
    // the engine stopped or paused by itself (end of the score and its tail): the transport follows. A Paused/Stopped
    // that is only the echo of our own pause/stop arrives with a position before the end and is ignored.
    if (playing && st !== 2 && audio.pos.ms >= (timeline?.totalMs ?? Infinity)) { setPlaying(false); setPositionMs(timeline?.totalMs ?? 0); }
  };
}
wireAudio(audio);

/** Tracks for the score that was just opened. They take the engine 0.4 s, so its first pages come first, unless Play waits. */
let tracksTimer: ReturnType<typeof setTimeout> | null = null;
function tracksSoon() {
  if (tracksTimer) clearTimeout(tracksTimer);
  tracksTimer = setTimeout(() => { tracksTimer = null; audioStale = false; void prepareAudio(); }, waiting ? 0 : 1000);
}
function prepareAudio() { return audio.prepare(gen).catch((e) => console.warn('[audio] prepare', e)); }
let audioStarted = false;  // tracks can be made
async function startAudio() {
  audioStarted = false;
  try {
    await audio.start();
    audioStarted = true;
    if (timeline) tracksSoon();
  } catch (e) {
    console.warn('[audio] start failed', e);
  }
}

// ---- transport: cursor overlay, play, click-to-play ----
// The only clock is the audio engine's reported position; nothing plays without sound.
const cursorEl = document.createElement('div');
cursorEl.id = 'cursor'; cursorEl.className = 'off';
pagesEl.appendChild(cursorEl);
const posEl = $('pos');
let timeline: Timeline | null = null;
let spans: CursorSpan[] = [];
let posMs = 0;
let playing = false;
let hitReq = 0;
let lastSystemKey = '';
let cursorInside = false;  // the playback cursor was in the window, seen sideways
let audioStale = false;    // edited since the tracks were made
let waiting = false;       // Play was pressed, the sound isn't ready yet

/** Engraving units -> CSS px at the current zoom. */
const unitPx = () => (CSS_PX_PER_INCH / 1200) * zoom;

/** Moves the overlay to the cursor of the current position; `follow` scrolls it into view. While playing, so does each new system,
 *  except the one that was just clicked (`clicked`): that spot is in view, and the page must not jump. */
function showCursor(follow: boolean, clicked = false) {
  const c = cursorAtMs(spans, posMs);
  const canvas = c ? entries[c.page]?.canvas : undefined;
  if (!c || !canvas) { cursorEl.style.display = 'none'; return; }
  const k = unitPx();
  const top = canvas.offsetTop + c.y * k, h = c.h * k;
  cursorEl.style.display = 'block';
  cursorEl.style.left = `${canvas.offsetLeft + c.x * k}px`;
  cursorEl.style.top = `${top}px`;
  cursorEl.style.width = `${Math.max(2, c.w * k)}px`;
  cursorEl.style.height = `${h}px`;
  const key = `${c.page}:${Math.round(c.y)}`;
  const r = cursorEl.getBoundingClientRect(), v = view();
  const inside = r.left >= v.left && r.right <= v.right;
  // on a page wider than the window also when the cursor runs out of it, but not after the user scrolled it out
  const scroll = follow || (playing && !clicked && (key !== lastSystemKey || (cursorInside && !inside)));
  lastSystemKey = key;
  if (scroll) reveal(r.left, r.top, r.width, r.height, 24, canvas);
  cursorInside = scroll || inside;
}

function setPositionMs(ms: number, follow = false, clicked = false) {
  const total = timeline?.totalMs ?? 0;
  posMs = Math.min(Math.max(0, ms), total);
  showCursor(follow, clicked);
  posEl.textContent = timeline ? `${mmss(posMs)} / ${mmss(total)}` : '';
  showTempo();
}

/** Playback starts where the last thing was selected. By tick, as an edit can move that place. Null: wherever it was paused or stopped. */
let startTick: number | null = null;
/** Of the first time it is played. */
function msOfTick(tick: number): number {
  const list = timeline?.entries ?? [];
  const i = list.findIndex((e, k) => e.tick <= tick && tick < (k + 1 < list.length ? e.tick + list[k + 1]!.utick - e.utick : Infinity));
  return i < 0 || !timeline ? 0 : msAtUtick(spans, timeline, list[i]!.utick + tick - list[i]!.tick);
}
/** `picked`: also while playing. What is typed or changed doesn't make the music jump. */
function startAt(tick: number, picked = false) {
  if (!timeline || (playing && !picked)) return;
  userSeek(msOfTick(tick), false);
  if (!playing) startTick = tick;
}

/** The user moves the playhead (click, stop): the cursor and, when there is sound, the engine. */
function userSeek(ms: number, follow = true) {
  startTick = null;
  setPositionMs(ms, follow, !follow);
  if (playing && audio.isReady) audio.seek(posMs);      // otherwise Play does it: a seek cuts off the note that was just selected
}

function tick() {
  if (!playing) return;
  setPositionMs(audio.positionNow());      // the audio engine is the only clock
  requestAnimationFrame(tick);
}

/** Sound is ready: start it where the cursor is. The cursor moves once the engine says that it runs. */
function engageAudio() {
  if (!waiting || !audio.isReady) return;
  if (audioStale) { audioStale = false; void prepareAudio(); return; }     // edited since: comes back here when the tracks are made
  waiting = false;
  playing = true;
  startTick = null;                              // paused, it goes on from there
  audio.playFrom(posMs);
  showPlayButton();
  showCursor(true);
  requestAnimationFrame(tick);
}

/** Later waits are short (new notes after an edit) and not worth a word. */
const soundLoaded = () => audio.timings.preparedMs !== undefined;
/** As on desktop, only while it plays. But in a file of one's own nothing can be selected, so there it also marks where Play starts. */
const showOrHideCursor = () => cursorEl.classList.toggle('off', !playing && liveOn);
function showPlayButton() {
  showOrHideCursor();
  const loading = waiting && !soundLoaded();
  $('play').dataset.state = loading ? 'loading' : playing || waiting ? 'playing' : 'stopped';
  $('play').dataset.icon = playing || waiting ? '\uf44b' : '\uf446';
  $('play').setAttribute('aria-label', loading ? 'Loading sound' : playing || waiting ? 'Pause' : 'Play');
  $('play').title = loading ? 'Loading sound: starts when the sound is loaded; press to cancel' : 'Play / pause (space)';
}

/** Play never starts without sound: until it is loaded (or the tracks are made again after an edit) we wait. */
function setPlaying(p: boolean) {
  if (p === (playing || waiting) || (p && !timeline)) return;
  if (p) {
    audio.resume();
    if (timeline && posMs >= timeline.totalMs) setPositionMs(0, true);
    waiting = true;
    if (audio.state === 'failed') { audio = new AudioController((m, t) => send(m, t ?? [])); wireAudio(audio); }     // try again
    if (audio.state === 'off') { audioStale = false; void startAudio(); }
    else engageAudio();
  } else {
    waiting = false;
    showLoading(null);
    if (playing) { playing = false; audio.pause(); }
  }
  showPlayButton();
}
$('play').onclick = () => setPlaying(!playing && !waiting);
// ---- speed and metronome: only here. The speed goes back to 100% with every score, the metronome is kept in this browser ----
let speed = 1, speedTimer: ReturnType<typeof setTimeout> | null = null;
const speedEl = $<HTMLInputElement>('speed'), tempoEl = $('tempo');
function showSpeed(s: number) {
  speedEl.value = String(Math.round(s * 100));
  $('speed-reset').textContent = `${Math.round(s * 100)}%`;
  $('speed-reset').toggleAttribute('disabled', s === 1);
  showTempo();
}
/** As on desktop: quarters a minute where playback is, at the chosen speed. */
function showTempo() {
  const bpm = timeline?.tempos.filter((t) => t[0] <= posMs + 1).at(-1)?.[1] ?? timeline?.tempos[0]?.[1];
  const text = bpm ? `= ${Math.round(bpm * Number(speedEl.value) / 100)}` : '';
  if (tempoEl.textContent !== text) tempoEl.textContent = text;
}
const speedPopup = $('speed-popup');
function openSpeed(yes: boolean) {
  if (yes === !speedPopup.hidden) return;
  speedPopup.hidden = !yes;
  tempoEl.setAttribute('aria-expanded', String(yes));
  if (!yes) return;
  const r = tempoEl.getBoundingClientRect();
  speedPopup.style.top = `${r.bottom + 4}px`;
  speedPopup.style.left = `${Math.max(4, Math.min(r.left, document.documentElement.clientWidth - speedPopup.offsetWidth - 4))}px`;
}
tempoEl.onclick = () => openSpeed(speedPopup.hidden);
document.addEventListener('pointerdown', (e) => { if (e.target instanceof Node && !speedPopup.contains(e.target) && !tempoEl.contains(e.target)) openSpeed(false); }, { capture: true });
window.addEventListener('keydown', (e) => { if (e.key !== 'Escape' || speedPopup.hidden) return; openSpeed(false); e.preventDefault(); e.stopImmediatePropagation(); }, { capture: true });
function setSpeed(s: number) {
  showSpeed(s);
  if (speedTimer) clearTimeout(speedTimer);
  speedTimer = setTimeout(() => { speedTimer = null; if (timeline) send({ type: 'speed', speed: s }); }, 100);      // while the slider moves
}
/** The times are now those of another speed: the same place in the music, and tracks made again. */
function newSpeed(s: number, fresh: boolean) {
  if (fresh) {                                       // the engine has gone on by itself
    const at = posMs * speed / s, from = startTick;
    audio.rescale(speed / s);
    speed = s;
    audioStale = false;
    setPositionMs(playing ? audio.positionNow() : at);
    startTick = from;
    return;
  }
  const on = playing || waiting, at = (playing ? audio.positionNow() : posMs) * speed / s, from = startTick;
  setPlaying(false);
  speed = s;
  audioStale = true;
  setPositionMs(at);
  if (on) setPlaying(true); else startTick = from;
}
speedEl.oninput = () => setSpeed(Number(speedEl.value) / 100);
speedEl.onchange = () => speedEl.blur();                             // keys belong to the score again
$('speed-reset').onclick = () => setSpeed(1);
const METRONOME = 'metronome';
let metronome = false;
try { metronome = localStorage.getItem(METRONOME) === 'on'; } catch { /* no storage: off */ }
function setMetronome(on: boolean) {
  metronome = on;
  $('metronome').setAttribute('aria-pressed', String(on));
  send({ type: 'metronome', on });
}
$('metronome').onclick = () => {
  setMetronome(!metronome);
  try { localStorage.setItem(METRONOME, metronome ? 'on' : 'off'); } catch { /* only for this visit */ }
};
// ---- mixer: starts as saved in the score (desktop's mixer); what is changed here is only for this browser, per shared score ----
/** `sound`: a preset as "bank/program", '' = the instrument's own. */
interface Strip { db?: number; mute?: boolean; solo?: boolean; sound?: string }
interface Mix { master?: number; tracks: Record<string, Strip> }
let fileMix: Mix = { tracks: {} }, ownMix: Mix = { tracks: {} };
const MIN_DB = -60, MAX_DB = 12;                       // as desktop's faders
const dbOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(MAX_DB, Math.max(MIN_DB, v)) : undefined);
const strip = (key: string): Required<Strip> => ({ db: 0, mute: false, solo: false, sound: '', ...fileMix.tracks[key], ...ownMix.tracks[key] });
const masterDb = () => ownMix.master ?? fileMix.master ?? 0;
const isMetronome = (key: string) => key.startsWith('999/');

/** Reads the levels out of audiosettings.json. */
function readMix(json: string): Mix {
  const mix: Mix = { tracks: {} };
  try {
    const j = JSON.parse(json || '{}') as { master?: { volumeDb?: number }; tracks?: { partId: unknown; instrumentId: unknown; in?: { resourceMeta?: { attributes?: Record<string, string> } }; out?: { volumeDb?: number }; soloMuteState?: { mute?: boolean; solo?: boolean } }[] };
    mix.master = dbOf(j.master?.volumeDb);
    for (const t of j.tracks ?? []) {
      const a = t.in?.resourceMeta?.attributes, preset = `${a?.presetBank}/${a?.presetProgram}`;       // other SoundFonts and Muse Sounds aren't here
      mix.tracks[`${t.partId}/${t.instrumentId}`] = { db: dbOf(t.out?.volumeDb) ?? 0, mute: !!t.soloMuteState?.mute, solo: !!t.soloMuteState?.solo,
        sound: a?.soundFontName === 'MS Basic' && /^\d+\/\d+$/.test(preset) ? preset : '' };
    }
  } catch (e) { console.warn('mixer settings of the score', e); }
  return mix;
}
const sharedId = () => new URLSearchParams(location.search).get('score');
const mixName = (id: string) => `mixer:${id}`;
function openMix(json: string) {
  fileMix = readMix(json);
  ownMix = { tracks: {} };
  try {
    const kept = sharedId() && localStorage.getItem(mixName(sharedId()!));
    if (kept) ownMix = { tracks: {}, ...JSON.parse(kept) as Partial<Mix> };
  } catch { /* as saved in the score */ }
  showMixer();
  sendMix();
}
function keepMix(id = sharedId()) {
  if (!id) return;
  const own = ownMix.master !== undefined || Object.keys(ownMix.tracks).length > 0;
  try { if (own) localStorage.setItem(mixName(id), JSON.stringify(ownMix)); else localStorage.removeItem(mixName(id)); } catch { /* only for this visit */ }
}
/** With a range selected only its parts play, as on desktop; whole parts, so both staves of a piano. */
const inRange = (t: AudioTrack) => !range || entryOn || t.metronome || (t.staff < range.staff + range.staves && t.staff + t.staves > range.staff);
let rangeStaves = '', lastMix: MixLevels | null = null;
/** The selection changed; called for every change, so wait until it is complete. */
function rangeToMix() {
  queueMicrotask(() => {
    const now = range && !entryOn ? `${range.staff}+${range.staves}` : '';
    if (now === rangeStaves) return;
    rangeStaves = now;
    sendMix();
  });
}
function sendMix() {
  const keys = new Set([...Object.keys(fileMix.tracks), ...Object.keys(ownMix.tracks), ...(audio.prepared?.tracks ?? []).map((t) => t.key)]);
  const here = audio.prepared ? new Set(audio.prepared.tracks.map((t) => t.key)) : keys;      // a solo of a part that is gone counts for nothing
  const solo = [...keys].some((k) => here.has(k) && !isMetronome(k) && strip(k).solo);
  const tracks: MixLevels['tracks'] = {};
  for (const k of keys) { const s = strip(k); tracks[k] = { db: s.db, muted: s.mute || (solo && !s.solo), sound: s.sound }; }
  for (const t of audio.prepared?.tracks ?? []) if (!inRange(t)) tracks[t.key]!.muted = true;
  lastMix = { master: masterDb(), tracks };
  audio.mix(lastMix);
  for (const row of stripsEl.querySelectorAll<HTMLElement>('.strip')) row.classList.toggle('quiet', !!tracks[row.dataset.key ?? '']?.muted);
}
/** One change by the user. */
function setStrip(key: string | null, change: Strip) {
  if (key === null) ownMix.master = change.db; else ownMix.tracks[key] = { ...ownMix.tracks[key], ...change };
  keepMix();
  showMixer();
  sendMix();
}
const mixerEl = $('mixer'), stripsEl = $('strips');
let stripKeys = '';
const dbText = (db: number) => (db <= MIN_DB ? 'off' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`);
function showMixer() {
  if (mixerEl.hidden) return;
  const tracks = audio.prepared?.tracks ?? [];
  if (audio.prepared || !stripKeys) {
    const keys = JSON.stringify(tracks.map((t) => [t.key, t.name]));
    if (keys !== stripKeys) { stripKeys = keys; buildStrips(tracks); }
  }
  for (const row of stripsEl.querySelectorAll<HTMLElement>('.strip')) {
    const key = row.dataset.key ?? null, s = key === null ? { db: masterDb(), mute: false, solo: false, sound: '' } : strip(key);
    row.querySelector('input')!.value = String(s.db);
    row.querySelector('output')!.textContent = dbText(s.db);
    const sound = row.querySelector<HTMLElement>('.sound');
    if (sound) sound.title = sound.firstElementChild!.textContent = soundName(s.sound);
    row.querySelector('.mute')?.setAttribute('aria-pressed', String(s.mute));
    row.querySelector('.solo')?.setAttribute('aria-pressed', String(s.solo));
  }
}
const soundName = (id: string) => (id ? audio.sounds.flatMap((g) => g.sounds).find((x) => x.id === id)?.name ?? 'Automatic' : 'Automatic');
/** What a part plays with: its instrument, or any sound there is, in desktop's groups. "Synth: Lead" is the list Lead in the list Synth. */
function soundItems(key: string): Items {
  const now = strip(key).sound, top: MenuItem[] = [];
  for (const g of audio.sounds) {
    let into = top;
    for (const text of g.name.split(': ')) {
      let i = into.find((x) => x.text === text);
      if (!i) into.push(i = { text, sub: [] });
      i.on ||= g.sounds.some((x) => x.id === now);
      into = i.sub as MenuItem[];
    }
    into.push(...g.sounds.map((x) => ({ text: x.name, on: x.id === now, run: () => setStrip(key, { sound: x.id }) })));
  }
  return [{ text: 'Automatic', on: soundName(now) === 'Automatic', run: () => setStrip(key, { sound: '' }) }, null, ...top];
}
function soundButton(key: string, label: string) {
  const b = document.createElement('button'), name = document.createElement('span');
  b.className = 'sound';
  b.setAttribute('aria-label', `Sound of ${label}`);
  b.setAttribute('aria-haspopup', 'menu');
  b.disabled = !audio.sounds.length;
  b.append(name);
  b.onclick = () => menuOf(b, soundItems(key));
  return b;
}
function buildStrips(tracks: AudioTrack[]) {
  stripsEl.replaceChildren(...[null, ...tracks].map((t) => {
    const row = document.createElement('div'), name = document.createElement('span'), level = document.createElement('input'), out = document.createElement('output');
    const key = t?.key ?? null, label = t ? t.name : 'Master';
    row.className = 'strip';
    if (key !== null) row.dataset.key = key;
    name.textContent = name.title = label;
    Object.assign(level, { type: 'range', min: String(MIN_DB), max: String(MAX_DB), step: '0.1' });
    level.setAttribute('aria-label', `Volume of ${label}`);
    level.oninput = () => setStrip(key, { db: Number(level.value) });
    level.onchange = () => level.blur();               // keys belong to the score again
    const toggle = (what: 'mute' | 'solo') => {
      const b = document.createElement('button');
      b.className = what; b.textContent = what === 'mute' ? 'M' : 'S';
      b.title = what === 'mute' ? 'Mute' : 'Solo: only this part, and others with S';
      b.setAttribute('aria-label', `${what === 'mute' ? 'Mute' : 'Solo'} ${label}`);
      b.onclick = () => setStrip(key, { [what]: !strip(key!)[what] });
      return b;
    };
    row.append(name, ...(t && !t.metronome ? [soundButton(t.key, label), toggle('mute'), toggle('solo')] : [0, 0, 0].map(() => document.createElement('i'))), level, out);
    return row;
  }));
}
function toggleMixer() {
  mixerEl.hidden = !mixerEl.hidden;
  $('mixer-open').setAttribute('aria-pressed', String(!mixerEl.hidden));
  showMixer();
  sendMix();                                      // marks the silent ones
}
$('mixer-open').onclick = toggleMixer;
window.addEventListener('keydown', (e) => {            // as on desktop; the browser's own F10 (its menu) stays away
  if (e.key !== 'F10' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  if (!e.repeat) toggleMixer();
});
$('mixer-reset').onclick = () => { ownMix = { tracks: {} }; keepMix(); showMixer(); sendMix(); };
/** The sounds load when the app opens; the browser lets them be heard from the first click or key on. */
function readySound() {
  if (audio.state === 'off' && !(window as { __soundLater?: boolean }).__soundLater) void startAudio();      // tests: many windows at once
  audio.resume();
}
for (const t of ['pointerup', 'keyup']) window.addEventListener(t, readySound, { capture: true });
$('stop').onclick = () => {
  setPlaying(false);
  startTick = null;
  setPositionMs(0, true);
  if (audio.isReady) audio.stop();
};
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !typing(e) && timeline) { e.preventDefault(); setPlaying(!playing && !waiting); }
});
/** While playing: a beat or a bar on or back, in the order it is played. */
function jump(by: 1 | -1, bar: boolean) {
  const list = timeline?.entries ?? [];
  let i = list.filter((e) => e.ms <= posMs + 1).length - 1;         // they are in order
  if (i < 0) return;
  const ends = (k: number) => ({ ms: list[k + 1]?.ms ?? timeline!.totalMs, utick: list[k + 1]?.utick ?? list[k]!.utick + 4 * list[k]!.beat });
  const beats = (k: number) => Math.max(1, Math.round((ends(k).utick - list[k]!.utick) / list[k]!.beat));
  const beatMs = (k: number) => (ends(k).ms - list[k]!.ms) / beats(k);
  let b = bar ? 0 : Math.floor((posMs + 1 - list[i]!.ms) / beatMs(i)) + by;
  if (bar) i = Math.min(list.length - 1, Math.max(0, i + by));
  else if (b >= beats(i)) { if (i + 1 >= list.length) return; i++; b = 0; }
  else if (b < 0) { if (i > 0) { i--; b = beats(i) - 1; } else b = 0; }
  userSeek(list[i]!.ms + b * beatMs(i));
}
// As on desktop: while playing, left and right move the music, not the selection.
window.addEventListener('keydown', (e) => {
  if (!playing || e.altKey || e.shiftKey || typing(e) || (e.code !== 'ArrowLeft' && e.code !== 'ArrowRight')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  jump(e.code === 'ArrowRight' ? 1 : -1, e.ctrlKey || e.metaKey);
}, { capture: true });
window.addEventListener('resize', redrawMarks);

// ---- live editing: the selected note, and the state of the connection ----
const noteEl = document.createElement('div');
noteEl.id = 'note';
pagesEl.appendChild(noteEl);
let note: NoteInfo | null = null;
let noteReplies = 0;       // for tests
let liveOn = false;
/** Somebody who may only look, listen and comment has the score open without the tools. */
const mayEdit = () => liveOn && liveStatus?.role !== 'view';
let offline = false;
let liveStatus: LiveStatus | null = null;

// A range: one box per system. It takes the place of the selected note.
const CLIPBOARD = 'mscz-player clipboard';                    // shared by all windows of this browser, also for other scores
let clipboard: string | null = null;                          // only if the browser has no room for it
let range: RangeInfo | null = null;
let rangeEls: HTMLElement[] = [];
let several: NoteInfo[] = [];          // picked with Ctrl+click, at least two; `note` is the last
let rangeTick = 0;
const inClipboard = () => { try { return clipboard ?? localStorage.getItem(CLIPBOARD); } catch { return clipboard; } };
const showClipboard = () => $('paste').toggleAttribute('disabled', !inClipboard() || !(note || range || entryOn));
window.addEventListener('storage', () => showClipboard());
function toClipboard(data: string) {
  try { localStorage.setItem(CLIPBOARD, data); clipboard = null; } catch { clipboard = data; }
  showClipboard();
}
// Undoing a delete was refused because somebody wrote there since: its music can still be copied.
const lostEl = $<HTMLDialogElement>('lost');
let lost: { data: string; what: string } | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
function toast(text: string, bad = false, stays = false) {
  $('toast').classList.toggle('bad', bad);
  $('toast').textContent = text;
  $('toast').hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = stays ? null : setTimeout(() => { $('toast').hidden = true; }, 5000);
}
$('lost-close').onclick = () => lostEl.close();
$('lost-copy').onclick = () => {
  if (lost) { toClipboard(lost.data); toast('Copied to clipboard'); }
  lostEl.close();
};
lostEl.onclose = () => { lost = null; };
// while it is open, keys are for the dialog, not for the score
window.addEventListener('keydown', (e) => { if (lostEl.open || newEl.open || barsEl.open) e.stopImmediatePropagation(); }, { capture: true });

function showRange(r: RangeInfo | null) {
  range = r;
  rangeToMix();
  for (const el of rangeEls) el.remove();
  rangeEls = [];
  const some = !!(r || note);
  for (const id of ['cut', 'copy', 'delete', 'bar-insert', 'comment']) $(id).toggleAttribute('disabled', !some);
  showClipboard();
  askSymbols();
  if (!r) return;
  const [from, to] = r.bars, k = unitPx();
  $('note-name').textContent = `${from === to ? `bar ${from}` : `bars ${from} to ${to}`}${r.staves > 1 ? `, ${r.staves} staves` : ''}`;
  for (const b of r.boxes) {
    const canvas = entries[b.page]?.canvas;
    if (!canvas) continue;
    const el = document.createElement('div');
    el.className = 'range';
    el.style.left = `${canvas.offsetLeft + b.x * k}px`;
    el.style.top = `${canvas.offsetTop + b.y * k}px`;
    el.style.width = `${b.w * k}px`;
    el.style.height = `${b.h * k}px`;
    pagesEl.appendChild(el);
    rangeEls.push(el);
  }
}

function showNote(n: NoteInfo | null, all: NoteInfo[] = []) {
  note = n;
  several = all;
  showRange(null);
  const canvas = n ? entries[n.page]?.canvas : undefined;
  $('note-tools').hidden = !mayEdit();
  $('up').toggleAttribute('disabled', n?.type !== 'note'); $('down').toggleAttribute('disabled', n?.type !== 'note');
  $('note-name').textContent = several.length ? `${several.length} ${several.every((x) => x.type === 'note') ? 'notes' : 'notes and rests'}` : n ? `${n.type} in bar ${n.bar}` : 'click a note';
  showLength();
  if (!n || !canvas) { noteEl.style.display = 'none'; return; }
  const k = unitPx(), pad = 3;
  for (const s of several.slice(0, -1)) {          // the last one has the usual mark
    const c = entries[s.page]?.canvas, el = document.createElement('div');
    if (!c) continue;
    el.className = 'picked';
    el.style.cssText = `left:${c.offsetLeft + s.x * k - pad}px;top:${c.offsetTop + s.y * k - pad}px;width:${s.w * k + 2 * pad}px;height:${s.h * k + 2 * pad}px`;
    pagesEl.appendChild(el);
    rangeEls.push(el);
  }
  noteEl.style.display = 'block';
  noteEl.style.left = `${canvas.offsetLeft + n.x * k - pad}px`;
  noteEl.style.top = `${canvas.offsetTop + n.y * k - pad}px`;
  noteEl.style.width = `${n.w * k + 2 * pad}px`;
  noteEl.style.height = `${n.h * k + 2 * pad}px`;
}

let liveMessage = '';
function showLive(s: LiveStatus | null) {
  const was = liveOn;
  liveOn = !!s && s.state !== 'failed';
  liveStatus = s;
  showOrHideCursor();
  const share = $('share');
  if (liveOn) share.setAttribute('aria-haspopup', 'menu'); else share.removeAttribute('aria-haspopup');
  share.title = liveOn ? 'Share' : 'Share: put this score online, to edit it and so others can too';
  if (s) share.toggleAttribute('disabled', !liveOn);
  $('note-tools').hidden = !mayEdit();
  $('entry-tools').hidden = !mayEdit();
  $('palette-open').hidden = !mayEdit();
  if (was && !liveOn) comments.close(); else if (was !== liveOn) comments.refresh();
  showPalette();
  accountEl.style.borderColor = s?.colour === undefined ? '' : colourOf(s.colour);
  showSave();
  if (!s) { offline = false; showNote(null); return; }
  if (s.message) setStatus(s.message); else if (liveMessage) setStatus(title);
  liveMessage = s.message ?? '';
}

// ---- the others: where each of them is, in their colour ----
const COLOURS = ['#c2187a', '#0b7a4b', '#7a35c9', '#0e7c86', '#8a6100', '#b91c1c', '#4d6b0c', '#5b4636'];   // not the blue and orange of one's own marks
const colourOf = (n: number) => COLOURS[n % COLOURS.length]!;
let others: Other[] = [];
let otherEls: HTMLElement[] = [];
function showOthers() {
  for (const el of otherEls) el.remove();
  otherEls = [];
  const k = unitPx(), taken = new Map<string, number>();
  for (const o of others) {
    o.boxes.forEach((b, i) => {
      const canvas = entries[b.page]?.canvas;
      if (!canvas) return;
      // around one's own mark, and around each other's at the same place
      const key = `${b.page}/${Math.round(b.x)}/${Math.round(b.y)}`, n = taken.get(key) ?? 0, pad = o.kind === 'select' ? 5 + 3 * n : 3 * n;
      taken.set(key, n + 1);
      const el = document.createElement('div');
      el.className = `other ${o.kind}`;
      el.style.setProperty('--c', colourOf(o.colour));
      el.style.left = `${canvas.offsetLeft + b.x * k - pad}px`;
      el.style.top = `${canvas.offsetTop + b.y * k - pad}px`;
      el.style.width = `${b.w * k + 2 * pad}px`;
      el.style.height = `${b.h * k + 2 * pad}px`;
      if (i === 0) {
        const tag = document.createElement('span');
        tag.textContent = o.name || 'Guest';
        tag.style.bottom = `calc(100% + ${n * 12}px)`;
        el.appendChild(tag);
      }
      pagesEl.appendChild(el);
      otherEls.push(el);
    });
  }
}
// ---- comments ----
const comments = createComments({
  send: (m) => send(m), colourOf, pages: pagesEl, live: () => liveOn, show: scrollTo, moved: () => requestAnimationFrame(redrawMarks),
  name: () => me?.name ?? null,
  spot: (p) => { const c = entries[p.page]?.canvas, k = unitPx(); return c ? { left: c.offsetLeft + (p.x + p.w) * k - 3, top: c.offsetTop + p.y * k - 15 } : null; },
});
const askComment = () => send({ type: 'commentAt' });
$('comment').onclick = askComment;
// ---- one's account ----
const accountEl = $('account'), told = (text: string, bad = false) => toast(text, bad);
accountEl.hidden = !me;
$('to-scores').hidden = !me;          // a plain link: with edits that aren't sent yet the browser asks first
accountEl.textContent = me?.name ?? '';
accountEl.onclick = () => menuOf(accountEl, [
  ...(me?.admin ? [{ text: 'People...', run: () => void peopleWindow(told) }] : []),
  { text: 'Log out', run: () => { if (liveStatus?.pending) toast('Not everything is saved yet', true); else logOut().catch(() => toast('No connection', true)); } },
]);
function openShared(id: string) {
  const url = new URL(location.href);
  url.searchParams.set('score', id);
  history.pushState(null, '', url);
  document.getElementById('home')?.toggleAttribute('inert', true);       // gone if a score is open
  joinFromUrl();
}
if (new URLSearchParams(location.search).has('score')) { $('home').hidden = true; $('hint').hidden = true; }
else void showScores($('home'), (id) => { if (engineReady) openShared(id); else location.href = `/?score=${id}`; }, told);

function joinFromUrl() {
  const p = new URLSearchParams(location.search), id = p.get('score');
  if (!id) return;
  offline = false; fromFile = false;
  setStatus('Opening');
  send({ type: 'join', id, delayMs: Number(p.get('delay')) || 0, name: me?.name ?? '' });
}
window.addEventListener('popstate', () => location.reload());

// ---- lyrics: a text field at the note. Space, - and _ end a syllable and go on, as on desktop ----
const lyricEl = document.createElement('input');
lyricEl.id = 'lyric';
lyricEl.autocomplete = 'off';
lyricEl.spellcheck = false;
lyricEl.setAttribute('aria-label', 'Lyrics');
pagesEl.appendChild(lyricEl);
let lyricAt: LyricInfo | null = null;
let lyricSeq = 0;                      // our last key: answers to earlier ones don't count any more
let lyricOn = false;
let lyricShown: string | null = null;  // the text in the score; null: the worker hasn't said yet
let lyricTouched = false;              // typed something since the field came here

function placeLyric(follow: boolean) {
  const canvas = lyricAt ? entries[lyricAt.page]?.canvas : undefined;
  if (!lyricOn || !lyricAt || !canvas) return;
  // the same letters at the same place as in the score, so that the field covers what is drawn there
  const k = unitPx(), l = lyricAt, size = l.points * (1200 / 72) * k, h = size * 1.5 + 4;
  const font = `${l.italic ? 'italic ' : ''}${l.bold ? 700 : 400} ${size}px "${l.family.replace(/["\\]/g, '')}", serif`;
  lyricPen.font = font;
  const m = lyricPen.measureText('x');
  lyricEl.style.font = font;
  lyricEl.style.height = `${h}px`;
  lyricEl.style.left = `${canvas.offsetLeft + l.x * k}px`;
  lyricEl.style.top = `${canvas.offsetTop + l.base * k - (h + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2}px`;
  fitLyric();
  if (follow) scrollTo(lyricEl);
}
const lyricPen = document.createElement('canvas').getContext('2d')!;
/** Never narrower than what is drawn beneath: a syllable being deleted must not look out from behind. */
const fitLyric = () => { lyricEl.style.width = `${Math.max(16, lyricPen.measureText(lyricEl.value).width, (lyricAt?.w ?? 0) * unitPx()) + 12}px`; };
function showLyric(l: LyricInfo | null) {
  if (!l) { if (lyricOn) hideLyric(); return; }
  const first = lyricShown === null;
  lyricAt = l;
  if (!lyricOn) { lyricOn = true; lyricTouched = false; lyricEl.value = ''; lyricEl.style.display = 'block'; }
  const news = !lyricTouched && lyricEl.value !== l.text;
  if (news) lyricEl.value = l.text;
  lyricShown = l.text;
  fitLyric();
  placeLyric(first);
  if (first) lyricEl.focus({ preventScroll: true });
  if ((first || news) && !lyricTouched) { if (lyricBack) lyricEl.setSelectionRange(l.text.length, l.text.length); else lyricEl.select(); }
  if (first && lyricBack) {                        // now the keys that came meanwhile
    lyricBack = false;
    for (const key of lyricKeys.splice(0)) lyricDown(key);
  }
}
/** Backspace went to the note before: what is typed must wait until its text is here. */
let lyricBack = false;
let lyricKeys: LyricPress[] = [];
interface LyricPress { key: string; ctrl: boolean; shift: boolean; alt: boolean }
function hideLyric() {
  lyricBack = false;
  lyricKeys = [];
  lyricOn = false;
  lyricAt = null;
  lyricEl.style.display = 'none';
}
/** Ready for the next syllable at once: what is typed before the worker answers is already in the field. */
function lyricKey(go: LyricKey['go'], join?: LyricJoin, text?: string) {
  lyricBack = go === 'back' && join === 'none';
  const value = text ?? (lyricTouched && lyricEl.value.trim() !== lyricShown ? lyricEl.value.trim() : undefined);
  send({ type: 'lyric', key: { seq: ++lyricSeq, go, ...(join ? { join } : {}), ...(value !== undefined ? { text: value } : {}) } });
  lyricEl.value = '';
  lyricTouched = false;
  lyricShown = null;
}
function closeLyric() { if (lyricOn) { hideLyric(); lyricKey('close'); } }
function openLyrics() {
  if (!note && !range) return say('Select a note');
  if (entryOn) setEntry(false);
  const box = range ? rangeEls[0] : noteEl;
  lyricBack = false; lyricKeys = [];
  lyricOn = true; lyricAt = null; lyricShown = null; lyricTouched = false; lyricEl.value = '';
  if (box) { lyricEl.style.left = box.style.left; lyricEl.style.top = `${parseFloat(box.style.top) + parseFloat(box.style.height)}px`; }
  lyricEl.style.display = 'block';
  fitLyric();
  lyricEl.focus({ preventScroll: true });       // before the worker answers, so that no letter is taken for a note
  send({ type: 'lyricOpen', seq: ++lyricSeq });
}
lyricEl.addEventListener('input', () => { lyricTouched = true; fitLyric(); });
lyricEl.addEventListener('blur', () => { if (document.hasFocus()) closeLyric(); });      // not when only the window changes
/** A key in the lyrics field. False: nothing special, the browser puts the letter in. */
function lyricSpecial({ key, ctrl, shift, alt }: LyricPress): boolean {
  const at = lyricEl.selectionStart, end = lyricEl.selectionEnd, plain = !ctrl && !alt, low = key.toLowerCase();
  if (ctrl && !alt && (key === ' ' || key === '-' || key === '_')) lyricInsert(key);          // the sign itself, as part of the text
  else if (plain && key === ' ') lyricKey(shift ? 'back' : 'next', shift ? undefined : 'space');
  else if (plain && key === '-') lyricKey('next', 'hyphen');
  else if (plain && key === '_') lyricKey('next', 'hold');
  else if (plain && key === 'Backspace' && at === 0 && end === 0) lyricKey('back', 'none');   // takes the hyphen or line away and goes on in the syllable before
  else if (plain && (key === 'Enter' || key === 'ArrowDown')) lyricKey('verseDown');
  else if (plain && key === 'ArrowUp') lyricKey('verseUp');
  else if (plain && !shift && key === 'ArrowLeft' && at === 0 && end === 0) lyricKey('back');
  else if (plain && !shift && key === 'ArrowRight' && at === lyricEl.value.length) lyricKey('next');
  else if (key === 'Escape' || key === 'Tab') closeLyric();
  else if (ctrl && !lyricTouched && (low === 'z' || low === 'y')) send({ type: 'undo', redo: shift || low === 'y' });
  else return ctrl && low === 'l';
  return true;
}
function lyricInsert(text: string) {
  lyricEl.setRangeText(text, lyricEl.selectionStart ?? 0, lyricEl.selectionEnd ?? 0, 'end');
  lyricTouched = true;
  fitLyric();
}
/** A key that had to wait. */
function lyricDown(k: LyricPress) {
  if (!lyricOn) return;
  if (lyricBack) { lyricKeys.push(k); return; }
  if (lyricSpecial(k) || k.ctrl || k.alt) return;
  if (k.key.length === 1) lyricInsert(k.key);
  else if (k.key === 'Backspace') {
    if (lyricEl.selectionStart === lyricEl.selectionEnd) lyricEl.setSelectionRange(Math.max(0, lyricEl.selectionStart! - 1), lyricEl.selectionEnd);
    lyricInsert('');
  }
}
lyricEl.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const k = { key: e.key, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey, alt: e.altKey };
  if (lyricBack && k.key !== 'Escape') lyricKeys.push(k);
  else if (!lyricSpecial(k)) return;
  e.preventDefault();
  e.stopPropagation();
});
// Several words at once go to one note after the other: "Hap-py birth-day".
lyricEl.addEventListener('paste', (e) => {
  const words = (e.clipboardData?.getData('text') ?? '').trim().split(/\s+/).slice(0, 1000);
  if (words.length < 2 && !/.-./.test(words[0] ?? '')) return;
  e.preventDefault();
  for (const w of words) {
    const parts = w.split('-').filter(Boolean);
    parts.forEach((p, i) => (/^_+$/.test(p) ? lyricKey('next', 'hold') : lyricKey('next', i < parts.length - 1 || w.endsWith('-') ? 'hyphen' : 'space', p)));
  }
});
$('lyrics').onclick = openLyrics;
window.addEventListener('keydown', (e) => {
  if (!liveOn || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'l' || typing(e)) return;
  e.preventDefault();
  if (!e.repeat) openLyrics();
}, { capture: true });

// ---- texts: click selects one, a double click or a palette button opens a box on the page, as on desktop ----
const textMark = document.createElement('div'), textBox = document.createElement('textarea');
textMark.id = 'text-mark'; textBox.id = 'text-box';
textBox.spellcheck = false; textBox.maxLength = 500; textBox.setAttribute('aria-label', 'Text');
pagesEl.append(textMark, textBox);
let textNow: TextInfo | null = null;                    // the selected one
const NEW_TEXT: Record<TextStyle, string> = { staff: 'Staff text', system: 'System text', expression: 'Expression', rehearsal: '', title: 'Title', subtitle: 'Subtitle', composer: 'Composer', lyricist: 'Lyricist' };
const FRAME_TEXTS: TextStyle[] = ['title', 'subtitle', 'composer', 'lyricist'];
let boxAt: TextInfo | null = null, boxOn = false, boxTouched = false, textSeq = 0;
// ---- a sign that was clicked is drawn once more, in blue, over the page ----
let signNow: SignInfo | null = null, signEls: HTMLCanvasElement[] = [];
function showSign(s: SignInfo | null) {
  signNow = s;
  for (const el of signEls) el.remove();
  signEls = [];
  if (!s) return;
  $('note-name').textContent = `${s.name.toLowerCase()} in bar ${s.bar}`;
  $('delete').toggleAttribute('disabled', false);
  const k = unitPx(), dpr = window.devicePixelRatio || 1, more = 60;         // more: ink outside its box
  for (const p of s.parts) {
    const page = entries[p.page]?.canvas, el = document.createElement('canvas'), ctx = el.getContext('2d');
    if (!page || !ctx) continue;
    const x = p.x - more, y = p.y - more, w = (p.w + 2 * more) * k, h = (p.h + 2 * more) * k;
    const fine = Math.min(dpr, 8000 / w, 8000 / h);                         // a line over many bars of the continuous view is one piece
    el.className = 'sign';
    el.width = Math.ceil(w * fine); el.height = Math.ceil(h * fine);
    el.style.left = `${page.offsetLeft + x * k}px`; el.style.top = `${page.offsetTop + y * k}px`;
    el.style.width = `${w}px`; el.style.height = `${h}px`;
    for (let i = 0; i < 2; i++) drawSign(ctx, p.draw, k * fine, { left: x * k * fine, top: y * k * fine, colour: '#1668dc' });      // twice, so that no black shines through at the edges
    pagesEl.append(el);
    signEls.push(el);
  }
}
function showText(t: TextInfo | null) {
  if (signNow) showSign(null);
  textNow = t;
  const canvas = t ? entries[t.page]?.canvas : undefined;
  textMark.style.display = t && canvas ? 'block' : 'none';
  if (!t || !canvas) return;
  $('note-name').textContent = t.bar ? `text in bar ${t.bar}` : t.style;
  $('delete').toggleAttribute('disabled', false);
  const k = unitPx(), pad = 3;
  textMark.style.left = `${canvas.offsetLeft + t.x * k - pad}px`; textMark.style.top = `${canvas.offsetTop + t.y * k - pad}px`;
  textMark.style.width = `${t.w * k + 2 * pad}px`; textMark.style.height = `${t.h * k + 2 * pad}px`;
}
/** The same letters at the same place as in the score, covering what is drawn there. */
function placeBox() {
  const t = boxAt, canvas = t ? entries[t.page]?.canvas : undefined;
  if (!boxOn || !t || !canvas) return;
  const k = unitPx(), size = t.points * (1200 / 72) * k, line = Math.ceil(size * 1.35);
  const font = `${t.italic ? 'italic ' : ''}${t.bold ? 700 : 400} ${size}px "${t.family.replace(/["\\]/g, '')}", serif`;
  lyricPen.font = font;
  const m = lyricPen.measureText('x'), rows = textBox.value.split('\n');
  textBox.style.font = font;
  textBox.style.lineHeight = `${line}px`;
  const width = Math.max(40, t.w * k, ...rows.map((r) => lyricPen.measureText(r).width + size)) + 12;
  textBox.style.width = `${width}px`;
  textBox.style.textAlign = t.align;
  textBox.style.height = `${Math.max(rows.length * line, t.h * k) + 4}px`;
  // it grows to the side where the text does
  textBox.style.left = `${canvas.offsetLeft + (t.align === 'center' ? (t.x + t.w / 2) * k - width / 2 : t.align === 'right' ? (t.x + t.w) * k + 6 - width : t.x * k - 6)}px`;
  textBox.style.top = `${canvas.offsetTop + t.base * k - 2 - (line + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2}px`;
}
function hideBox() { boxOn = false; boxAt = null; textBox.style.display = 'none'; }
function startBox(words = '') {
  boxOn = true; boxAt = null; boxTouched = false;
  textBox.value = words;
  textBox.style.display = 'block';
}
function showBox(t: TextInfo | null) {
  if (!t) return hideBox();
  if (!boxOn) startBox();
  const first = !boxAt;
  boxAt = t;
  const text = t.id ? t.text : t.text || NEW_TEXT[t.style as TextStyle], news = !boxTouched && textBox.value !== text;
  if (news) textBox.value = text;
  placeBox();
  if (first) { scrollTo(textBox); textBox.focus({ preventScroll: true }); }
  if ((first || news) && !boxTouched) textBox.select();
}
function closeBox(save = true) {
  if (!boxOn) return;
  const text = textBox.value.trim(), changed = save && (boxAt?.id ? text !== boxAt.text.trim() : !!text);
  hideBox();
  send({ type: 'text', seq: ++textSeq, ...(changed ? { text } : {}) });
}
function writeText(style: TextStyle) {
  closeBox();
  const frame = FRAME_TEXTS.includes(style);
  if (!frame && !note && !range) return toast('Nothing selected', true);
  if (entryOn) setEntry(false);
  if (frame) { send({ type: 'textOpen', seq: ++textSeq, style }); return; }        // the box opens when the worker says where
  const box = range ? rangeEls[0] : noteEl;
  startBox(NEW_TEXT[style]);
  if (box) { textBox.style.left = box.style.left; textBox.style.top = box.style.top; }
  textBox.focus({ preventScroll: true });
  textBox.select();                                    // before the worker answers, so that no letter is taken for a note
  send({ type: 'textOpen', seq: ++textSeq, style });
}
textBox.addEventListener('input', () => { boxTouched = true; placeBox(); });
textBox.addEventListener('blur', () => { if (document.hasFocus()) closeBox(); });
textBox.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.isComposing || !(e.key === 'Escape' || e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) return;      // Shift+Enter: a new line
  e.preventDefault();
  closeBox(e.key !== 'Escape');
});
window.addEventListener('keydown', (e) => {
  if (!(textNow || signNow) || !liveOn || entryOn || typing(e) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (e.code === 'Delete' || e.code === 'Backspace') { if (!e.repeat) change({ kind: 'delete' }); }
  else if (e.code === 'Escape') deselect();
  else if (e.code === 'F2' && textNow) send({ type: 'textOpen', seq: ++textSeq });
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, { capture: true });

const change = (c: Change) => send({ type: 'change', change: c });

// ---- the palette at the side: F9, as on desktop; open or not is kept in this browser ----
const paletteEl = $('palette'), PALETTE = 'palette';
let paletteWanted = innerWidth >= 1400, symbolReq = 0, symbolsAsked = false;
try { const kept = localStorage.getItem(PALETTE); if (kept) paletteWanted = kept === 'open'; } catch { /* no storage: by the window's width */ }
const palette = makePalette((symbol) => {
  if (!note && !range) return toast('Nothing selected', true);
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  change({ kind: 'symbol', symbol });
}, writeText, (text) => toast(text, true));
function paletteOpen() { return !$('palette').hidden; }
function showPalette() {
  const on = mayEdit() && paletteWanted;
  $('palette-open').setAttribute('aria-pressed', String(on));
  if (on === paletteOpen()) return;
  keepPlace(() => { paletteEl.hidden = !on; document.body.classList.toggle('with-palette', on); });
  redrawMarks();
  askSymbols();
}
function togglePalette() {
  paletteWanted = !paletteWanted;
  try { localStorage.setItem(PALETTE, paletteWanted ? 'open' : 'closed'); } catch { /* only for this visit */ }
  showPalette();
}
/** What is at the selection now, for the pressed buttons and the fields. Asked once for several changes. */
function askSymbols() {
  if (symbolsAsked) return;
  symbolsAsked = true;
  queueMicrotask(() => { symbolsAsked = false; if (paletteOpen()) send({ type: 'symbols', req: ++symbolReq }); });
}
$('palette-open').onclick = togglePalette;
window.addEventListener('keydown', (e) => {
  if (e.key !== 'F9' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || !mayEdit()) return;
  e.preventDefault();
  if (!e.repeat) togglePalette();
});
// it fills the window between the two bars, which grow when their buttons need a second row
new ResizeObserver(() => {
  document.body.style.setProperty('--head', `${document.querySelector('header')!.offsetHeight}px`);
}).observe(document.querySelector('header')!);

/** Where that is on its page, or in the line. */
function pointAt(canvas: HTMLElement, ev: MouseEvent) {
  const c = lineView ? entries[0]!.canvas : canvas, r = c.getBoundingClientRect(), k = unitPx();
  return { page: Number(c.dataset.i), x: (ev.clientX - r.left) / k, y: (ev.clientY - r.top) / k };
}
// ---- right click: what one can do with a note, a range or an empty part of a bar ----
let menuAt = { x: 0, y: 0 };
pagesEl.addEventListener('contextmenu', (ev) => {
  const canvas = ev.target instanceof HTMLCanvasElement ? ev.target : null;
  if (!canvas || !liveOn || playing) return;
  ev.preventDefault();
  const { page, x, y } = pointAt(canvas, ev);
  menuAt = { x: ev.clientX, y: ev.clientY };
  const keep = [...(range?.boxes ?? []), ...several].some((b) => b.page === page && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  send({ type: 'context', gen, page, x, y, keep });
});
const barItems = (none = false): MenuItem[] => [{ text: 'Insert bars...', key: 'Ins', run: () => bar('insert'), off: none }, { text: 'Add bars at the end...', run: () => bar('append') }, { text: 'Delete bar', key: 'Ctrl+Del', run: () => bar('delete'), off: none }];
function contextMenu(on: 'note' | 'rest' | 'bar' | 'text' | 'sign') {
  const item = (text: string, key: string, run: () => void, off = false): MenuItem => ({ text, key, run, off });
  if (!mayEdit()) return on === 'sign' || on === 'text' ? undefined : openMenu(menuAt.x, menuAt.y, [item('Copy', 'Ctrl+C', () => send({ type: 'copy', cut: false })), item('Comment...', '', askComment)]);
  if (on === 'sign') return openMenu(menuAt.x, menuAt.y, [item('Delete', 'Del', () => change({ kind: 'delete' }))]);
  if (on === 'text') return openMenu(menuAt.x, menuAt.y, [item('Edit text', 'F2', () => send({ type: 'textOpen', seq: ++textSeq })), item('Delete', 'Del', () => change({ kind: 'delete' }))]);
  const edits = [item('Cut', 'Ctrl+X', () => send({ type: 'copy', cut: true })), item('Copy', 'Ctrl+C', () => send({ type: 'copy', cut: false })), item('Paste', 'Ctrl+V', paste, !inClipboard())];
  const rest = on === 'rest' && !range;
  const comment = item('Comment...', '', askComment);
  const bars = barItems();
  openMenu(menuAt.x, menuAt.y, on === 'bar'
    ? [...edits, item('Clear', 'Del', () => change({ kind: 'delete' })), null, comment, null, ...bars]
    : [...edits, item('Delete', 'Del', () => change({ kind: 'delete' })), null, comment, null,
      item('Tie', 'T', () => change({ kind: 'tie' }), rest), item('Triplet', 'Ctrl+3', () => tuplet(3), !!range), item('Slur', 'S', () => line('slur'), rest),
      item('Crescendo', '<', () => line('cresc')), item('Diminuendo', '>', () => line('dim')), item('Cross notehead', '', () => change({ kind: 'head', head: 'cross' }), rest), null, ...bars]);
}
// ---- the menu bar, in desktop's order and words, with what there is here ----
{
  /** Does what the button does, and is off or ticked when the button is. */
  const as = (id: string, text: string, key = ''): MenuItem => {
    const b = $(id), pressed = b.getAttribute('aria-pressed');
    return { text, key, run: () => b.click(), off: b.hidden || b.hasAttribute('disabled') || (!!b.closest('[data-live]') && !(id === 'comment' || id === 'copy' ? liveOn : mayEdit())), ...(pressed === 'true' ? { on: true } : {}) };
  };
  const item = (text: string, key: string, run: () => void, off = false): MenuItem => ({ text, key, run, off });
  const none = () => !note && !range;
  const tempo = () => {
    if (!paletteOpen()) togglePalette();
    const el = $<HTMLInputElement>('tempo-words');
    el.closest('details')!.open = true;
    el.scrollIntoView({ block: 'center' });
    el.focus();
  };
  menuBar($('menubar'), [
    ['File', () => [item('Your scores', '', () => { location.href = '/'; }, !me), as('new', 'New...'), item('Open...', '', () => $('file').click()), null, as('download', 'Save a copy...', 'Ctrl+S'), ...(liveOn ? [] : [as('share', 'Share')])]],
    ['Edit', () => [as('undo', 'Undo', 'Ctrl+Z'), as('redo', 'Redo', 'Ctrl+Shift+Z'), null, as('cut', 'Cut', 'Ctrl+X'), as('copy', 'Copy', 'Ctrl+C'), as('paste', 'Paste', 'Ctrl+V'), as('delete', 'Delete', 'Del'), null,
      item('Select all', 'Ctrl+A', () => send({ type: 'range', move: 'all' }), !liveOn || entryOn)]],
    ['View', () => [as('palette-open', 'Palettes', 'F9'), as('instruments', 'Instruments...'), as('mixer-open', 'Mixer', 'F10'), null,
      as('line', 'Continuous view'), as('sideways', 'Pages side by side'), null, as('zoom-in', `Zoom in (now ${$('zoom').textContent})`), as('zoom-out', 'Zoom out')]],
    ['Add', () => [as('write', 'Note input', 'N'), { text: 'Tuplets', off: !mayEdit(), sub: ['Duplet', 'Triplet', 'Quadruplet', 'Quintuplet', 'Sextuplet', 'Septuplet', 'Octuplet', 'Nonuplet'].map((t, i) => item(t, `Ctrl+${i + 2}`, () => tuplet(i + 2))) }, null,
      { text: 'Measures', off: !mayEdit(), sub: barItems(none() && !entryOn) },
      { text: 'Text', off: !mayEdit(), sub: [...FRAME_TEXTS.map((s) => item(NEW_TEXT[s], '', () => writeText(s))), null, item('System text', '', () => writeText('system'), none()), item('Staff text', '', () => writeText('staff'), none()), item('Expression text', '', () => writeText('expression'), none()),
        item('Rehearsal mark', '', () => writeText('rehearsal'), none()), null, item('Dynamics', 'Ctrl+D', openDynamics, none() && !entryOn), as('lyrics', 'Lyrics', 'Ctrl+L'), item('Tempo marking', '', tempo, none())] },
      { text: 'Lines', off: !mayEdit(), sub: [item('Slur', 'S', () => line('slur'), none()), item('Crescendo', '<', () => line('cresc'), none()), item('Diminuendo', '>', () => line('dim'), none())] }, null, as('comment', 'Comment...')]],
  ]);
}
$('delete').onclick = () => { if (note || range || textNow || signNow) change({ kind: 'delete' }); };
const paste = () => { const data = inClipboard(); if (data) send({ type: 'paste', data }); else say('Nothing to paste'); };
$('cut').onclick = () => send({ type: 'copy', cut: true });
$('copy').onclick = () => send({ type: 'copy', cut: false });
$('paste').onclick = paste;
// New bars: first asks how many, except Ctrl+B, which adds one at the end.
const barsEl = $<HTMLDialogElement>('bars'), barsCount = $<HTMLInputElement>('bars-count');
let barsWhat: 'insert' | 'append' = 'insert';
function bar(what: 'insert' | 'append' | 'delete') {
  if (what === 'delete') return send({ type: 'bar', what });
  if (what === 'insert' && !note && !range && !entryOn) return toast('Nothing selected', true);
  barsWhat = what;
  $('bars-title').textContent = what === 'insert' ? 'Insert bars before the selection' : 'Add bars at the end';
  $('bars-ok').textContent = what === 'insert' ? 'Insert' : 'Add';
  barsCount.value = '1';
  barsEl.showModal();
  barsCount.select();
}
barsEl.querySelector('form')!.onsubmit = (e) => {
  e.preventDefault();
  barsEl.close();
  send({ type: 'bar', what: barsWhat, count: Number(barsCount.value) });
};
$('bars-cancel').onclick = () => barsEl.close();
// closing gives the focus back to the button, which would react to the space bar
for (const d of [barsEl, newEl]) d.addEventListener('close', () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
$('bar-insert').onclick = () => bar('insert');
const nudge = (delta: number) => { if (note?.type === 'note' || range) send({ type: 'nudge', delta }); };
$('undo').onclick = () => send({ type: 'undo', redo: false });
$('redo').onclick = () => send({ type: 'undo', redo: true });
$('up').onclick = () => nudge(1);
$('down').onclick = () => nudge(-1);
// The browser's own "Save as" window. Firefox and Safari have none for pages: there it is a download like any other.
interface SaveHandle { createWritable(): Promise<{ write(b: Blob): Promise<void>; close(): Promise<void> }> }
const picker = (window as { showSaveFilePicker?: (o: object) => Promise<SaveHandle> }).showSaveFilePicker?.bind(window);
const saveTo: (SaveHandle | null)[] = [];                   // for each file asked for: where it goes
let choosing = false;
const fileName = () => `${title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^[\s.]+|[\s.]+$/g, '') || 'Untitled score'}.mscz`;
async function download() {
  if (choosing) return;
  closeLyric(); closeBox();                                 // what is being typed belongs to it
  let to: SaveHandle | null = null;
  if (picker) {
    choosing = true;
    const score = gen;
    try {
      to = await picker({ suggestedName: fileName(), types: [{ description: 'MuseScore file', accept: { 'application/x-musescore': ['.mscz'] } }] });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;       // cancelled
      console.warn(`save as: ${e}`);
    } finally { choosing = false; }
    if (score !== gen) return toast('Not saved', true);     // another score was opened meanwhile
  }
  saveTo.push(to);
  send({ type: 'download' });
}
async function saveFile(bytes: Uint8Array<ArrayBuffer> | null, to: SaveHandle | null) {
  if (!bytes) return toast("Can't save", true);
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  if (to) {
    try {
      const w = await to.createWritable();
      await w.write(blob);
      await w.close();                                      // only now the file is replaced
      toast('Saved');
    } catch (e) { console.warn(`save as: ${e}`); toast("Can't save there", true); }
    return;
  }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url;
  a.download = fileName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
$('download').onclick = () => void download();
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's') return;
  e.preventDefault();                                       // not the browser's window for saving the page
  e.stopImmediatePropagation();
  if (!e.repeat && !$('download').hasAttribute('disabled')) void download();
}, { capture: true });
/** The clipboard needs https or localhost; elsewhere the older way. */
async function copyLink() {
  const url = new URL(location.href), id = url.searchParams.get('score');
  url.search = id ? `?score=${id}` : ''; url.hash = '';
  let done = false;
  try { await navigator.clipboard.writeText(url.href); done = true; } catch {
    const t = document.createElement('textarea');
    t.value = url.href; t.style.cssText = 'position:fixed;opacity:0';
    document.body.append(t); t.select();
    done = document.execCommand('copy'); t.remove();
  }
  toast(done ? 'Link copied' : 'Can\'t copy, use the address bar', !done);
}
$('share').onclick = () => {
  const id = sharedId();
  if (liveOn) return menuOf($('share'), [...(id && liveStatus?.role === 'owner' ? [{ text: 'Share with...', run: () => void shareWindow(id, told) }] : []), { text: 'Copy link', run: () => void copyLink() }]);
  $('share').toggleAttribute('disabled', true); setStatus('Saving'); send({ type: 'share', no: opens });
};
$('offline').onclick = () => {
  offline = !offline;
  send({ type: 'offline', on: offline });
};
// Ranges, with desktop's keys: Shift+arrows (with Ctrl whole bars), Ctrl+A, Ctrl+C, X and V.
window.addEventListener('keydown', (e) => {
  if (!liveOn || e.altKey || typing(e)) return;
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase(), arrow = /^Arrow(Left|Right|Up|Down)$/.exec(e.code)?.[1]?.toLowerCase();
  if (ctrl && !e.shiftKey && (key === 'c' || key === 'x')) { if (key === 'c' && String(getSelection())) return; if (!e.repeat) send({ type: 'copy', cut: key === 'x' }); }
  else if (ctrl && !e.shiftKey && key === 'v') { if (!e.repeat) paste(); }
  else if (ctrl && !e.shiftKey && key === 'b') { if (!e.repeat) send({ type: 'bar', what: 'append' }); }
  else if (e.code === 'Insert' && !ctrl && !e.shiftKey) { if (!e.repeat) bar('insert'); }
  else if (ctrl && !e.shiftKey && (e.code === 'Delete' || e.code === 'Backspace')) { if (!e.repeat) bar('delete'); }
  else if (entryOn) return;
  else if (ctrl && !e.shiftKey && key === 'a') send({ type: 'range', move: 'all' });
  else if (!note && !range) return;
  else if (arrow && e.shiftKey) {
    const sideways = arrow === 'left' || arrow === 'right';
    send({ type: 'range', move: (ctrl && sideways ? { left: 'barLeft', right: 'barRight' }[arrow] : arrow) as RangeMove });
  } else if (!range) return;
  else if (arrow === 'left' || arrow === 'right') { if (ctrl) return; send({ type: 'step', by: arrow === 'left' ? -1 : 1 }); }
  else if (arrow) nudge((arrow === 'up' ? 1 : -1) * (ctrl ? 12 : 1));
  else if (e.code === 'Delete' || e.code === 'Backspace') { if (!e.repeat) change({ kind: 'delete' }); }
  else if (e.code === 'Escape') deselect();
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, { capture: true });
/** At once: a letter typed next must not start writing. What the worker had selected before it hears of this doesn't count. */
let deselecting = false;
function deselect() { deselecting = true; send({ type: 'deselect' }); showText(null); showNote(null); }
window.addEventListener('keydown', (e) => {
  if (e.altKey || e.defaultPrevented || typing(e)) return;
  if (!note) { if (e.code === 'Escape' && liveOn && !entryOn && !range && !textNow && !signNow) deselect(); return; }      // one may be on its way from the worker
  if (e.code === 'ArrowUp' || e.code === 'ArrowDown') {
    e.preventDefault();      // no scrolling while a note is selected
    nudge((e.code === 'ArrowUp' ? 1 : -1) * (e.ctrlKey || e.metaKey ? 12 : 1));
  } else if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    send({ type: 'step', by: e.code === 'ArrowLeft' ? -1 : 1 });
  } else if ((e.code === 'Delete' || e.code === 'Backspace') && !e.repeat) { e.preventDefault(); change({ kind: 'delete' }); }
  else if (e.code === 'Escape') deselect();    // at once: a letter typed next must not start writing
});
// ---- writing notes: N, then a length (1-7, dot) and letters, as on desktop ----
const placeEl = document.createElement('div');
placeEl.id = 'place';
pagesEl.appendChild(placeEl);
let entryOn = false, entryReq = 0;
let place: PlaceInfo | null = null;
const LENGTHS = ['1/64', '1/32', '1/16', '1/8', '1/4', '1/2', '1/1'];
let lengthSet = true;                                         // false: writing just began, the worker will say the length
let lengthNo = 4, dots = 0;                                   // for the next note written
const SIGNS: [Accidental, string, string][] = [['sharp', '\uf386', '+'], ['flat', '\uf388', '-'], ['natural', '\uf387', '='], ['sharp2', '\uf38a', ''], ['flat2', '\uf389', '']];
// With desktop's keys. While writing they stay on for all notes to come, as on desktop.
const MARKS: [Mark, string, string][] = [['accent', '\uf38c', 'KeyV'], ['staccato', '\uf38e', 'KeyS'], ['tenuto', '\uf38d', 'KeyN'], ['marcato', '\uf38b', 'KeyO']];
let marks = new Set<Mark>();
let sign: Accidental = 'none';                                // for the next note written
/** With a note or rest selected and not writing, lengths and signs show and change that one. */
const selection = () => (entryOn ? null : note);
const enter = (key: EntryKey) => send({ type: 'enter', key });

function showPlace(p: PlaceInfo | null, follow: boolean) {
  place = p;
  showLength();
  $('write').setAttribute('aria-pressed', String(entryOn));
  const canvas = p?.page !== undefined ? entries[p.page]?.canvas : undefined;
  if (!entryOn || !p || !canvas) { placeEl.style.display = 'none'; return; }
  const k = unitPx(), top = canvas.offsetTop + p.y * k, h = p.h * k;
  placeEl.style.display = 'block';
  placeEl.style.left = `${canvas.offsetLeft + p.x * k}px`;
  placeEl.style.top = `${top}px`;
  placeEl.style.width = `${p.w * k}px`;
  placeEl.style.height = `${h}px`;
  if (follow) scrollTo(placeEl);
}
/** Scrolls only if this mark is outside the window. */
function scrollTo(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  reveal(r.left, r.top, r.width, r.height, 0);
}

function showLength() {
  const s = selection(), press = (b: HTMLElement, on: boolean) => b.setAttribute('aria-pressed', String(on));
  const len = s ? LENGTHS.indexOf(s.base) : lengthNo, dot = s ? s.dots : dots;
  document.querySelectorAll<HTMLElement>('#lengths button').forEach((b, i) => press(b, i === len));
  press($('dot'), dot > 0);
  press($('tie'), !!s?.tied);
  $('dot').dataset.icon = dot === 2 ? '\uf395' : '\uf372';
  document.querySelectorAll<HTMLElement>('#accidentals button').forEach((b, i) => press(b, SIGNS[i]![0] === (s ? s.accidental : entryOn ? sign : 'none')));
  document.querySelectorAll<HTMLElement>('#marks button').forEach((b, i) => press(b, entryOn ? marks.has(MARKS[i]![0]) : !!s?.marks?.includes(MARKS[i]![0])));
  const voice = s ? s.voice : entryOn && place ? place.track % 4 : -1;
  document.querySelectorAll<HTMLElement>('#voices button').forEach((b, i) => press(b, i === voice));
}
function duration(): string | null {
  if (!lengthSet) return null;
  const [n, d] = LENGTHS[lengthNo]!.split('/').map(Number) as [number, number];
  return [`${n}/${d}`, `${3 * n}/${2 * d}`, `${7 * n}/${4 * d}`][dots]!;
}
function setLength(i: number) {
  if (selection()) { change({ kind: 'length', duration: LENGTHS[i]! }); return; }
  lengthNo = i; dots = 0; lengthSet = true; showLength();
}
function setSign(a: Accidental) {
  if (selection()) change({ kind: 'accidental', accidental: a });
  else if (entryOn) {
    sign = sign === a ? 'none' : a;
    say(sign === 'none' ? 'No sign' : 'For the next note');
    showLength();
  }
}
function setVoice(voice: number) {
  if (entryOn) enter({ kind: 'voice', voice });
  else if (note) change({ kind: 'voice', voice });
}
LENGTHS.forEach((l, i) => {
  const b = document.createElement('button');
  b.dataset.icon = ['\uf36c', '\uf36b', '\uf36a', '\uf369', '\uf368', '\uf367', '\uf366'][i];
  b.setAttribute('aria-label', l === '1/1' ? 'Whole' : l);
  b.title = `${l === '1/1' ? 'Whole' : l} note (key ${i + 1})`;
  b.onclick = () => setLength(i);
  $('lengths').appendChild(b);
});
SIGNS.forEach(([a, icon, key]) => {
  const b = document.createElement('button');
  b.dataset.icon = icon;
  b.title = `${{ sharp: 'Sharp', flat: 'Flat', natural: 'Natural', sharp2: 'Double sharp', flat2: 'Double flat', none: '' }[a]}${key ? ` (key ${key})` : ''}`;
  b.onclick = () => setSign(a);
  $('accidentals').appendChild(b);
});
function setMark(m: Mark) {
  if (!entryOn) { if (note || range) change({ kind: 'mark', mark: m }); return; }
  const on = !marks.has(m);
  if (on && (m === 'accent' || m === 'marcato')) marks.delete(m === 'accent' ? 'marcato' : 'accent');
  if (on) marks.add(m); else marks.delete(m);
  showLength();
}
MARKS.forEach(([m, icon, key]) => {
  const b = document.createElement('button');
  b.dataset.icon = icon;
  b.title = `${m[0]!.toUpperCase()}${m.slice(1)} (Shift+${key.slice(3)})`;
  b.setAttribute('aria-label', m);
  b.onclick = () => setMark(m);
  $('marks').appendChild(b);
});

// ---- dynamics: Ctrl+D, then type one and Enter, or click one ----
const DYNAMICS = ['pppp', 'ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'ffff', 'fp', 'sf', 'sfz', 'rfz'];
const dynamicMenu = $('dynamic-menu'), dynamicEl = $<HTMLInputElement>('dynamic');
function closeDynamics() { dynamicMenu.hidden = true; $('dynamics').setAttribute('aria-expanded', 'false'); if (dynamicMenu.contains(document.activeElement)) (document.activeElement as HTMLElement).blur(); }
function setDynamic(text: string) {
  closeDynamics();
  if (entryOn) enter({ kind: 'dynamic', text }); else change({ kind: 'dynamic', text });
}
function openDynamics() {
  if (!dynamicMenu.hidden) return closeDynamics();
  if (!entryOn && !note && !range) return say('Select a note');
  const b = $('dynamics').getBoundingClientRect(), r = b.width ? b : { bottom: view().top, left: 8 }, now = entryOn ? undefined : note?.dynamic;
  dynamicMenu.hidden = false;
  dynamicMenu.style.top = `${r.bottom + 4}px`;
  dynamicMenu.style.left = `${Math.max(4, Math.min(r.left, innerWidth - dynamicMenu.offsetWidth - 4))}px`;
  $('dynamics').setAttribute('aria-expanded', 'true');
  document.querySelectorAll<HTMLElement>('#dynamic-list button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.text === now)));
  dynamicEl.value = now ?? '';
  dynamicEl.focus({ preventScroll: true });
  dynamicEl.select();
}
for (const d of [...DYNAMICS, '']) {
  const b = document.createElement('button');
  b.textContent = d || 'None';
  b.dataset.text = d;
  b.onclick = () => setDynamic(d);
  $('dynamic-list').append(b, ' ');
}
$('dynamics').onclick = openDynamics;
dynamicEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  e.stopPropagation();
  const text = dynamicEl.value.trim().toLowerCase();
  if (/^[fmnprsz]*$/.test(text)) setDynamic(text); else say('Not a dynamic');
});
dynamicMenu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeDynamics(); } });
document.addEventListener('pointerdown', (e) => { if (!dynamicMenu.hidden && !dynamicMenu.contains(e.target as Node) && e.target !== $('dynamics')) closeDynamics(); });
window.addEventListener('keydown', (e) => {
  if (!liveOn || e.altKey || typing(e)) return;
  const ctrl = e.ctrlKey || e.metaKey, m = !ctrl && e.shiftKey ? MARKS.find((x) => x[2] === e.code)?.[0] : undefined;
  if (ctrl && !e.shiftKey && e.key.toLowerCase() === 'd') { if (!e.repeat) openDynamics(); }
  else if (m && (entryOn || note || range)) { if (!e.repeat) setMark(m); }
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, { capture: true });
$('cross').onclick = () => { if (note || range) change({ kind: 'head', head: 'cross' }); else say('Select a note'); };
// ---- drums: while writing on a drum staff, a button for each, with desktop's letter ----
let drums: Drum[] | null = null;
function showDrums(d: Drum[] | null) {
  if (JSON.stringify(d) === JSON.stringify(drums)) return;
  drums = d;
  $('drums').hidden = !d?.length;
  $('drums').replaceChildren(...[...(d ?? [])].sort((a, b) => Number(!a.key) - Number(!b.key) || a.key.localeCompare(b.key)).map((x) => {
    const b = document.createElement('button'), key = document.createElement('b');
    b.textContent = x.name;
    key.textContent = x.key;
    if (x.key) b.append(' ', key);
    b.title = `${x.name}${x.key ? ` (${x.key})` : ''}. Shift adds it to the last one.`;
    b.dataset.pitch = String(x.pitch);
    b.onclick = (e) => typed((duration) => ({ kind: 'drum', drum: x.pitch, chord: e.shiftKey, duration, marks: [...marks] }));
    return b;
  }));
}
// ---- slurs, hairpins, cresc. and dim. ----
const line = (l: Line | 'slur') => { if (note || range) change(l === 'slur' ? { kind: 'slur' } : { kind: 'line', line: l }); else say('Select a note'); };
$('slur').onclick = () => line('slur');
document.querySelectorAll<HTMLElement>('#lines [data-line]').forEach((b) => { b.onclick = () => line(b.dataset.line as Line); });
window.addEventListener('keydown', (e) => {
  if (!liveOn || e.altKey || e.ctrlKey || e.metaKey || typing(e) || !(note || range)) return;
  const l = e.key === '<' ? 'cresc' : e.key === '>' ? 'dim' : e.code === 'KeyS' && !e.shiftKey ? 'slur' : null;
  if (!l) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (!e.repeat) line(l);
}, { capture: true });
for (let v = 0; v < 4; v++) {
  const b = document.createElement('button');
  b.dataset.icon = ['\uf391', '\uf392', '\uf393', '\uf394'][v];
  b.setAttribute('aria-label', `Voice ${v + 1}`);
  b.title = `Voice ${v + 1} (Ctrl+Alt+${v + 1})`;
  b.onclick = () => setVoice(v);
  $('voices').appendChild(b);
}
const nextDots = () => {
  if (selection()) { change({ kind: 'dot' }); return; }
  dots = (dots + 1) % 3;
  lengthSet = true;
  showLength();
};
/** What is typed goes to the entry cursor. As on desktop, a letter or rest typed with a note selected starts writing there. */
function typed(key: (d: string | null) => EntryKey) {
  if (!entryOn && !note) return;
  if (!entryOn) setEntry(true);
  enter(key(duration()));
  sign = 'none';
  showLength();
}
/** Switches at once, so that keys typed before the worker answers are already notes. */
function setEntry(on: boolean) {
  send({ type: 'entry', on, req: ++entryReq });
  entryOn = on;
  sign = 'none';
  lengthSet = !(on && note);
  marks = new Set(on ? note?.marks : []);
  if (on && note) { const i = LENGTHS.indexOf(note.wholeBar ? '1/4' : note.base); lengthNo = i < 0 ? 4 : i; dots = i < 0 || note.wholeBar ? 0 : Math.min(note.dots, 2); }
  showPlace(null, false);
}
$('write').onclick = () => setEntry(!entryOn);
$('dot').onclick = nextDots;
const tie = () => { if (entryOn) typed((d) => ({ kind: 'tie', duration: d })); else if (note || range) change({ kind: 'tie' }); };
$('tie').onclick = tie;
const tuplet = (count: number) => {
  if (!entryOn) { if (note || range) change({ kind: 'tuplet', count }); else say('Select a note'); return; }
  const d = duration(), inside = d && tupletBase(d, count);
  if (d && !inside) return say('Not possible');
  enter({ kind: 'tuplet', count, duration: d });
  if (inside) { lengthNo = LENGTHS.indexOf(inside); dots = 0; showLength(); }      // the notes to come go into it
};
$('tuplet').onclick = () => tuplet(3);
window.addEventListener('keydown', (e) => {
  const n = /^(?:Digit|Numpad)([2-9])$/.exec(e.code)?.[1];
  if (!liveOn || !n || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || typing(e)) return;
  e.preventDefault();                              // also nothing selected: not to another tab of the browser
  e.stopImmediatePropagation();
  if (!e.repeat) tuplet(Number(n));
}, { capture: true });
$('rest').onclick = () => typed((d) => ({ kind: 'rest', duration: d }));
showLength();

window.addEventListener('keydown', (e) => {
  const v = /^Digit([1-4])$/.exec(e.code)?.[1];
  if (!liveOn || !v || !e.ctrlKey || !e.altKey || typing(e)) return;
  e.preventDefault();
  setVoice(Number(v) - 1);
}, { capture: true });
window.addEventListener('keydown', (e) => {
  if (!liveOn || e.ctrlKey || e.metaKey || e.altKey || typing(e)) return;
  const digit = /^(?:Digit|Numpad)([0-7])$/.exec(e.code)?.[1];
  const step = 'cdefgab'.indexOf(e.key.toLowerCase());
  if (e.code === 'KeyN' && !e.repeat) setEntry(!entryOn);
  else if (digit && digit !== '0') setLength(Number(digit) - 1);
  else if (e.key === '.' || e.code === 'NumpadDecimal') nextDots();
  else if (e.key === '+' || e.key === '-' || e.key === '=') setSign(e.key === '+' ? 'sharp' : e.key === '-' ? 'flat' : 'natural');
  else if (e.code === 'KeyT' && (entryOn || note || range)) { if (!e.repeat) tie(); }
  else if (!entryOn && !note) return;
  else if (digit === '0') $('rest').click();
  else if (e.key.length === 1 && step >= 0) typed((d) => ({ kind: 'note', step, chord: e.shiftKey, duration: d, accidental: sign, marks: [...marks] }));
  else if (e.key.length === 1 && (entryOn ? drums?.some((d) => d.key && d.key.toUpperCase() === e.key.toUpperCase()) : note?.staffKind === 'drums' && e.key.toUpperCase() === 'H')) {
    typed((d) => ({ kind: 'drum', drum: e.key.toUpperCase(), chord: e.shiftKey, duration: d, marks: [...marks] }));
  }
  else if (!entryOn) return;
  else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') enter({ kind: 'move', by: e.code === 'ArrowLeft' ? -1 : 1 });
  else if (e.code === 'Escape') setEntry(false);
  else return;
  e.preventDefault();
}, { capture: true });
window.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  if (!liveOn || !(e.ctrlKey || e.metaKey) || e.altKey || (key !== 'z' && key !== 'y') || typing(e)) return;
  e.preventDefault();
  send({ type: 'undo', redo: key === 'y' || e.shiftKey });
}, { capture: true });
// As on desktop: a screen up or down, the start and the end. With nothing selected, the arrows scroll too.
window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || typing(e) || e.target instanceof HTMLSelectElement) return;
  const by = (x: number, y: number) => scoreEl.scrollBy(x, y), down = !lineView && (scrollsDown() || !sideways);
  const screen = (d: 1 | -1) => (down ? by(0, d * scoreEl.clientHeight * 0.9) : by(d * scoreEl.clientWidth * 0.9, 0));
  if (e.code === 'PageDown') screen(1);
  else if (e.code === 'PageUp') screen(-1);
  else if (e.code === 'Home') scoreEl.scrollTo(0, 0);
  else if (e.code === 'End') scoreEl.scrollTo(sideways || lineView ? scoreEl.scrollWidth : scoreEl.scrollLeft, scoreEl.scrollHeight);
  else if (note || range || textNow || signNow || entryOn) return;
  else if (e.code === 'ArrowDown') by(0, 40);
  else if (e.code === 'ArrowUp') by(0, -40);
  else if (e.code === 'ArrowRight') by(40, 0);
  else if (e.code === 'ArrowLeft') by(-40, 0);
  else return;
  e.preventDefault();
});
// A button that keeps the focus would also react to the space bar.
for (const bar of [document.querySelector('header')!, document.querySelector('footer')!, $('comments'), $('speed-popup'), $('mixer'), $('palette')]) bar.addEventListener('click', (e) => { const b = (e.target as Element).closest<HTMLElement>('button, summary'); b?.blur(); });

// Unsent edits live only in this tab.
window.addEventListener('beforeunload', (e) => { if (liveStatus?.pending) e.preventDefault(); });

pagesEl.addEventListener('dblclick', (ev) => {       // on a syllable: edit it
  const canvas = ev.target instanceof HTMLCanvasElement ? ev.target : null;
  if (!canvas || !mayEdit() || entryOn || playing) return;
  lyricShown = null;
  send({ type: 'lyricOpen', seq: ++lyricSeq, at: { ...pointAt(canvas, ev) } });
});
pagesEl.addEventListener('click', (ev) => {
  const canvas = ev.target instanceof HTMLCanvasElement ? ev.target : null;
  if (!canvas || !timeline) return;
  send({ type: 'hit', gen, req: ++hitReq, ...pointAt(canvas, ev), shift: ev.shiftKey, ctrl: ev.ctrlKey || ev.metaKey, playing });
});

// For tests. `newAudio` swaps the audio controller (render-audio.mjs: an OfflineAudioContext instead of a real one).
(window as unknown as { __player: object }).__player = {
  startTick: () => startTick,
  speed: () => speed,
  mix: () => lastMix,
  setPositionMs, play: () => setPlaying(true), pause: () => setPlaying(false),
  gen: () => gen,
  live: () => liveStatus,
  note: () => note,
  range: () => range,
  text: () => textNow,
  sign: () => signNow,
  several: () => several,
  line: () => lineView,
  zoom: () => zoom,
  lyric: () => (lyricOn ? { at: lyricAt, value: lyricEl.value, ready: lyricShown !== null } : null),
  place: () => (entryOn ? { place } : null),
  noteReplies: () => noteReplies,
  others: () => others,
  pageText: (i: number) => { const e = entries[i]; return e?.data && !e.stale && !e.requested ? JSON.stringify(e.data.draw) : null; },
  seekTo: (ms: number) => userSeek(ms, true),
  newAudio: (opts: AudioOptions) => { audio = new AudioController((m, t) => send(m, t ?? []), opts); wireAudio(audio); return audio; },
  audio: () => audio,
  noteTimes: () => spans.map((s) => s[2]),
  state: () => ({ posMs, playing, waiting, totalMs: timeline?.totalMs ?? 0, spans: spans.length }),
};
setMetronome(metronome);
readySound();

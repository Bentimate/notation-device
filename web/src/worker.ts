/// <reference lib="webworker" />
import { Sounds } from './sounds';
import { tupletBase, NoteEntry, type EntryEngine } from './entry';
import { LiveScore } from './live';
import { MAX_ALSO, MAX_PASTE, type Command, type Line, type Mark, type Spot, type TextStyle } from './protocol';
import { commentAnchor, commentAt, commentPlaces, followMusic } from './commentplace';
import type { ApplyResult, SyncEngine } from './sync';
import type { MixLevels, Change, AudioEvent, AudioStats, AudioTrack, CursorSpan, FromWorker, HitResult, LineSize, LoadInfo, NoteInfo, PageData, PlaceInfo, RangeInfo, RangeMove, Timeline, ToWorker, LyricInfo, LyricKey, Other, Drum, SymbolEdit, SymbolInfo, InstrumentList, NewScore, Part, PartList, SoundGroup, TextInfo, SignInfo } from './types';

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);

// Minimal view of the Embind module (engine/src/bindings.cpp).
interface SessionApi extends EntryEngine {
  loadScore(path: string): string;
  instruments(): string;
  partList(): string;
  partOf(item: string): string;
  newScore(options: string, path: string): string;
  pageCount(): number;
  setView(line: boolean): string;
  viewSize(): string;
  cursorAt(utick: number): string;
  renderPage(i: number): string;
  timeline(): string;
  cursorTable(): string;
  hitTest(page: number, x: number, y: number): string;
  textInfo(id: string): string;
  newText(target: string, style: string): string;
  textAtPoint(page: number, x: number, y: number): string;
  signAt(page: number, x: number, y: number): string;
  signInfo(key: string): string;
  noteAt(page: number, x: number, y: number): string;
  noteInfo(id: string): string;
  rangeInfo(a: string, b: string): string;
  barRange(tick: number, staff: number): string;
  wholeBars(first: string, last: string): string;
  rangeStep(a: string, b: string, how: string): string;
  copyRange(a: string, b: string): string;
  tieInfo(target: string, last: string, wholeChord: boolean): string;
  markInfo(target: string, last: string): string;
  lineInfo(target: string, last: string): string;
  symbolInfo(target: string, last: string): string;
  timeProblem(target: string, time: string): string;       // why it can't be had, or ''
  headInfo(target: string, last: string, head: string): string;
  setSpeed(speed: number): void;
  audioSettings(): string;
  lyricInfo(target: string, verse: number, by: number): string;
  lyricHit(page: number, x: number, y: number): string;
  commandId(id: string): string;
  save(path: string): string;
  applyCommand(json: string): string;
  undoLast(): string;
  contentHash(): string;
  musicHash(): string;
}
// engine/src/audio/audio.cpp: desktop's audio main side (Playback/Player) over the web RPC channel.
interface AudioApi {
  setCallback(cb: (json: string) => void): void;
  start(sampleRate: number): void;
  receive(bytes: Uint8Array): void;
  prepare(onlyTrack: number): string;
  statsJson(): string;
  play(): void; pause(): void; stop(): void; seek(ms: number): void;
  ring(note: string): boolean;
  setMetronome(on: boolean): void;
  clearLevels(): void;
  tracksJson(): string;
  refresh(scale: number): boolean;
  sounds(): string;                      // ["bank/program", ...] that the score needs
  soundsOf(noteId: string): string;
  setLevel(key: string, db: number, muted: boolean, sound: string): void;
  setMasterLevel(db: number): void;
}
interface ScoreModule {
  FS: { mkdir(p: string): void; writeFile(p: string, d: Uint8Array): void; unlink(p: string): void; readFile(p: string): Uint8Array };
  Session: { create(res: string): SessionApi | null; fontFiles(): string };
  Audio: { create(): AudioApi };
  main_worker_rpcSend?: (bytes: Uint8Array) => void;
}

let mod: ScoreModule;
let session: SessionApi;
let gen = 0;

function mkdirs(dir: string) {
  let cur = '';
  for (const part of dir.split('/').filter(Boolean)) {
    cur += '/' + part;
    try { mod.FS.mkdir(cur); } catch { /* exists */ }
  }
}

async function init() {
  const t0 = performance.now();
  post({ type: 'status', text: 'Loading' });
  const base = new URL('/', self.location.href).href;
  const factory = (await import(/* @vite-ignore */ base + 'engine/score.js')).default as
    (o?: object) => Promise<ScoreModule>;
  const modP = factory({ locateFile: (f: string) => base + 'engine/' + f });

  // Everything in the manifest goes to MEMFS /res (fonts, styles, instruments, ...).
  const manifest = (await (await fetch(base + 'res/manifest.json')).json()) as { path: string; size: number }[];
  const blobs: Uint8Array[] = new Array(manifest.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < manifest.length) {
      const k = next++;
      const e = manifest[k]!;
      const r = await fetch(base + 'res/' + e.path);
      if (!r.ok) throw new Error(`resource ${e.path}: HTTP ${r.status}`);
      blobs[k] = new Uint8Array(await r.arrayBuffer());
      if (++done % 10 === 0) post({ type: 'status', text: `Loading ${Math.round(100 * done / manifest.length)}%` });
    }
  };
  await Promise.all([Promise.all(Array.from({ length: 8 }, worker)), modP.then((m) => { mod = m; })]);
  manifest.forEach((e, k) => {
    mkdirs('/res/' + e.path.split('/').slice(0, -1).join('/'));
    mod.FS.writeFile('/res/' + e.path, blobs[k]!);
  });
  mkdirs('/scores');
  const s = mod.Session.create('/res');
  if (!s) throw new Error('Session.create failed');
  session = s;
  post({ type: 'ready', fonts: JSON.parse(mod.Session.fontFiles()), initMs: performance.now() - t0 });
}

const ready = init().catch((e) => post({ type: 'error', message: 'init: ' + (e instanceof Error ? e.message : String(e)) }));

// ---- audio: the main side of MuseScore's audio RPC (engine/src/audio), talking to the worklet over a port ----
const POS_THROTTLE_MS = 33;
const postAudio = (ev: AudioEvent) => post({ type: 'audio', ev });
let audio: AudioApi | null = null;
let rpcPort: MessagePort | null = null;
let audioGen = 0;               // generation of the score the audio tracks belong to
let prepareStart = 0, modelMs = 0;
let lastPrepared: { tracks: AudioTrack[]; stats: AudioStats } | null = null;
let soundsStarted: Promise<void> = Promise.resolve();   // the SoundFont's lists are on their way to the worklet (in order, so before any track)
let soundsReady = false;
let latestPos: Uint8Array | null = null;
let posTimer: ReturnType<typeof setTimeout> | null = null;

function deliver(bytes: Uint8Array) {
  try { audio?.receive(bytes); } catch (e) { postAudio({ kind: 'error', message: 'rpc: ' + (e instanceof Error ? e.message : String(e)) }); }
}

// The engine reports its position once per 128-frame quantum (375 Hz). Keep only the newest frame and hand
// it to the engine side ~30 times a second; everything else is delivered at once, in order.
function onAudioFrame(bytes: Uint8Array) {
  if (bytes[0] === 2 && bytes[1] === 106) {   // stream message, PlaybackPositionStream (irpcchannel.h StreamName)
    latestPos = bytes;
    posTimer ??= setTimeout(() => { posTimer = null; const f = latestPos; latestPos = null; if (f) deliver(f); }, POS_THROTTLE_MS);
    return;
  }
  if (latestPos) { const f = latestPos; latestPos = null; deliver(f); }      // in order: a pause comes after the positions before it
  deliver(bytes);
}

let sounds: Sounds | null = null;
const listed = (json: string) => JSON.parse(json) as string[];

let mix: MixLevels | null = null;
const heard: Record<string, string> = {};          // the sound that each track got: another one is loaded first, and this one stays until then
function applyMix() {
  if (!audio || !mix) return;
  audio.clearLevels();
  audio.setMasterLevel(mix.master);
  const wanted: string[] = [];
  for (const [key, t] of Object.entries(mix.tracks)) {
    if (!t.sound || sounds?.has([t.sound])) heard[key] = t.sound; else wanted.push(t.sound);
    audio.setLevel(key, t.db, t.muted, heard[key] ?? '');
  }
  if (wanted.length && soundsReady) void sounds!.need(wanted).then(applyMix, (e) => console.warn('[audio] sound', e));
}

async function audioInit(port: MessagePort, sampleRate: number, soundsUrl: string) {
  await ready;
  audio = mod.Audio.create();
  const mine = sounds = new Sounds(soundsUrl, port);
  soundsReady = false;
  for (const k of Object.keys(heard)) delete heard[k];
  audio.setMetronome(metronome);
  applyMix();
  rpcPort = port;
  let started!: () => void;
  soundsStarted = new Promise<void>((res) => { started = res; });
  const t0 = performance.now();
  mod.main_worker_rpcSend = (bytes) => { const c = bytes.slice(); port.postMessage(c, [c.buffer]); };
  audio.setCallback((json) => {
    const e = JSON.parse(json) as { type: string; [k: string]: unknown };
    if (e.type === 'pos') postAudio({ kind: 'pos', ms: e.ms as number });
    else if (e.type === 'status') postAudio({ kind: 'status', status: e.status as number });
    else if (e.type === 'error') postAudio({ kind: 'error', message: String(e.message) });
    else if (e.type === 'sounds') postAudio({ kind: 'sounds', groups: e.groups as SoundGroup[] });
    else if (e.type === 'engine') {
      // EngineInit answered: the lists of the SoundFont (the engine parses them before it answers anything after it)
      void mine.start().then(() => {
        soundsReady = true;
        applyMix();
        postAudio({ kind: 'engine', initMs: performance.now() - t0 });
        started();
      }, (err) => postAudio({ kind: 'error', message: String(err) }));   // soundsStarted stays pending: no tracks without them
    } else if (e.type === 'prepared') {
      const tracks = (e.tracks as AudioTrack[] | undefined) ?? lastPrepared?.tracks ?? [];
      postAudio({ kind: 'prepared', gen: audioGen, tracks, stats: JSON.parse(audio!.statsJson()) as AudioStats,
                  modelMs, sendMs: 0, addMs: performance.now() - prepareStart });
    }
  });
  audio.start(sampleRate);                 // registers the EngineRunning handler before any frame is read
  port.onmessage = (ev: MessageEvent<Uint8Array>) => onAudioFrame(ev.data);
}

/** New notes for the tracks that are there. False: they have to be made. */
function refresh(scale: number): boolean {
  if (!audio || !lastPrepared || !audio.refresh(scale)) return false;
  lastPrepared = { tracks: JSON.parse(audio.tracksJson()) as AudioTrack[], stats: JSON.parse(audio.statsJson()) as AudioStats };
  return true;
}

/** All that the score and the mixer need now. */
const wantedSounds = () => [...listed(audio!.sounds()), ...Object.values(mix?.tracks ?? {}).map((t) => t.sound).filter(Boolean)];

async function audioPrepare(gen: number, only: number) {
  await soundsStarted;
  const mine = sounds;
  if (!audio || !mine) return;
  applyMix();
  try {
    // again, because the score may have been edited meanwhile
    for (let need = wantedSounds(); !mine.has(need); need = wantedSounds()) await mine.need(need, (loaded, total) => postAudio({ kind: 'sf', loaded, total }));
  } catch (e) { if (mine === sounds) postAudio({ kind: 'error', message: String(e) }); return; }
  if (mine !== sounds) return;                       // the page started another engine
  const sameScore = audioGen === gen;
  audioGen = gen;
  prepareStart = performance.now();
  if (sameScore && only < 0 && refresh(1)) {
    postAudio({ kind: 'prepared', gen, ...lastPrepared!, modelMs: performance.now() - prepareStart, sendMs: 0, addMs: 0 });
    return;
  }
  const tracks = JSON.parse(audio.prepare(only)) as AudioTrack[];
  modelMs = performance.now() - prepareStart;
  prepareStart = performance.now();
  lastPrepared = { tracks, stats: JSON.parse(audio.statsJson()) as AudioStats };
}

// ---- live editing: the engine as the sync client sees it, and what the page needs to redraw ----
let live: LiveScore | null = null;
let selected: string | null = null;
let picks: string[] = [];                          // with Ctrl+click; they count while the last one is what is selected
const several = () => (!range && picks.length > 1 && picks.at(-1) === selected ? picks : null);
const infoOf = (id: string) => JSON.parse(session.noteInfo(id)) as NoteInfo;
let range: { a: string; b: string } | null = null;  // selected instead: everything between two corners
let reselectBar: RangeInfo | null = null;             // the same for a range, whose bars a new time signature replaces
let reselect: NoteInfo | null = null;              // as it was before an edit of ours
let entry: NoteEntry | null = null;                // while writing notes
let startLength = '1/4';                           // of the note where writing began
let lyric: { ids: string[]; verse: number } | null = null;      // while typing lyrics: the note and the verse
let lyricSeq = 0;                                  // the page's last key, sent back with every answer
let entryReq = 0;                                  // the page's last switch, sent back with every answer
let lastHit: { tick: number; staff: number } | null = null;
let loaded: LoadInfo;                              // of the last load
const lastPage = new Map<number, string>();        // what the main thread shows, to skip pages that didn't change
let timingTimer: ReturnType<typeof setTimeout> | null = null;
const author = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');
let edits = 0;
const nextId = () => `${author}-${++edits}`;

const engine: SyncEngine = {
  load(bytes) {
    otherParts = true;
    mod.FS.writeFile('/scores/score.mscz', bytes);
    loaded = JSON.parse(session.loadScore('/scores/score.mscz')) as LoadInfo;
    if (!loaded.ok) throw new Error('load: ' + (loaded.error ?? 'failed'));
    loaded.pages = session.pageCount();
  },
  save() {
    const r = JSON.parse(session.save('/scores/out.mscz')) as { ok: boolean; error?: string };
    if (!r.ok) throw new Error('save: ' + r.error);
    return mod.FS.readFile('/scores/out.mscz').slice();
  },
  apply(cmd) {
    if (cmd.type === 'setInstruments') {
      otherParts = true;
      const s = mySpot(), id = s && session.partOf(s.kind === 'select' ? s.a : s.id), p = id && partList().parts.find((x) => x.id === id);
      if (p && !cmd.id.startsWith(author)) myPart = p;
    }
    // our own edit may give the same music other ids: the comments on it follow
    const follow = live && cmd.id.startsWith(author) && (cmd.type === 'setTime' || cmd.type === 'setVoice') ? followMusic(session, live.comments) : null;
    const r = JSON.parse(session.applyCommand(JSON.stringify(cmd))) as ApplyResult;
    if (follow && r.ok) for (const c of follow(cmd.type === 'setVoice' ? cmd.voice : undefined)) live!.comment(c);
    if (!r.ok && !r.skipped) throw new Error(`${cmd.type}: ${r.error}`);
    return r;
  },
  undo() {
    const r = JSON.parse(session.undoLast()) as { ok: boolean; error?: string };
    if (!r.ok) throw new Error('undo: ' + r.error);
  },
  hash: () => session.contentHash(),
  music: () => session.musicHash(),
};

const partList = () => JSON.parse(session.partList()) as PartList;
let otherParts = false;                            // the instruments may have changed since
let partsWere = '';
let myPart: Part | null = null;                    // where we were when somebody changed the instruments
/** The part we were on is gone: whatever we did there is over. And other parts need other sounds. */
function checkParts() {
  if (!otherParts) return;
  otherParts = false;
  const { parts } = partList(), now = parts.map((p) => `${p.id} ${p.instrument}`).join();
  if (myPart && !parts.some((p) => p.id === myPart!.id)) {
    if (entry) setEntry(false);
    if (lyric) { lyric = null; post({ type: 'lyric', seq: lyricSeq, lyric: null }); }
    post({ type: 'notice', text: `${myPart.name} was removed`, refused: true });
  }
  myPart = null;
  if (now !== partsWere) { audioGen = 0; post({ type: 'newParts' }); }      // 0: make all tracks again
  partsWere = now;
}

let speed = 1;                                     // of playback, for ourselves; every score opens at 1
function timing() {
  const tl = JSON.parse(session.timeline()) as Timeline & { ok?: boolean };
  const ct = JSON.parse(session.cursorTable()) as { ok?: boolean; spans?: CursorSpan[] };
  return { timeline: tl.ok === false ? null : tl, spans: ct.spans ?? [] };
}
function postOpened(loadMs: number) {
  gen++;
  lastPage.clear();
  otherParts = false; myPart = null;
  partsWere = partList().parts.map((p) => `${p.id} ${p.instrument}`).join();
  post({ type: 'opened', gen, mixer: session.audioSettings(), info: loaded, line: lineSize(), loadMs, ...timing() });
  commentsWere = '[]';
  postComments();
}
function postSelected() {
  if (selected || range) selectedText = selectedSign = null;
  if (selectedText) return postText();
  if (selectedSign) return postSign();
  if (range) {
    let r = JSON.parse(session.rangeInfo(range.a, range.b)) as RangeInfo;
    if (!r.ok && reselectBar) {                    // the bar that begins there now
      const at = (staff: number) => JSON.parse(session.barRange(reselectBar!.tick, staff)) as RangeInfo;
      const top = at(reselectBar.staff), bottom = at(reselectBar.staff + reselectBar.staves - 1);
      if (top.ok && bottom.ok) r = JSON.parse(session.rangeInfo(top.a, bottom.b)) as RangeInfo;
      if (r.ok) range = { a: r.a, b: r.b };
    }
    if (!timeWaits()) reselectBar = null;
    if (!r.ok) range = null;                       // someone deleted a corner
    return post({ type: 'range', range: r.ok ? r : null });
  }
  if (several()) {
    const there = picks.map(infoOf).filter((n) => n.ok);         // the others are deleted, or were replaced
    if (there.length) {
      picks = there.map((n) => n.id);
      selected = picks.at(-1)!;
      reselect = null;
      return post(there.length > 1 ? { type: 'several', notes: there } : { type: 'note', note: there[0]! });
    }
  }
  if (!selected) return;
  let n = JSON.parse(session.noteInfo(selected)) as NoteInfo;
  if (!n.ok && reselect) {                         // our own edit replaced it: what is in its place now?
    const p = JSON.parse(session.placeAt(reselect.tick, reselect.staff * 4 + reselect.voice)) as PlaceInfo;
    if (p.ok && p.type !== 'empty' && p.tick === reselect.tick) n = JSON.parse(session.noteInfo(p.id)) as NoteInfo;
  }
  reselect = null;
  selected = n.ok ? n.id : null;                   // null: someone deleted it
  post({ type: 'note', note: n.ok ? n : null });
}
// ---- where everyone is ----
function mySpot(): Spot | null {
  if (lyric) return { kind: 'lyric', id: lyric.ids[0]!, verse: lyric.verse };
  const p = entry?.place;
  if (p) return { kind: 'write', id: p.id, voice: p.track % 4 };
  if (range) return { kind: 'select', ...range };
  const more = several();
  return selected ? { kind: 'select', a: selected, ...(more ? { also: more.slice(0, -1).slice(-MAX_ALSO) } : {}) } : null;
}
function boxesOf(s: Spot | null): Other['boxes'] {
  if (!s) return [];
  if (s.kind === 'lyric') {
    const l = lyricInfo(s.id, s.verse, 0);
    if (!l.ok) return [];
    const size = l.points * (1200 / 72), w = Math.max(l.w, size);
    return [{ page: l.page, x: l.x - w / 2, y: l.base - size, w, h: size * 1.3 }];
  }
  if (s.kind === 'select' && s.also) return [s.a, ...s.also].flatMap((a) => boxesOf({ kind: 'select', a }));
  const i = s.kind === 'write' ? JSON.parse(session.placeInfo(s.id, '0/1', 0, s.voice)) as PlaceInfo
    : s.b ? JSON.parse(session.rangeInfo(s.a, s.b)) as RangeInfo : JSON.parse(session.noteInfo(s.a)) as NoteInfo;
  if (!i.ok) return [];
  if ('boxes' in i) return i.boxes;
  return i.page === undefined ? [] : [{ page: i.page, x: i.x, y: i.y, w: i.w, h: i.h }];
}
function postOthers() {
  post({ type: 'others', others: [...(live?.others.values() ?? [])].map((p) => ({ colour: p.colour, name: p.name, kind: p.at?.kind ?? null, boxes: boxesOf(p.at) })) });
}
let workNo = 0;                                    // the last edit that the page waits for
/** Tells the page once nothing of ours is left to do. Offline that could take forever, so there it counts as done. */
function tellWorked() {
  if (!workNo || (live?.online && (nextSymbols.length || live.client.pending.some((p) => p.waits)))) return;
  post({ type: 'worked', n: workNo });
  workNo = 0;
}
/** Its size, or null for pages. */
function lineSize(): LineSize | null {
  const v = JSON.parse(session.viewSize()) as LineSize & { line: boolean };
  return v.line ? { width: v.width, height: v.height } : null;
}
let commentsWere = '[]';
function postComments() {
  if (!live) { if (commentsWere !== '[]') post({ type: 'comments', list: [] }); commentsWere = '[]'; return; }
  const list = commentPlaces(session, live.comments, live.name), text = JSON.stringify(list);
  if (text === commentsWere) return;
  commentsWere = text;
  post({ type: 'comments', list });
}
function postChanged(layoutOnly = false, at?: CursorAt) {
  for (const i of lastPage.keys()) if (i >= session.pageCount()) lastPage.delete(i);
  post({ type: 'changed', gen, pages: session.pageCount(), line: lineSize(), ...(layoutOnly ? { layoutOnly } : {}), ...(at ? { at } : {}) });
  postComments();
}
type CursorAt = { page: number; x: number; y: number };
/** Everything on the pages lies elsewhere, but the music is the same. */
function setView(line: boolean, at?: CursorAt) {
  type Box = CursorAt & { h: number; ok?: boolean };
  let h: HitResult | null = null;
  for (let d = 0; at && d < 12000 && !h?.ok; d += 400) {        // nothing there: the nearest music above or below
    for (const y of [at.y - d, at.y + d]) {
      const t = JSON.parse(session.hitTest(at.page, at.x, y)) as HitResult;
      if (t.ok) { h = t; at.y = y; break; }
    }
  }
  const from = h?.ok ? JSON.parse(session.cursorAt(h.utick)) as Box : null;
  session.setView(line);
  if (!gen) return;
  lastPage.clear();
  const to = h?.ok ? JSON.parse(session.cursorAt(h.utick)) as Box : null;
  // the same staff too: as far down the system as it was
  postChanged(true, to && from && to.ok !== false && from.ok !== false ? { page: to.page, x: to.x, y: to.y + (at!.y - from.y) * to.h / from.h } : undefined);
  postSelected();
  entry?.refresh();
  if (lyric) postLyric();
  postOthers();
  post({ type: 'timing', gen, speed, ...timing() });
}
function scoreChanged() {
  postChanged();
  checkParts();
  postSelected();
  entry?.refresh();
  if (lyric) postLyric();
  postWriting();
  postOthers();
  live?.moved();
  if (timingTimer) clearTimeout(timingTimer);
  timingTimer = setTimeout(() => { timingTimer = null; post({ type: 'timing', gen, speed, ...timing() }); }, 400);
  if (nextSymbols.length && !timeWaits()) putSymbol(nextSymbols.shift()!);
  tellWorked();
}
function leave() {
  if (speed !== 1) session.setSpeed(speed = 1);
  live?.close();
  live = null;
  postComments();
  selected = range = selectedText = selectedSign = writing = null;
  nextSymbols = [];
  lastHit = null;
  setEntry(false);
  postOthers();
  if (lyric) { lyric = null; post({ type: 'lyric', seq: lyricSeq, lyric: null }); }
  if (timingTimer) { clearTimeout(timingTimer); timingTimer = null; }
}

// ---- lyrics: a field on the page, one edit per key that ends a syllable ----
const lyricInfo = (id: string, verse: number, by: number) => JSON.parse(session.lyricInfo(id, verse, by)) as LyricInfo;
function goLyric(l: LyricInfo) {
  lyric = { ids: l.ids, verse: l.verse };
  range = null;
  selected = l.ids[1] ?? l.ids[0]!;                // the note, so that it is selected when the field closes
}
/** The field's place now: somebody may have moved or deleted its note. */
function postLyric() {
  const l = lyric!.ids.map((id) => lyricInfo(id, lyric!.verse, 0)).find((x) => x.ok);
  if (l) lyric!.ids = l.ids; else { lyric = null; post({ type: 'notice', text: 'That note is gone' }); }
  post({ type: 'lyric', seq: lyricSeq, lyric: l ?? null });
}
function openLyric(at?: { page: number; x: number; y: number }) {
  const from = at || !live ? undefined : range ? rangeNow()?.start : selected;
  const l = !live ? null : at ? JSON.parse(session.lyricHit(at.page, at.x, at.y)) as LyricInfo : from ? lyricInfo(from, 0, 0) : null;
  lyric = null;
  const t = at && !l?.ok ? JSON.parse(session.textAtPoint(at.page, at.x, at.y)) as TextInfo : null;
  if (t?.ok) { post({ type: 'lyric', seq: lyricSeq, lyric: null }); selectText(t.id); return openText(); }
  if (!l?.ok) { if (!at) post({ type: 'notice', text: 'Select a note' }); return post({ type: 'lyric', seq: lyricSeq, lyric: null }); }
  if (entry) setEntry(false);
  goLyric(l);
  postSelected();
  postLyric();
}
function lyricKey(k: LyricKey) {
  // stopping in the middle of a word: the hyphen typed last goes away
  if (lyric && !k.text && !k.join && !['next', 'back'].includes(k.go) && lyric.ids.map((id) => lyricInfo(id, lyric!.verse, 0)).find((x) => x.ok)?.loose) k = { ...k, join: 'none' };
  if (!live || !lyric) return;                     // behind the last note: what is typed there goes nowhere
  const { ids, verse } = lyric, id = ids.find((x) => isSafe(x) && lyricInfo(x, verse, 0).ok);
  let changed = false;
  if (k.text !== undefined || k.join) {
    if (!id) {
      notYet();
      const l = lyricInfo(ids[0]!, verse, 0);
      return post({ type: 'lyric', seq: lyricSeq, lyric: l.ok ? { ...l, text: k.text ?? l.text } : null });
    }
    const r = live.edit({ id: nextId(), type: 'setLyric', target: id, verse, ...(k.text !== undefined ? { text: k.text } : {}), ...(k.join ? { join: k.join } : {}) });
    changed = r.ok || !!r.dirty;
    if (!r.ok && r.error !== 'no change') notPossible(r.error);
  }
  const from = id ?? ids[0]!;
  if (k.go === 'close') lyric = null;
  else if (k.go === 'next' || k.go === 'back') {
    const l = lyricInfo(from, verse, k.go === 'next' ? 1 : -1);
    if (l.ok) goLyric(l);
    else if (k.go === 'next') { lyric = null; post({ type: 'notice', text: 'No more notes' }); }
  } else {
    const to = verse + (k.go === 'verseDown' ? 1 : -1);
    if (to >= 0 && to < 32 && lyricInfo(from, to, 0).ok) goLyric(lyricInfo(from, to, 0));
  }
  if (changed) scoreChanged(); else postSelected();
  if (!lyric) post({ type: 'lyric', seq: lyricSeq, lyric: null }); else if (!changed) postLyric();
}

// ---- writing notes ----
/** The cursor was put on a note or rest: select it, so that what changes is what is marked. */
let metronome = false;
/** The note sounds, for ourselves only; not while the score plays, or before the sounds are loaded. */
let ringing: string | null = null;
function ring(id: string | null) {
  ringing = id;
  if (!id || !audio || !soundsReady) return;
  try {
    const need = listed(audio.soundsOf(id));
    if (sounds!.has(need)) audio.ring(id);
    else void sounds!.need(need).then(() => { if (ringing === id) ring(id); }, (e) => console.warn('[audio] sound', e));      // a technique that is new in the score
  } catch (e) { console.warn('[audio] ring', e); }       // no sound is no reason to stop
}
// ---- texts: one is selected, or being written in the box ----
let selectedText: string | null = null, textSeq = 0;
let writing: { id: string } | { target: string; style: TextStyle } | null = null;
const textInfo = (id: string) => JSON.parse(session.textInfo(id)) as TextInfo;
function postText(picked = false) {
  const t = selectedText ? textInfo(selectedText) : null;
  if (!t?.ok) selectedText = null;                 // someone deleted it
  post({ type: 'text', text: t?.ok ? t : null, picked });
}
function selectText(id: string, picked = false) {
  nextSymbols = [];
  range = selected = null;
  picks = [];
  selectedText = id;
  selectedSign = null;
  post({ type: 'note', note: null });
  postText(picked);
}
// ---- signs: dynamics, slurs, repeats and so on; a click selects one, Delete takes it away ----
let selectedSign: string | null = null;            // the engine's key for it
const signInfo = (key: string) => JSON.parse(session.signInfo(key)) as SignInfo;
const signAt = (page: number, x: number, y: number) => JSON.parse(session.signAt(page, x, y)) as SignInfo;
function postSign(picked = false) {
  const s = selectedSign ? signInfo(selectedSign) : null;
  if (!s?.ok) selectedSign = null;                 // someone deleted it
  post({ type: 'sign', sign: s?.ok ? s : null, picked });
}
function selectSign(key: string, picked = false) {
  nextSymbols = [];
  range = selected = selectedText = null;
  picks = [];
  selectedSign = key;
  post({ type: 'note', note: null });
  postSign(picked);
}
function deleteSign() {
  const s = signInfo(selectedSign!);
  if (!s.ok) return postSign();
  if (!isSafe(s.command.target)) return notYet();
  if (s.command.type === 'setTime') {              // for everyone at once, when the server has numbered it
    if (timeWaits()) return notYet();
    if (s.bar === 1) return post({ type: 'notice', text: 'The first bar needs one', refused: true });
    const problem = session.timeProblem(s.command.target, '');
    if (problem) return notPossible(problem);
  }
  const r = live!.edit({ id: nextId(), ...s.command });
  if (r.waits) {
    if (!live!.online) post({ type: 'notice', text: 'Waiting for connection', refused: true });
    return;
  }
  if (r.ok || r.dirty) scoreChanged();
  if (!r.ok && r.error !== 'no change') notPossible(r.error);
}
/** The place of the box now: somebody may have moved or deleted what it belongs to. */
function postWriting() {
  if (!writing) return;
  const t = 'id' in writing ? textInfo(writing.id) : JSON.parse(session.newText(writing.target, writing.style)) as TextInfo;
  if (!t.ok) { writing = null; post({ type: 'notice', text: 'That place is gone', refused: true }); }
  post({ type: 'text', text: t.ok ? t : null, seq: textSeq });
}
const isFrame = (s: TextStyle) => ['title', 'subtitle', 'composer', 'lyricist'].includes(s);
function openText(style?: TextStyle) {
  writing = null;
  const no = (text: string) => { post({ type: 'notice', text, refused: true }); post({ type: 'text', text: null, seq: textSeq }); };
  if (!live) return no('Nothing selected');
  if (!style) {
    if (!selectedText) return no('Nothing selected');
    writing = { id: selectedText };
  } else {
    if (entry) setEntry(false);
    const frame = isFrame(style), at = frame ? '' : range ? (JSON.parse(session.symbolInfo(range.a, range.b)) as SymbolInfo).at : selected;
    const t = at || frame ? JSON.parse(session.newText(at ?? '', style)) as TextInfo : null;
    if ((!at && !frame) || !t?.ok) return no(frame ? 'Not in continuous view' : 'Nothing selected');
    writing = t.id ? { id: t.id } : { target: at ?? '', style };      // a place has one rehearsal mark
  }
  if (!isSafe('id' in writing ? writing.id : writing.target)) { writing = null; return no('Still saving, try again'); }
  postWriting();
}
function putText(at: NonNullable<typeof writing>, text: string) {
  const r = live!.edit({ id: nextId(), type: 'setText', text, ...('id' in at ? { target: at.id } : { target: at.target, style: at.style, another: true as const }) });
  if (r.ok) { const id = text ? r.created || ('id' in at ? at.id : null) : null; if (id) selectText(id); else if ('id' in at) selectedText = null; }
  if (r.ok || r.dirty) scoreChanged();
  if (r.ok && !text) post({ type: 'text', text: null });
  if (!r.ok && r.error !== 'no change') notPossible(r.error);
}
function closeText(text?: string) {
  const at = writing;
  writing = null;
  if (live && at && text !== undefined && (text || 'id' in at)) putText(at, text);
}
function pick(n: NoteInfo | null) {
  selectedText = selectedSign = null;
  nextSymbols = [];                                // they were for what was selected
  range = null;
  picks = [];
  selected = n?.ok ? n.id : null;
  ring(selected);
  post({ type: 'note', note: n?.ok ? n : null, picked: true });
}
/** Ctrl+click: this note too, or not any more. */
function pickAlso(n: NoteInfo) {
  if (!n.ok) return;
  const was = several() ?? (selected && !range && infoOf(selected).ok ? [selected] : []);
  const now = was.includes(n.id) ? was.filter((id) => id !== n.id) : [...was, n.id];
  if (now.length < 2) return pick(now.length ? infoOf(now[0]!) : null);
  nextSymbols = [];
  selectedText = selectedSign = null;
  range = null;
  picks = now;
  selected = now.at(-1)!;
  if (selected === n.id) ring(selected);
  post({ type: 'several', notes: now.map(infoOf), picked: true });
}
/** One edit to all picked notes. */
function editSeveral(c: Omit<Command, 'id' | 'target' | 'also'>) {
  const ids = several()!;
  if (!ids.every(isSafe)) return notYet();
  const r = live!.edit({ id: nextId(), ...c, target: ids[0]!, also: ids.slice(1) });
  if (r.ok && r.created && !ids.some((id) => infoOf(id).ok)) { picks = []; selected = r.created; }     // they were replaced
  if (r.ok || r.dirty) scoreChanged();
  if (!r.ok && r.error !== 'no change') notPossible(r.error);
}
function changeSeveral(c: Change) {
  const all = several()!.map(infoOf), notes = all.filter((n) => n.type === 'note'), last = all.at(-1)!;
  const one = () => post({ type: 'notice', text: 'Select one note' });
  if (c.kind === 'delete') return editSeveral({ type: 'deleteNote' });
  if (c.kind === 'length') return editSeveral({ type: 'setDuration', duration: c.duration });
  if (c.kind === 'dot') return editSeveral({ type: 'setDuration', dots: (last.dots + 1) % 3 });
  if (c.kind === 'dynamic') return editSeveral({ type: 'setDynamic', text: c.text });
  if (c.kind === 'tie' || c.kind === 'tuplet' || c.kind === 'symbol') return one();
  if (!notes.length) return post({ type: 'notice', text: 'No notes here' });
  if (c.kind === 'slur' || c.kind === 'line') {    // as on desktop, from the first to the last of them
    const by = [...notes].sort((a, b) => a.tick - b.tick), a = by[0]!, b = by.at(-1)!;
    if (a.staff !== b.staff || a.tick === b.tick) return one();
    if (!isSafe(a.id) || !isSafe(b.id)) return notYet();
    const has = JSON.parse(session.lineInfo(a.id, b.id)) as { slur: boolean; canSlur: boolean; lines: Line[] };
    const ends = { target: a.id, last: b.id };
    if (c.kind === 'line') return void editRange({ type: 'setLine', ...ends, line: c.line, on: !has.lines.includes(c.line) });
    if (!has.slur && !has.canSlur) return post({ type: 'notice', text: 'Nothing to slur' });
    return void editRange({ type: 'setSlur', ...ends, on: !has.slur });
  }
  if (c.kind === 'mark') editSeveral({ type: 'setMark', mark: c.mark, on: !notes.every((n) => n.marks?.includes(c.mark)) });
  else if (c.kind === 'accidental') editSeveral({ type: 'setAccidental', accidental: notes.every((n) => n.accidental === c.accidental) ? 'none' : c.accidental });
  else if (c.kind === 'head') editSeveral({ type: 'setHead', head: notes.every((n) => (JSON.parse(session.headInfo(n.id, '', c.head)) as { all: boolean }).all) ? 'normal' : c.head });
  else if (c.kind === 'voice') { if (notes.some((n) => n.voice !== c.voice)) editSeveral({ type: 'setVoice', voice: c.voice }); }
}
function setEntry(on: boolean) {
  if (!on || !live) {
    entry = null;
    return post({ type: 'entry', on: false, req: entryReq, place: null, follow: false });
  }
  if (entry) return;
  if (range) selected = (JSON.parse(session.rangeInfo(range.a, range.b)) as RangeInfo).start ?? null;    // writing starts where the range does
  range = null;
  let target = selected;
  // As on desktop: writing goes on with the length of what is selected; a whole-bar rest counts as a quarter.
  const n = selected ? JSON.parse(session.noteInfo(selected)) as NoteInfo : null;
  startLength = '1/4';
  if (n?.ok) {
    const whole = n.wholeBar || !/^1\/(1|2|4|8|16|32|64)$/.test(n.base), base = whole ? '1/4' : n.base, dots = whole ? 0 : Math.min(n.dots, 2);
    startLength = dotted(base, dots);
    post({ type: 'length', req: entryReq, base, dots });
  }
  if (!target) {
    const p = JSON.parse(session.placeAt(lastHit?.tick ?? 0, (lastHit?.staff ?? 0) * 4)) as PlaceInfo;
    if (!p.ok) return setEntry(false);
    target = p.id;
  }
  let lost = false;
  const e = new NoteEntry({
    engine: session, live, nextId,
    onPlace: (place, follow) => post({ type: 'entry', on: true, req: entryReq, place, follow, ...(place?.staffKind === 'drums' ? { drums: drumsOf(place.id) } : {}) }),
    onEntered: (created) => {
      selected = created;                          // so the arrows correct the note just typed
      ring(created);
      if (!created) post({ type: 'note', note: null });
      changedByUs();
    },
    onMoved: (at) => pick(at ? JSON.parse(session.noteInfo(at)) as NoteInfo : null),
    onNotice: (text, refused) => post({ type: 'notice', text, refused }),
    onLost: () => { lost = true; setEntry(false); post({ type: 'notice', text: 'That place is gone' }); },
  }, target);
  if (!lost) entry = e;
}
/** As scoreChanged(), for an edit made by note entry, which moves its own cursor. */
function changedByUs() { const e = entry; entry = null; try { scoreChanged(); } finally { entry = e; } }

/** `file`: one with ids. Saving the open score gives every element an id; from here on everyone works from this file. */
async function share(file = engine.save(), title = loaded.title ?? '', no?: number) {
  const r = await fetch(`/api/scores?title=${encodeURIComponent(title)}`, { method: 'POST', body: file as Uint8Array<ArrayBuffer> })
    .catch((e) => { throw new Error(`sharing failed: ${e}`); });
  if (!r.ok) throw new Error(`sharing failed: the server answered ${r.status}`);
  post({ type: 'shared', id: ((await r.json()) as { id: string }).id, ...(no === undefined ? {} : { no }) });
}

/** `name`: in the list and the header; the title on the page is as it was typed. */
async function create(o: NewScore, title: string) {
  leave();
  const t = performance.now(), path = '/scores/new.mscz', r = JSON.parse(session.newScore(JSON.stringify(o), path)) as { ok: boolean; error?: string };
  if (!r.ok) throw new Error(`new score: ${r.error}`);
  const file = mod.FS.readFile(path).slice();
  mod.FS.unlink(path);
  try { await share(file, title); } catch (e) {           // then it is here at least, and Share live tries again
    engine.load(file);
    loaded.title = title;
    postOpened(performance.now() - t);
    throw e;
  }
}

async function join(id: string, delayMs: number, name: string) {
  leave();
  const t = performance.now();
  live = new LiveScore({
    id, engine, delayMs, name, tab: author, where: mySpot, onOthers: postOthers, onComments: postComments,
    onStatus: (status) => { tellWorked(); post({ type: 'live', status }); post({ type: 'history', ...(live?.history ?? { undo: 0, redo: 0 }) }); },
    onChange: scoreChanged,
    onLaidOut: () => { postChanged(true); postOthers(); },
    onLoaded: (again) => { if (again) return scoreChanged(); if (live?.title) loaded.title = live.title; postOpened(performance.now() - t); },
    onError: (text) => post({ type: 'notice', text }),
    onRefused: notPossible,
    onMade: (cmd, r) => {
      if (cmd.type === 'setInstruments' && r.created && !entry) { selected = r.created; range = null; }
      if (cmd.type !== 'paste' || !r.created || !r.last) return;
      corners.add(r.last);
      selected = null;
      range = { a: r.created, b: r.last };
    },
  });
  await live.join();
}

// Holding an arrow key sends more steps than the engine can lay out: add up those that wait.
const drumsOf = (id: string) => { const r = JSON.parse(session.drumInfo(id)) as { ok: boolean; drums: Drum[] }; return r.ok ? r.drums : []; };
let nudgeBy = 0, nudgeTimer: ReturnType<typeof setTimeout> | null = null;
function nudge() {
  nudgeTimer = null;
  const by = nudgeBy;
  nudgeBy = 0;
  if (live && range && by) {
    if (!isSafe(range.a) || !isSafe(range.b)) return notYet();
    if (!(JSON.parse(session.headInfo(range.a, range.b, 'normal')) as { notes: number }).notes) return post({ type: 'notice', text: 'No notes here' });
    return void editRange({ type: 'movePitch', target: range.a, last: range.b, by: Math.max(-48, Math.min(48, by)) });
  }
  if (!live || !selected || !by) return;
  if (several()) return editSeveral({ type: 'movePitch', by: Math.max(-48, Math.min(48, by)) });
  const n = JSON.parse(session.noteInfo(selected)) as NoteInfo;
  if (!n.ok || n.type !== 'note') return;
  if (n.staffKind !== 'drums') return edit(n, { type: 'setNote', pitch: n.pitch + by });
  // the next drum, as on desktop, however the key was pressed
  const drums = drumsOf(n.id).map((d) => d.pitch), at = drums.filter((p) => p < n.pitch).length, steps = Math.abs(by) >= 12 ? Math.sign(by) : by;
  const pitch = drums[Math.max(0, Math.min(drums.length - 1, at + steps + (steps > 0 && !drums.includes(n.pitch) ? -1 : 0)))];
  if (pitch !== undefined && pitch !== n.pitch) edit(n, { type: 'setNote', drum: true, pitch });
}

// ---- ranges: select, copy, cut, paste, delete ----
function selectRange(r: RangeInfo, follow = false) {
  if (!r.ok) return;
  nextSymbols = [];
  selected = null;
  range = { a: r.a, b: r.b };
  post({ type: 'range', range: r, follow, picked: true });
}
/** What a range command is about: the range, or the selected note as a small one. */
function rangeNow(): RangeInfo | null {
  const c = range ?? (selected ? { a: selected, b: selected } : null);
  const r = c && JSON.parse(session.rangeInfo(c.a, c.b)) as RangeInfo;
  return r?.ok ? r : null;
}
function growRange(move: RangeMove) {
  if (!live || entry) return;
  const c = rangeNow();
  if (c && !range && move === 'barRight') {        // from a single note first to the end of its own bar
    const bar = JSON.parse(session.barRange(c.tick, c.staff)) as RangeInfo;
    if (bar.ok) return selectRange(JSON.parse(session.rangeInfo(c.a, bar.b)) as RangeInfo, true);
  }
  if (c || move === 'all') selectRange(JSON.parse(session.rangeStep(c?.a ?? '', c?.b ?? '', move)) as RangeInfo, move !== 'all');
}
/** Shift+click: from what is selected up to here. */
function growTo(r: RangeInfo | null) {
  if (!r?.ok) return;
  const c = rangeNow();
  if (!c) return selectRange(r);
  const from = JSON.parse(session.rangeInfo(c.a, c.a)) as RangeInfo;
  selectRange(JSON.parse(session.rangeInfo(c.a, r.tick < from.tick ? r.a : r.b)) as RangeInfo);
}
// What our own range deletes and cuts took away, by the id of the edit: offered if undoing one is refused.
const deleted = new Map<string, { data: string; what: string }>();
const KEEP_DELETED = 50;
const place = (r: RangeInfo) => `${r.bars[0] === r.bars[1] ? `bar ${r.bars[0]}` : `bars ${r.bars[0]} to ${r.bars[1]}`}${r.staves > 1 ? `, ${r.staves} staves` : ''}`;
const corners = new Set<string>();                 // of our own pastes and range deletes: these keep their ids too
/** Is this id sure to stay, although the edit that made it may have no number yet? (PLAN.md "Ids") */
function isSafe(id: string) {
  return corners.has(id) || !live?.client.pending.some((p) => {
    const first = session.commandId(p.cmd.id);
    return id !== first && id.split('_')[0] === first.split('_')[0];
  });
}
/** The engine's reason goes to the console. Where desktop has words for it, so do we. */
function notPossible(why?: string) {
  console.info(`not possible: ${why}`);
  post({ type: 'notice', text: why?.includes('a tuplet would cross a bar line') ? 'Cannot split tuplet' : why === 'no instruments left' ? 'One instrument has to stay' : why?.startsWith('drums and other') ? 'Drums can only replace drums' : 'Not possible', refused: true });
}
const notYet = () => post({ type: 'notice', text: 'Still saving, try again' });
/** The edit's id, if it was made. */
function editRange(c: Omit<Command, 'id'>): string | null {
  const id = nextId(), r = live!.edit({ id, ...c });
  if (r.last) corners.add(r.last);
  if (r.ok && r.created && r.last) { selected = null; range = { a: r.created, b: r.last }; }
  if (r.ok || r.dirty) scoreChanged();
  if (!r.ok && r.error !== 'no change') notPossible(r.error);
  return r.ok ? id : null;
}
function deleteRange() {
  if (!live || !range) return;
  if (!isSafe(range.a) || !isSafe(range.b)) return notYet();
  const r = rangeNow(), data = session.copyRange(range.a, range.b);
  const id = editRange({ type: 'deleteRange', target: range.a, last: range.b });
  if (!id || !r || data.startsWith('{') || data.length > MAX_PASTE) return;      // cut through a tuplet: there is no copy of that
  deleted.set(id, { data, what: place(r) });
  if (deleted.size > KEEP_DELETED) deleted.delete(deleted.keys().next().value!);
}
function copy(cut: boolean) {
  if (several()) return post({ type: 'notice', text: 'Select a range' });
  const r = live ? rangeNow() : null;
  if (!r) return post({ type: 'notice', text: 'Nothing selected' });
  if (cut && (!isSafe(r.a) || !isSafe(r.b))) return notYet();
  const data = session.copyRange(r.a, r.b);
  if (data.startsWith('{')) return notPossible((JSON.parse(data) as { error: string }).error);
  if (data.length > MAX_PASTE) return post({ type: 'notice', text: 'Too much to copy' });
  post({ type: 'copied', data, cut });
  if (cut) { range = { a: r.a, b: r.b }; if (entry) setEntry(false); deleteRange(); }
}
const value = (f: string) => { const [n, d] = f.split('/').map(Number); return n! / d!; };
function pasteHere(data: string) {
  if (!live) return;
  const p = entry?.place, r = rangeNow();
  const at = p ? { target: p.id, offset: '0/1' } : r ? { target: r.start, offset: r.offset } : null;
  if (!at) return post({ type: 'notice', text: 'Nothing selected' });
  if (!isSafe(at.target)) return notYet();
  if (entry) setEntry(false);
  paste(at, data);
}
/** As on desktop, bars that are missing at the end are added. Then it waits for its number, like all that changes bars. */
function paste(at: { target: string; offset: string }, data: string) {
  const here = JSON.parse(session.rangeInfo(at.target, at.target)) as RangeInfo;
  const length = /<StaffList[^>]* len="(\d+\/\d+)"/.exec(data)?.[1];
  if (!here.ok || !length) { scoreChanged(); return post({ type: 'notice', text: here.ok ? 'Can\'t paste this' : 'That place is gone' }); }
  if (value(at.offset) + value(length) - value(here.room) <= 1e-9) return void editRange({ type: 'paste', ...at, data });
  const r = live!.edit({ id: nextId(), type: 'paste', ...at, data, grow: true });
  if (!r.ok) notPossible(r.error);
  else if (!live!.online) post({ type: 'notice', text: 'Waiting for connection' });
}

/** Whole bars, on all staves. They change when the server has numbered the edit. */
function bar(what: 'insert' | 'append' | 'delete', count = 1) {
  if (!live) return;
  const p = entry?.place, r = p ? JSON.parse(session.rangeInfo(p.id, p.id)) as RangeInfo : rangeNow();
  if (what !== 'append' && !r?.ok) return post({ type: 'notice', text: 'Nothing selected' });
  const id = nextId(), many = count > 1 ? { count } : {};
  const res = live.edit(what === 'append' ? { id, type: 'insertBar', target: '', ...many } : what === 'insert' ? { id, type: 'insertBar', target: r!.barIds[0], ...many }
    : { id, type: 'deleteBar', target: r!.barIds[0], ...(r!.barIds[1] !== r!.barIds[0] ? { last: r!.barIds[1] } : {}) });
  if (!res.ok) notPossible(res.error);
  else if (!live.online) post({ type: 'notice', text: 'Waiting for connection' });
}

/** The arrow keys while not writing: along the voice, like desktop, past places where it has nothing. */
function step(by: number) {
  nextSymbols = [];
  if (range && !entry) {                           // to its first or last note
    const r = rangeNow(), n = r && JSON.parse(session.noteInfo(by < 0 ? r.start : r.b)) as NoteInfo;
    if (n?.ok) { range = null; selected = n.id; ring(selected); post({ type: 'note', note: n, follow: true, picked: true }); }
    return;
  }
  if (!selected || entry) return;
  for (let offset = '0/1'; ;) {
    const p = JSON.parse(session.placeInfo(selected, offset, by, -1)) as PlaceInfo;
    if (!p.ok) return;                             // the first or last one
    offset = p.offset;
    if (p.type === 'empty') continue;
    const n = JSON.parse(session.noteInfo(p.id)) as NoteInfo;
    if (!n.ok) return;
    selected = n.id;
    ring(selected);
    return post({ type: 'note', note: n, follow: true, picked: true });
  }
}

/** A length with 0 to 2 dots. */
function dotted(base: string, dots: number): string {
  const [a, b] = base.split('/').map(Number) as [number, number];
  return [base, `${3 * a}/${2 * b}`, `${7 * a}/${4 * b}`][dots]!;
}

/** One of our own edits to the selected note or rest. */
function edit(n: NoteInfo, c: Omit<Command, 'id' | 'target'>) {
  if (!live) return;
  // Only the first element of an edit that has no number yet is sure to keep its id (PLAN.md "Ids").
  if (!isSafe(n.id)) return notYet();
  const r = live.edit({ id: nextId(), target: n.id, ...c });
  if (r.ok) {
    if (['setNote', 'setAccidental', 'addTied'].includes(c.type)) ring(r.created ?? n.id);      // another pitch, or a new note
    reselect = n;
    if (r.created && !['addTie', 'setDynamic'].includes(c.type)) selected = r.created;      // these can't be selected yet
  }
  if (r.ok || r.dirty) scoreChanged();             // dirty: the score was rebuilt
  if (!r.ok && r.error !== 'no change') notPossible(r.error);
}

/** Our own last edit, taken back or put back. What it was about gets selected, and the entry cursor goes there. */
function undo(redo: boolean) {
  if (!live) return;
  const was = selected ? JSON.parse(session.noteInfo(selected)) as NoteInfo : null, had = range && rangeNow();
  const r = live.undo(redo, nextId), c = r.cmd;
  if (r.last) corners.add(r.last);
  if (r.error === 'not numbered yet') return notYet();
  if (r.ok && (c?.type === 'insertBar' || c?.type === 'deleteBar')) {
    const back = redo === (c.type === 'insertBar');              // bars that are there again
    const first = c.type === 'insertBar' ? session.commandId(c.id) : c.target;
    const bars = back ? JSON.parse(session.wholeBars(first, (c.type === 'insertBar' ? r.last : c.last) ?? first)) as RangeInfo : null;
    if (bars?.ok && !entry) { selected = null; range = { a: bars.a, b: bars.b }; }
    scoreChanged();
  } else if (r.ok && c?.type === 'setTime') {
    if (had) reselectBar = had; else if (was?.ok) reselect = was;
    scoreChanged();
  } else if (r.ok && c && (c.type === 'deleteRange' || (redo && c.type === 'paste')) && !entry) {
    selected = null;
    range = redo && r.created && r.last ? { a: r.created, b: r.last } : { a: c.target, b: c.last! };
    scoreChanged();
  } else if (r.ok && c) {
    range = null;
    const p = JSON.parse(session.placeInfo(c.target, c.offset ?? '0/1', 0, c.voice !== undefined && c.type !== 'setVoice' ? c.voice : -1)) as PlaceInfo;
    const there = [redo ? r.created : undefined, c.offset ? undefined : c.target, p.ok && p.type !== 'empty' ? p.id : undefined]
      .find((id) => id && (JSON.parse(session.noteInfo(id)) as NoteInfo).ok);
    if (c.type === 'setText' && !entry && textInfo(c.target).ok) { selected = null; selectedText = c.target; }
    else if (c.type === 'deleteSign' && !redo && !entry && signInfo(`sign:${c.target}`).ok) { selected = null; selectedText = null; selectedSign = `sign:${c.target}`; }
    else if (there) selected = there; else if (was?.ok) reselect = was;
    if (entry) {
      const e = entry;
      changedByUs();
      const before = c.type === 'addTied' && !redo ? JSON.parse(session.noteInfo(c.target)) as NoteInfo : null;
      if (redo && r.created && r.length) e.behind(r.created, r.length, c.type !== 'addRest');
      else if (before?.ok) e.behind(c.target, dotted(before.base, Math.min(before.dots, 2)), true);
      else if (p.ok) e.go({ target: c.target, offset: c.offset ?? '0/1', ...(c.voice !== undefined && c.type !== 'setVoice' ? { voice: c.voice } : {}) });
      else e.refresh();
    } else scoreChanged();
  } else if (r.error !== 'no change') {
    const was = c && !redo ? deleted.get(c.id) : undefined;
    post(was ? { type: 'lost', ...was } : { type: 'notice', text: `Can't ${redo ? 'redo' : 'undo'}: ${r.error}`, refused: true });
  }
}

/** A new time signature makes the bars of this range anew: select the one in its place then. */
function keepBar(r: RangeInfo) {
  const bar = JSON.parse(session.barRange(r.tick, r.staff)) as RangeInfo;
  reselectBar = bar.ok ? { ...r, tick: bar.tick } : null;
}

let nextSymbols: SymbolEdit[] = [];                // clicked while a new time signature of ours waits to be made: its bars will be others
const timeWaits = () => !!live?.client.pending.some((p) => p.cmd.type === 'setTime');

/** What the palette's button or field does at the selection. */
function putSymbol(c: SymbolEdit) {
  if (entry) return post({ type: 'notice', text: 'Not while writing', refused: true });
  if (timeWaits()) {
    if (c.type === 'setTime' && nextSymbols.at(-1)?.type === 'setTime') nextSymbols.pop();      // only the last one counts
    nextSymbols.push(c);
    if (!live!.online) post({ type: 'notice', text: 'Waiting for connection', refused: true });
    return;
  }
  const r = rangeNow();
  if (!r) return post({ type: 'notice', text: 'Nothing selected', refused: true });
  const info = JSON.parse(session.symbolInfo(range?.a ?? r.a, range ? range.b : '')) as SymbolInfo, n = range ? null : JSON.parse(session.noteInfo(selected!)) as NoteInfo;
  if (!info.ok) return;
  const id = nextId(), [first, last] = r.barIds, bars = { target: first, ...(last !== first ? { last } : {}) };
  let cmd: Command;
  if (c.type === 'setBarLine') cmd = { id, ...c, ...bars, on: !(c.line === 'startRepeat' ? info.startRepeat : info.endRepeat) };
  else if (c.type === 'setEnding') { const { ending, open, ...rest } = c; cmd = { id, ...rest, ...bars, ...(ending === info.ending ? {} : { ending, ...(open ? { open } : {}) }) }; }
  else if (c.type === 'setJump') cmd = { id, ...c, target: first, on: !info.jumps.includes(c.sign!) };
  else if (c.type === 'setKey' || c.type === 'setTime') cmd = { id, ...c, target: first };
  else if (c.type === 'addGrace') {
    if (!n?.ok || n.type !== 'note') return post({ type: 'notice', text: 'Select a note', refused: true });
    cmd = { id, ...c, target: n.id };
  } else cmd = { id, ...c, target: n?.ok ? n.id : info.at };
  if (!isSafe(cmd.target) || (cmd.last && !isSafe(cmd.last))) return notYet();
  if (c.type === 'setTime' && c.time === undefined && info.firstBar) return post({ type: 'notice', text: 'The first bar needs one', refused: true });
  // it is sent before it is tried, so ask first: one that is refused would stay in the log
  if (c.type === 'setTime') cmd.whole = true;
  const problem = c.type === 'setTime' ? session.timeProblem(cmd.target, c.time ?? '') : '';
  if (problem) return notPossible(problem);
  const e = live!.edit(cmd);
  if (e.waits) {                                   // new bars, once the server has numbered it
    if (n?.ok) reselect = n; else keepBar(r);
    if (!live!.online) post({ type: 'notice', text: 'Waiting for connection', refused: true });
    return;
  }
  if (e.ok && c.type === 'addGrace' && e.created) { selected = e.created; ring(selected); }      // so that the arrows change it
  if (e.ok || e.dirty) scoreChanged();
  if (!e.ok && e.error !== 'no change') notPossible(e.error);
}

function change(c: Change) {
  if (live && selectedText && c.kind === 'delete') {
    if (!isSafe(selectedText)) return notYet();
    return putText({ id: selectedText }, '');
  }
  if (live && selectedSign && c.kind === 'delete') return deleteSign();
  if (live && !entry && several()) return changeSeveral(c);
  if (c.kind === 'symbol') return live ? putSymbol(c.symbol) : undefined;
  if (range && c.kind === 'tie') {
    if (!isSafe(range.a) || !isSafe(range.b)) return notYet();
    const t = JSON.parse(session.tieInfo(range.a, range.b, false)) as { can: number; tied: number };
    if (!t.can && !t.tied) return post({ type: 'notice', text: 'Nothing to tie' });
    return void editRange({ type: t.can ? 'addTie' : 'removeTie', target: range.a, last: range.b });
  }
  if (range && (c.kind === 'mark' || c.kind === 'dynamic')) {
    if (!isSafe(range.a) || !isSafe(range.b)) return notYet();
    const ends = { target: range.a, last: range.b };
    if (c.kind === 'dynamic') return void editRange({ type: 'setDynamic', ...ends, text: c.text });
    const m = JSON.parse(session.markInfo(range.a, range.b)) as { chords: number; marks: Mark[] };
    if (!m.chords) return post({ type: 'notice', text: 'No notes here' });
    return void editRange({ type: 'setMark', ...ends, mark: c.mark, on: !m.marks.includes(c.mark) });
  }
  if (c.kind === 'head') {
    if (range && (!isSafe(range.a) || !isSafe(range.b))) return notYet();
    const n = !range && selected ? JSON.parse(session.noteInfo(selected)) as NoteInfo : null;
    if (!range && !n?.ok) return;
    const has = JSON.parse(session.headInfo(range?.a ?? n!.id, range?.b ?? '', c.head)) as { notes: number; all: boolean };
    if (!has.notes) return post({ type: 'notice', text: range ? 'No notes here' : 'Select a note' });
    const cmd = { type: 'setHead' as const, head: has.all ? 'normal' as const : c.head };
    return range ? void editRange({ ...cmd, target: range.a, last: range.b }) : edit(n!, cmd);
  }
  if (c.kind === 'slur' || c.kind === 'line') {
    if (entry) return post({ type: 'notice', text: 'Not while writing' });
    const n = !range && selected ? JSON.parse(session.noteInfo(selected)) as NoteInfo : null;
    if (range ? !isSafe(range.a) || !isSafe(range.b) : !n?.ok) return range ? notYet() : undefined;
    const has = JSON.parse(session.lineInfo(range?.a ?? n!.id, range?.b ?? '')) as { slur: boolean; canSlur: boolean; lines: Line[] };
    if (c.kind === 'slur' && !has.slur && !has.canSlur) return post({ type: 'notice', text: range ? 'Nothing to slur' : n!.type === 'rest' ? 'Select a note' : 'No next note' });
    const cmd = c.kind === 'slur' ? { type: 'setSlur' as const, on: !has.slur } : { type: 'setLine' as const, line: c.line, on: !has.lines.includes(c.line) };
    return range ? void editRange({ ...cmd, target: range.a, last: range.b }) : edit(n!, cmd);
  }
  if (range) return c.kind === 'delete' ? deleteRange() : post({ type: 'notice', text: 'Select one note' });
  const n = selected ? JSON.parse(session.noteInfo(selected)) as NoteInfo : null;
  if (!n?.ok) return;
  if (c.kind === 'length') edit(n, { type: 'setDuration', duration: c.duration });
  else if (c.kind === 'dot') {
    if (n.base.includes('/')) edit(n, { type: 'setDuration', duration: dotted(n.base, (n.dots + 1) % 3) });
  }
  else if (c.kind === 'delete') edit(n, { type: 'deleteNote' });
  else if (c.kind === 'tuplet') edit(n, { type: 'addTuplet', count: c.count });
  else if (c.kind === 'dynamic') edit(n, { type: 'setDynamic', text: c.text });
  else if (n.type === 'rest') post({ type: 'notice', text: 'Select a note' });
  else if (c.kind === 'tie') {                     // as on desktop: off, to the next note of this pitch, or to a new one
    const can = (JSON.parse(session.tieInfo(n.id, '', false)) as { can: number }).can;
    edit(n, n.tied ? { type: 'removeTie' } : can ? { type: 'addTie' } : { type: 'addTied', duration: dotted(n.base, Math.min(n.dots, 2)) });
  }
  else if (c.kind === 'mark') edit(n, { type: 'setMark', mark: c.mark, on: !n.marks?.includes(c.mark) });
  // the same sign again takes it away
  else if (c.kind === 'accidental') edit(n, { type: 'setAccidental', accidental: n.accidental === c.accidental ? 'none' : c.accidental });
  else if (n.voice !== c.voice) edit(n, { type: 'setVoice', voice: c.voice });
}

/** What somebody who may only view can't ask for. The server would refuse it too. */
const EDITS = new Set<ToWorker['type']>(['setInstruments', 'nudge', 'change', 'entry', 'enter', 'undo', 'lyric', 'lyricOpen', 'textOpen', 'text', 'paste', 'bar']);
self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  await ready;
  if (!session) return;
  const m = ev.data;
  try {
    if (live?.role === 'view' && (EDITS.has(m.type) || (m.type === 'copy' && m.cut))) return post({ type: 'notice', text: 'View only', refused: true });
    if (m.type === 'audioInit') { await audioInit(m.port, m.sampleRate, m.soundsUrl); return; }
    if (m.type === 'audioPrepare') { await audioPrepare(m.gen, m.only ?? -1); return; }
    if (m.type === 'audioPlay') { audio?.play(); return; }
    if (m.type === 'audioPause') { audio?.pause(); return; }
    if (m.type === 'audioStop') { audio?.stop(); return; }
    if (m.type === 'audioSeek') { audio?.seek(m.ms); return; }
    if (m.type === 'metronome') { metronome = m.on; audio?.setMetronome(m.on); return; }
    if (m.type === 'speed') {
      if (!gen) return;
      const scale = speed / m.speed;
      session.setSpeed(speed = m.speed);
      const fresh = audioGen === gen && !!audio && !!sounds?.has(wantedSounds()) && refresh(scale);
      if (timingTimer) { clearTimeout(timingTimer); timingTimer = null; }
      post({ type: 'timing', gen, speed, fresh, ...timing() });
      return;
    }
    if (m.type === 'view') { setView(m.line, m.at); return; }
    if (m.type === 'audioMix') { mix = m.mix; applyMix(); return; }
    if (m.type === 'open') {
      leave();
      const t = performance.now();
      engine.load(new Uint8Array(m.bytes));
      loaded.title = m.name.replace(/\.mscz$/i, '').trim();
      postOpened(performance.now() - t);
    } else if (m.type === 'instruments') {
      post({ type: 'instruments', list: JSON.parse(session.instruments()) as InstrumentList });
    } else if (m.type === 'parts') {
      post({ type: 'parts', list: partList() });
    } else if (m.type === 'setInstruments') {
      const r = live?.edit({ id: nextId(), type: 'setInstruments', target: '', ...m.change });
      if (r && !r.ok) notPossible(r.error);
      else if (r && !live!.online) post({ type: 'notice', text: 'Waiting for connection', refused: true });
    } else if (m.type === 'create') {
      await create(m.score, m.name);
    } else if (m.type === 'download') {
      let bytes: Uint8Array<ArrayBuffer> | null = null;
      try { bytes = engine.save() as Uint8Array<ArrayBuffer>; } finally { post({ type: 'file', bytes }); }
      postChanged(true);     // saving lays the score out anew
    } else if (m.type === 'share') {
      await share(undefined, undefined, m.no);
    } else if (m.type === 'join') {
      await join(m.id, m.delayMs, m.name);
    } else if (m.type === 'offline') {
      live?.setOffline(m.on);
    } else if (m.type === 'nudge') {
      nudgeBy += m.delta;
      nudgeTimer ??= setTimeout(() => {
        try { nudge(); } catch (e) { live?.close(); post({ type: 'error', message: `${e instanceof Error ? e.message : e}; reload the page` }); }
      }, 0);
    } else if (m.type === 'change') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      try { change(m.change); } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
    } else if (m.type === 'entry') {
      entryReq = m.req;
      setEntry(m.on);
    } else if (m.type === 'enter') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }      // in the order they were typed
      const inside = entry && m.key.kind === 'tuplet' && m.key.duration === null ? tupletBase(startLength, m.key.count) : null;
      try { entry?.key('duration' in m.key ? { ...m.key, duration: m.key.duration ?? startLength } : m.key); } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
      if (inside) { startLength = inside; post({ type: 'length', req: entryReq, base: inside, dots: 0 }); }     // the page didn't know the length yet
    } else if (m.type === 'working') {
      workNo = m.n;
      tellWorked();
    } else if (m.type === 'undo') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      try { undo(m.redo); } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
    } else if (m.type === 'lyric' || m.type === 'lyricOpen') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      lyricSeq = m.type === 'lyric' ? m.key.seq : m.seq;
      try { if (m.type === 'lyric') lyricKey(m.key); else openLyric(m.at); } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
    } else if (m.type === 'step') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      step(m.by);
    } else if (m.type === 'textOpen') {
      textSeq = m.seq;
      openText(m.style);
    } else if (m.type === 'text') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      textSeq = m.seq;
      try { closeText(m.text); } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
    } else if (m.type === 'symbols') {
      const at = range ?? (selected ? { a: selected, b: '' } : null), info = live && at ? JSON.parse(session.symbolInfo(at.a, at.b)) as SymbolInfo : null;
      post({ type: 'symbols', req: m.req, info: info?.ok ? info : null });
    } else if (m.type === 'context') {
      if (m.gen !== gen || !live) return;
      if (entry) setEntry(false);
      const sign = m.keep ? null : signAt(m.page, m.x, m.y);
      if (sign?.ok) { selectSign(sign.key, true); return post({ type: 'context', on: 'sign' }); }
      const n = JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo, h = n.ok ? null : JSON.parse(session.hitTest(m.page, m.x, m.y)) as HitResult;
      const text = n.ok || m.keep ? null : JSON.parse(session.textAtPoint(m.page, m.x, m.y)) as TextInfo;
      if (text?.ok) { selectText(text.id, true); return post({ type: 'context', on: 'text' }); }
      if (n.ok) { if (!m.keep) pick(n); }
      else if (!h?.ok) return post({ type: 'context', on: null });
      else if (!m.keep) { lastHit = h; selectRange(JSON.parse(session.barRange(h.tick, h.staff)) as RangeInfo); }
      post({ type: 'context', on: n.ok ? n.type : 'bar' });
    } else if (m.type === 'commentAt') {
      if (!live) return;
      if (entry) setEntry(false);
      const at = commentAnchor(session, range ?? (selected ? { a: selected } : null));
      if (!at) return post({ type: 'notice', text: 'Nothing selected' });
      if (!at.ids.every(isSafe)) return notYet();
      post({ type: 'commentAt', at: at.at, label: at.label });
    } else if (m.type === 'comment') {
      if (!live) return;
      if (m.change.do === 'add' && m.change.at && !commentAt(session, m.change.at)) return post({ type: 'notice', text: 'That place is gone' });
      live.comment(m.change);
    } else if (m.type === 'deselect') {
      pick(null);
    } else if (m.type === 'range' || m.type === 'copy' || m.type === 'paste' || m.type === 'bar') {
      if (nudgeTimer) { clearTimeout(nudgeTimer); nudge(); }
      try {
        if (m.type === 'range') growRange(m.move); else if (m.type === 'copy') copy(m.cut); else if (m.type === 'bar') bar(m.what, m.count); else pasteHere(m.data);
      } catch (e) { live?.close(); throw new Error(`${e instanceof Error ? e.message : e}; reload the page`); }
    } else if (m.type === 'hit') {
      if (m.gen !== gen) return;
      if (m.playing) {                             // as on desktop: the music jumps there, the selection stays
        const h = JSON.parse(session.hitTest(m.page, m.x, m.y)) as HitResult, n = JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo;
        post({ type: 'hit', gen: m.gen, req: m.req, hit: h.ok === false ? null : n.ok ? { ...h, tick: n.tick } : h, onNote: n.ok });
        return;
      }
      if (live && m.ctrl && !entry) return pickAlso(JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo);
      if (live && m.shift && !entry) {
        const n = JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo, h = n.ok ? null : JSON.parse(session.hitTest(m.page, m.x, m.y)) as HitResult;
        return growTo(n.ok ? JSON.parse(session.rangeInfo(n.id, n.id)) as RangeInfo : h?.ok ? JSON.parse(session.barRange(h.tick, h.staff)) as RangeInfo : null);
      }
      if (entry) {                                 // a click moves the entry cursor
        const h = JSON.parse(session.hitTest(m.page, m.x, m.y)) as HitResult;
        const p = h.ok ? JSON.parse(session.placeAt(h.tick, h.staff * 4)) as PlaceInfo : null;
        if (p?.ok) entry.go({ target: p.id, offset: '0/1' });
        // and selects the note, so that the arrows and Delete change it
        pick(JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo);
        return;
      }
      if (live) {
        const sign = signAt(m.page, m.x, m.y);
        if (sign.ok) return selectSign(sign.key, true);
        const n = JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo;
        if (!n.ok) {
          const t = JSON.parse(session.textAtPoint(m.page, m.x, m.y)) as TextInfo;
          if (t.ok) return selectText(t.id, true);
        }
        pick(n);
        if (n.ok) return;
      }
      const h = JSON.parse(session.hitTest(m.page, m.x, m.y)) as HitResult;
      lastHit = h.ok ? h : null;
      if (live && h.ok) selectRange(JSON.parse(session.barRange(h.tick, h.staff)) as RangeInfo);     // as on desktop, an empty spot stands for its bar
      const onNote = !live && (JSON.parse(session.noteAt(m.page, m.x, m.y)) as NoteInfo).ok;
      post({ type: 'hit', gen: m.gen, req: m.req, hit: h.ok === false ? null : h, onNote });
    } else if (m.type === 'page') {
      if (m.gen !== gen) return;   // stale request for a previous score
      const t = performance.now();
      if (m.i >= session.pageCount()) { post({ type: 'same', gen: m.gen, i: m.i }); return; }      // asked for before there were fewer
      const text = session.renderPage(m.i);
      if (lastPage.get(m.i) === text) { post({ type: 'same', gen: m.gen, i: m.i }); return; }
      const data = JSON.parse(text) as PageData & { ok?: boolean; error?: string };
      if (data.ok === false) { post({ type: 'error', gen: m.gen, i: m.i, message: data.error ?? 'renderPage failed' }); return; }
      lastPage.set(m.i, text);
      post({ type: 'page', gen: m.gen, i: m.i, data, ms: performance.now() - t });
    }
  } catch (e) {
    post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    live?.moved();                                 // whatever it was, it may have moved our cursor
  }
};

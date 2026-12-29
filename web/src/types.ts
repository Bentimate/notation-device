import type { CommentChange, Accidental, Command, Head, Line, LyricJoin, Mark, TextStyle } from './protocol';
import type { LiveStatus } from './live';

// Shapes of the engine's JSON (see third_party/musescore/src/framework/draw/utils/drawdatajson.cpp).
// Coordinates, transform entries and dash patterns are integers = value * 1000; pen width and font
// pointSize are not scaled.
export interface PenData { style: number; capStyle: number; joinStyle: number; color: string; width: number; dashPattern: number[] }
export interface BrushData { style: number; color: string }
export interface FontData { family: string; type: number; pointSize: number; weight: number; italic: boolean }
export interface StateData { pen: PenData; brush: BrushData; font: FontData; isAntialiasing: boolean; transform: number[]; compositionMode: number }
export interface PathData {
  path: { fillRule: number; elements: [number, number, number][] };
  pen: PenData; brush: BrushData; mode: number;
}
export interface PolygonData { polygon: [number, number][]; mode: number }
export interface TextData { point?: [number, number]; rect?: [number, number, number, number]; flags: number; text: string }
export interface DataBlock { state: number; paths?: PathData[]; polygons?: PolygonData[]; texts?: TextData[]; pixmaps?: unknown[] }
export interface ItemData { a_name: string; children: ItemData[]; datas: DataBlock[] }
export interface DrawJson { item: ItemData; states: Record<string, StateData> }
export interface PageData { page: number; width: number; height: number; units: string; draw: DrawJson }

export interface FontFileInfo { family: string; bold: boolean; italic: boolean; path: string }
export interface LoadInfo { ok: boolean; error?: string; title?: string; pages: number; pageSizeInches?: [number, number]; [k: string]: unknown }

/** Timeline entry: one measure played (repeats unrolled). Times in ms from the start of playback. */
/** `beat`: its length in ticks */
export interface TimelineEntry { utick: number; tick: number; ms: number; no: number; beat: number }
/** `tempos`: [from this ms, quarters a minute as written]. */
export interface Timeline { entries: TimelineEntry[]; tempos: [number, number][]; totalMs: number; measuresInScore: number }
/** [u0,u1,a,d,e,page,x0,x1,y,h,w]: one chord/rest segment played once. The cursor reaches x0 at a (ms),
 *  waits until d, then moves linearly to x1 (reached at e). Engraving units, page-local. */
export type CursorSpan = [number, number, number, number, number, number, number, number, number, number, number];
export interface HitResult { ok: boolean; tick: number; utick: number; measureTick: number; measureUtick: number; measureIndex: number; staff: number }

/** One PlaybackModel track as added to the audio engine (engine/src/audio/audio.cpp tracksJson). */
/** What the engine gets: decibels, and mute with solo worked in. Tracks by AudioTrack.key. */
export interface MixLevels { master: number; tracks: Record<string, { db: number; muted: boolean; sound: string }> }
/** The SoundFont's presets, in desktop's groups; `id` is "bank/program". */
export interface SoundGroup { name: string; sounds: { id: string; name: string }[] }

export interface AudioTrack {
  /** part id and instrument id, as "1/piano" */
  key: string;
  /** first staff of its part (-1: the metronome), and how many it has */
  staff: number; staves: number;
  index: number; name: string; instrument: string; sound: string; category: number;
  events: number; notes: number; payloadBytes: number;
  exprMin: number; exprMax: number; dynMin: number; dynMax: number;
  firstMs: number; lastMs: number; pitchMin: number; pitchMax: number; audioId: number; metronome: boolean;
  /** first note start times (ms), play order, as the engine got them */
  starts: number[];
}
export interface AudioStats { tracks: number; events: number; notes: number; payloadBytes: number }
/** PlaybackStatus of the engine: 0 stopped, 1 paused, 2 running. */
export type AudioEvent =
  | { kind: 'sf'; loaded: number; total: number }                       // download of the sounds that the score needs
  | { kind: 'engine'; initMs: number }                                  // engine answered EngineInit, SoundFont sent
  | { kind: 'prepared'; gen: number; tracks: AudioTrack[]; stats: AudioStats; modelMs: number; sendMs: number; addMs: number }
  | { kind: 'pos'; ms: number }                                         // <= ~30 Hz
  | { kind: 'status'; status: number }
  | { kind: 'sounds'; groups: SoundGroup[] }                            // once, after the first tracks
  | { kind: 'error'; message: string };

/** The selected note or rest (engine noteAt/noteInfo): where it is drawn, in page-local engraving units, and what it is. */
export interface NoteInfo {
  ok: boolean; id: string; type: 'note' | 'rest'; pitch: number; bar: number; staff: number; voice: number; tick: number;
  base: string; dots: number; wholeBar?: boolean; grace: boolean; accidental: Accidental; staffKind: 'notes' | 'drums' | 'tab';
  page: number; x: number; y: number; w: number; h: number; tied?: boolean; marks?: Mark[]; dynamic?: string;
}
/** A selected range (engine rangeInfo): everything between the corners `a` and `b`. `start` and `offset`: where it begins, for a paste. */
export interface RangeInfo {
  ok: boolean; error?: string; a: string; b: string; start: string; offset: string; length: string; room: string; lastBar: string;
  bars: [number, number]; barIds: [string, string]; tick: number; staff: number; staves: number; boxes: { page: number; x: number; y: number; w: number; h: number }[];
}
/** What the palette shows for the selection (engine symbolInfo). `keyHere`, `timeHere`: there is a signature at this bar, not only one before it. */
export interface SymbolInfo {
  ok: boolean; key: number; keyHere: boolean; time: string; timeHere: boolean; firstBar: boolean; startRepeat: boolean; endRepeat: boolean; barLine: string;
  jumps: string[]; ending: number; tempo: { words: string; bpm: number; beat: string } | null; texts: Partial<Record<TextStyle, string>>; at: string; note: boolean;
}
/** A command of the palette; the worker adds where, and whether it puts the sign on or takes it away. */
export type SymbolEdit = Partial<Pick<Command, 'key' | 'time' | 'text' | 'bpm' | 'beat' | 'style' | 'line' | 'sign' | 'ending' | 'open' | 'grace'>>
  & { type: 'setKey' | 'setTime' | 'setTempo' | 'setText' | 'setBarLine' | 'setJump' | 'setEnding' | 'addGrace' };
/** How a range grows: its last corner moves. */
export type RangeMove = 'left' | 'right' | 'barLeft' | 'barRight' | 'up' | 'down' | 'all';
/** What a key or button does to the selected note or rest. */
export type Change =
  | { kind: 'length'; duration: string }
  | { kind: 'dot' }                                       // none, one, two, none
  | { kind: 'delete' }
  | { kind: 'tie' }                                       // on, off, or to a new note behind it
  | { kind: 'accidental'; accidental: Accidental }
  | { kind: 'mark'; mark: Mark }                          // off if all have it
  | { kind: 'dynamic'; text: string }
  | { kind: 'head'; head: Head }                          // or the usual one, if all have it
  | { kind: 'slur' }                                      // off if it is there
  | { kind: 'line'; line: Line }                          // likewise
  | { kind: 'tuplet'; count: number }
  | { kind: 'symbol'; symbol: SymbolEdit }
  | { kind: 'voice'; voice: number };

/** Where the entry cursor stands (engine placeInfo): a box over the staff. */
export interface PlaceInfo {
  ok: boolean; id: string; offset: string; type: 'chord' | 'rest' | 'empty'; tick: number; track: number; bar: number;
  staffKind: 'notes' | 'drums' | 'tab'; room: string; page?: number; x: number; y: number; w: number; h: number;
}
/** Where a syllable is or would go (engine lyricInfo). `ids`: the chord and its notes; `verses`: how many are here; `x`: the middle. */
export interface LyricInfo {
  ok: boolean; ids: string[]; verse: number; verses: number; text: string; bar: number; tick: number; page: number; x: number; y: number; w: number; h: number;
  loose?: boolean;                                 // no syllable here, and a hyphen before it that joins nothing
  base: number; points: number; family: string; bold?: boolean; italic?: boolean;     // `base`: the line its letters stand on
}
/** A text on the page (engine textInfo), or where a new one would be: then `id` is ''. `base`: the line its first letters stand on. */
export interface TextInfo {
  ok: boolean; id: string; style: TextStyle | 'text'; text: string; tick: number; /** 0: not at a bar */ bar: number; align: 'left' | 'center' | 'right'; page: number; x: number; y: number; w: number; h: number;
  base: number; points: number; family: string; bold?: boolean; italic?: boolean;
}
/** A sign that isn't a note or text (engine signInfo). `command` deletes it; `parts`: as drawn, on each system or staff. */
export interface SignInfo {
  ok: boolean; key: string; name: string; bar: number; tick: number; command: Omit<Command, 'id'>;
  parts: { page: number; x: number; y: number; w: number; h: number; draw: DrawJson }[];
}
/** Somebody else in the score, and the boxes that show where they are; none if that place isn't in our copy. */
export interface Other { colour: number; name: string; kind: 'select' | 'write' | 'lyric' | null; boxes: { page: number; x: number; y: number; w: number; h: number }[] }
/** One key in the lyrics field. `text` only if it was changed. `seq` comes back with every answer. */
export type LyricKey = { seq: number; text?: string; join?: LyricJoin; go: 'next' | 'back' | 'verseDown' | 'verseUp' | 'close' };

/** A drum of a drum staff; `key`: desktop's letter for it, or ''. */
export interface Drum { pitch: number; name: string; key: string; voice: number }
/** `step`: 0 = C … 6 = B. `chord`: add to the note just entered. */
export type EntryKey =
  | { kind: 'note'; step: number; chord: boolean; duration: string | null; accidental: Accidental; marks?: Mark[] }     // null: as `length` says
  | { kind: 'drum'; drum: string | number; chord: boolean; duration: string | null; marks?: Mark[] }     // by its letter or pitch
  | { kind: 'rest'; duration: string | null }
  | { kind: 'tuplet'; count: number; duration: string | null }      // so many in that length; writing goes on inside
  | { kind: 'tie'; duration: string | null }              // the last note or chord again, tied
  | { kind: 'move'; by: 1 | -1 }
  | { kind: 'dynamic'; text: string }                     // at the last note, or where the cursor is
  | { kind: 'voice'; voice: number };

/** What Session::instruments() gives. `places`: one for each instrument, all groups in a row; a lower one is higher on the page. */
export interface InstrumentList { genres: { id: string; name: string }[]; groups: { name: string; items: { id: string; name: string; genres: string[]; drums?: boolean; tab?: boolean }[] }[]; orders: { id: string; name: string; places: number[] }[] }
/** The instruments of the open score (Session::partList). `music`: has notes; `order`: an order's id. */
export interface Part { id: string; name: string; instrument: string; drums: boolean; music: boolean; staves: number }
export interface PartList { ok: boolean; parts: Part[]; order: string }
export type PartChange = Pick<Command, 'remove' | 'add' | 'replace' | 'order'>;
/** For Session::newScore(). Without `order`: as the instruments come. */
export interface NewScore { instruments: string[]; order?: string; title?: string; composer?: string; key: number; time: string; bars: number; bpm?: number; beat?: string }
/** Size of the continuous view, in engraving units; null: pages. */
export type LineSize = { width: number; height: number };
export interface CommentText { id: string; text: string; name: string; time: string; edited?: true; mine: boolean }
/** One whose music is there, in the order of the score. */
export interface CommentEntry extends CommentText { resolved?: true; replies: CommentText[]; place: { label: string; page: number; x: number; y: number; w: number; h: number } }
export type ToWorker =
  | { type: 'commentAt' }                                 // asks what a comment on the selection would be attached to
  | { type: 'comment'; change: CommentChange }
  | { type: 'entry'; on: boolean; req: number }                        // note entry mode
  | { type: 'enter'; key: EntryKey }
  | { type: 'download' }                                  // the score as it is here now; answered with 'file'
  | { type: 'share'; no: number }                                     // put the open score on the server
  | { type: 'join'; id: string; delayMs: number; name: string }
  | { type: 'offline'; on: boolean }
  | { type: 'lyric'; key: LyricKey }
  | { type: 'lyricOpen'; seq: number; at?: { page: number; x: number; y: number } }     // at the selected note, or at the syllable drawn there
  | { type: 'textOpen'; seq: number; style?: TextStyle }  // a new one at the selection; without style: the selected one
  | { type: 'text'; seq: number; text?: string }          // the box is closed; without text: nothing was changed
  | { type: 'change'; change: Change }                    // the selected note or rest
  | { type: 'nudge'; delta: number }                      // the selected note, semitones
  | { type: 'undo'; redo: boolean }                       // our own last edit
  | { type: 'working'; n: number }                        // sent behind every edit: `worked` answers once it is done
  | { type: 'step'; by: 1 | -1 }                          // select the next or previous note or rest
  | { type: 'deselect' }
  | { type: 'symbols'; req: number }                      // what the palette shows for the selection
  /** Right click: selects what is there, unless `keep` (it is in the selection). */
  | { type: 'context'; gen: number; page: number; x: number; y: number; keep: boolean }
  | { type: 'range'; move: RangeMove }                    // select more, or less
  | { type: 'copy'; cut: boolean }
  | { type: 'paste'; data: string }
  | { type: 'bar'; what: 'insert' | 'append' | 'delete'; count?: number }       // at what is selected; append: at the end; count: of new ones
  | { type: 'open'; bytes: ArrayBuffer; name: string }
  | { type: 'instruments' }
  | { type: 'parts' }                                     // answered with 'parts'
  | { type: 'setInstruments'; change: PartChange }
  | { type: 'create'; score: NewScore; name: string }                   // a new one, on the server at once
  | { type: 'page'; i: number; gen: number }
  /** `playing`: only ask where that is, select nothing */
  | { type: 'hit'; gen: number; req: number; page: number; x: number; y: number; shift: boolean; ctrl: boolean; playing: boolean }
  /** Continuous view or pages. `at`: what lies there stays where it is in the window. */
  | { type: 'view'; line: boolean; at?: { page: number; x: number; y: number } }
  | { type: 'audioInit'; port: MessagePort; sampleRate: number; soundsUrl: string }
  | { type: 'audioPrepare'; gen: number; only?: number }
  | { type: 'audioPlay' } | { type: 'audioPause' } | { type: 'audioStop' }
  | { type: 'audioSeek'; ms: number }
  | { type: 'speed'; speed: number }                      // of playback, 1 = as written
  | { type: 'metronome'; on: boolean }
  | { type: 'audioMix'; mix: MixLevels };
export type FromWorker =
  | { type: 'commentAt'; at: string; label: string }
  | { type: 'comments'; list: CommentEntry[] }
  /** Note entry: `place` is null behind the last bar. */
  | { type: 'entry'; on: boolean; req: number; place: PlaceInfo | null; follow: boolean; drums?: Drum[] }
  /** Writing began at a selected note or rest: its length is the one to write with. */
  | { type: 'length'; req: number; base: string; dots: number }
  | { type: 'history'; undo: number; redo: number }       // own edits that can be taken back or put back
  | { type: 'shared'; id: string; no?: number }
  | { type: 'file'; bytes: Uint8Array<ArrayBuffer> | null }      // the score as .mscz; null: it couldn't be saved
  | { type: 'instruments'; list: InstrumentList }
  | { type: 'parts'; list: PartList }
  | { type: 'newParts' }                                  // other instruments than before: they need other sounds
  | { type: 'live'; status: LiveStatus }
  | { type: 'others'; others: Other[] }
  | { type: 'changed'; gen: number; pages: number; line: LineSize | null; layoutOnly?: boolean; at?: { x: number; y: number; page: number } }       // ask again for the pages you show
  | { type: 'same'; gen: number; i: number }              // that page didn't change
  /** `fresh`: after a change of speed, the sound has it too */
  | { type: 'timing'; gen: number; speed: number; fresh?: boolean; timeline: Timeline | null; spans: CursorSpan[] }
  /** `picked`: by the user, with a click or a key; playback then starts there. */
  | { type: 'note'; note: NoteInfo | null; follow?: boolean; picked?: boolean }               // the selected note, wherever it is now
  | { type: 'range'; range: RangeInfo | null; follow?: boolean; picked?: boolean }            // selected instead of a note
  | { type: 'lyric'; seq: number; lyric: LyricInfo | null }                 // where the field is now; null: close it
  /** The selected text, or with `seq` the one in the box; null: there is none any more. */
  | { type: 'text'; text: TextInfo | null; seq?: number; picked?: boolean }
  | { type: 'sign'; sign: SignInfo | null; picked?: boolean }              // selected instead of a note
  | { type: 'copied'; data: string; cut: boolean }
  | { type: 'worked'; n: number }
  | { type: 'symbols'; req: number; info: SymbolInfo | null }
  /** Notes picked one by one with Ctrl+click, at least two; the last one is the one that `note` would be. */
  | { type: 'several'; notes: NoteInfo[]; picked?: boolean }
  | { type: 'context'; on: 'note' | 'rest' | 'bar' | 'text' | 'sign' | null }
  | { type: 'lost'; data: string; what: string }          // undoing this delete or cut was refused: offer its music
  | { type: 'notice'; text: string; refused?: boolean }     // refused: as a red pill
  | { type: 'status'; text: string }
  | { type: 'ready'; fonts: FontFileInfo[]; initMs: number }
  /** `mixer`: audiosettings.json of the file, or empty */
  | { type: 'opened'; gen: number; mixer: string; line: LineSize | null; info: LoadInfo; loadMs: number; timeline: Timeline | null; spans: CursorSpan[] }
  | { type: 'hit'; gen: number; req: number; hit: HitResult | null; onNote?: boolean }
  | { type: 'page'; gen: number; i: number; data: PageData; ms: number }
  | { type: 'audio'; ev: AudioEvent }
  | { type: 'error'; gen?: number; i?: number; message: string };

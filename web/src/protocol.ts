// What the browsers and the server (server/server.ts) say to each other. See PLAN.md "Sync protocol".

/** Clients with another version may apply commands differently, so the server turns them away.
 *  Raise it whenever a command starts to behave differently. */
export const VERSION = 'musescore-4.7.5/commands-28';
/** Versions whose logs this one replays exactly (or, from their first snapshot, alike for everyone). Scores from others can't be opened. */
export const READS = [VERSION, 'musescore-4.7.5/commands-27', 'musescore-4.7.5/commands-26', 'musescore-4.7.5/commands-25', 'musescore-4.7.5/commands-24', 'musescore-4.7.5/commands-23', 'musescore-4.7.5/commands-22', 'musescore-4.7.5/commands-21', 'musescore-4.7.5/commands-20', 'musescore-4.7.5/commands-19', 'musescore-4.7.5/commands-18', 'musescore-4.7.5/commands-17', 'musescore-4.7.5/commands-16', 'musescore-4.7.5/commands-15', 'musescore-4.7.5/commands-14', 'musescore-4.7.5/commands-13', 'musescore-4.7.5/commands-12', 'musescore-4.7.5/commands-11', 'musescore-4.7.5/commands-10', 'musescore-4.7.5/commands-9', 'musescore-4.7.5/commands-8', 'musescore-4.7.5/commands-7', 'musescore-4.7.5/commands-6', 'musescore-4.7.5/commands-5', 'musescore-4.7.5/commands-4', 'musescore-4.7.5/commands-3', 'musescore-4.7.5/commands-2', 'musescore-4.7.5/commands-1'];

export const COMMAND_TYPES = ['setNote', 'addNote', 'addRest', 'deleteNote', 'setAccidental', 'setVoice', 'setDuration', 'addTuplet', 'addTie', 'removeTie', 'addTied', 'setLyric', 'setMark', 'setDynamic', 'setSlur', 'setLine', 'setHead', 'movePitch',
  'setKey', 'setTime', 'setTempo', 'setText', 'setBarLine', 'setJump', 'setEnding', 'addGrace', 'deleteSign', 'insertBar', 'deleteBar', 'deleteRange', 'paste', 'setInstruments',
  'undo', 'redo'] as const;      // `target`: the id of the edit to take back or put back; see sync.ts
/** As drawn at a note; 'none' takes the sign away. In `addNote`: the sign that was typed, to be drawn also if the key or an earlier note already gives it. */
export type Accidental = 'none' | 'natural' | 'sharp' | 'flat' | 'sharp2' | 'flat2';
export type Mark = 'staccato' | 'tenuto' | 'marcato' | 'accent';
/** Hairpins, and the written ones: cresc. and dim. with a dashed line. */
export type Line = 'cresc' | 'dim' | 'crescText' | 'dimText';
export type Head = 'normal' | 'cross' | 'diamond' | 'slash';
export type FrameText = 'title' | 'subtitle' | 'composer' | 'lyricist';      // in the frame at the top, one of each; `target` is ''
export type TextStyle = 'staff' | 'system' | 'expression' | 'rehearsal' | FrameText;
/** Behind the last bar of the selection; the repeat signs are put on and taken away with `on`. */
export type BarLine = 'normal' | 'double' | 'final' | 'dashed' | 'dotted' | 'startRepeat' | 'endRepeat' | 'repeat';
export type Jump = 'segno' | 'coda' | 'fine' | 'toCoda' | 'DC' | 'DCalFine' | 'DCalCoda' | 'DS' | 'DSalFine' | 'DSalCoda';
export type Grace = 'acciaccatura' | 'appoggiatura' | 'grace4' | 'grace16' | 'grace32' | 'after8' | 'after16' | 'after32';
export type LyricJoin = 'space' | 'hyphen' | 'hold' | 'none';
export interface Command { id: string; type: (typeof COMMAND_TYPES)[number]; target: string; pitch?: number; tpc?: number; offset?: string; voice?: number; accidental?: Accidental; duration?: string; ratio?: string;
  /** deleteRange, addTie, removeTie, setMark, setDynamic, setSlur, setLine, setHead, movePitch: the corner opposite `target`; deleteBar: the last bar to delete, if there are several. */ last?: string; /** paste: music as the engine's copyRange gave it. */ data?: string;
  /** setLyric: absent = the text stays, '' = no syllable. */ verse?: number; text?: string; /** How the word goes on; hold: the syllable before is held up to here; none: no hyphen or hold from the note before. */ join?: LyricJoin;
  /** setMark, on the chord of `target` or on all up to `last`. setDynamic has `text`, '' = none. */ mark?: Mark; /** Also setSlur (to the next note, or in every voice of the range) and setLine. */ on?: boolean; /** setLine, setBarLine */ line?: Line | BarLine; head?: Head;
  /** Several notes picked one by one: do it to these too, as one edit. For setDuration, setAccidental, setMark, setHead, setVoice, setDynamic, deleteNote, movePitch. */ also?: string[];
  /** setDuration, instead of `duration`: so many dots on the length that is there. */ dots?: number;
  /** setKey, at the bar of `target`: sharps, or flats below 0; absent = no signature here. */ key?: number; /** setTime: '3/4', 'C', 'cut'; absent = no signature here. */ time?: string; /** setTime: refused if it would split a tuplet. Every one made since commands-18 has it. */ whole?: true; /** paste: adds the bars that it needs at the end. */ grow?: true;
  /** setTempo: `text`, so many `beat`s a minute, or both; neither = none. */ bpm?: number; beat?: string; /** setText: `text`, '' = none; a rehearsal mark without `text` counts on. `target`: the note or rest, or a text to change (then no style). */ style?: TextStyle; /** setText: beside the texts that are there. */ another?: true;
  sign?: Jump; /** setEnding, over the bars from `target` to `last`: 1, 2, …; absent = none. */ ending?: number; open?: true; grace?: Grace;
  /** addNote, setNote on a drum staff: `pitch` is a drum of its drum set, which gives the voice, the head and the stem. */ drum?: true; /** addNote: marks typed with it, with commas. */ marks?: string;
  /** addTuplet: so many notes in the length of `target`, or, while writing, in `duration`. insertBar: so many bars; absent = one. */ count?: number; /** movePitch: half steps. */ by?: number;
  /** undo, redo: refused if it would change nothing. Every one made since commands-13 has it. */ visible?: true;
  /** Ties: all notes of the chord. */ chord?: true;
  /** 2: ids of new notes and rests come from their place, not from counting. Edits made since commands-8 have it. 3: also when instruments come and go, since commands-24. 4: also of accidentals, since commands-25. */ ids?: 2 | 3 | 4;
  /** setInstruments (`target` is ''): what changes, not the whole list, as somebody else may change it too. A part is its id. */ remove?: string[];
  /** `after`: a part, '' = on top, '+0' = the first one of these. */ add?: { instrument: string; after: string }[]; replace?: { part: string; instrument: string }[]; order?: string[] }
/** Longer music can't be copied, so that a paste fits in one message. */
export const MAX_PASTE = 3_000_000;

/** Where somebody is, by element ids, so that it stays on its music in everyone's layout. */
export type Spot =
  | { kind: 'select'; a: string; b?: string; also?: string[] }      // a note or rest, or a range between two corners; also: more notes, picked one by one
  | { kind: 'write'; id: string; voice: number }
  | { kind: 'lyric'; id: string; verse: number };
/** `colour`: 0, 1, … ; no two people in a score have the same. */
export interface Person { colour: number; name: string; at: Spot | null }
export const MAX_NAME = 24;
/** Of the notes picked one by one, the others are shown so many at most. */
export const MAX_ALSO = 100;

// ---- comments: beside the edit log, not in the score. See PLAN.md, step 7c. ----
/** `at`: where, for a comment that is no reply. Only the browsers understand it. Several: the music got other ids; any of them will do. */
export interface Comment { id: string; parent?: string; at?: string[]; text: string; name: string; time: string; edited?: true; resolved?: true }
export type CommentChange =
  | { do: 'add'; id: string; parent?: string; at?: string[]; text: string; name: string }
  | { do: 'edit'; id: string; text: string; name: string }      // only by who wrote it; the server knows by the account, and puts the name in itself
  | { do: 'resolve'; id: string; on: boolean }
  | { do: 'delete'; id: string }                                 // with its replies
  | { do: 'move'; id: string; at: string };                      // the same music has other ids now: these count too
export const MAX_COMMENT = 2000, MAX_COMMENTS = 1000;
const MAX_PLACES = 30;
/** What becomes of a comment. Null: it goes; undefined: nothing changes. The server decides with this, browsers show their own changes at once. */
export function changeComment(was: Comment | undefined, c: CommentChange, time: string): Comment | null | undefined {
  if (c.do === 'add') return was ? undefined : { id: c.id, ...(c.parent ? { parent: c.parent } : { at: c.at ?? [] }), text: c.text, name: c.name, time };
  if (!was) return undefined;
  if (c.do === 'delete') return null;
  if (c.do === 'edit') return was.name === c.name && was.text !== c.text ? { ...was, text: c.text, edited: true } : undefined;
  if (was.parent) return undefined;
  if (c.do === 'move') return was.at!.includes(c.at) ? undefined : { ...was, at: [...was.at!, c.at].slice(-MAX_PLACES) };
  if (c.on === !!was.resolved) return undefined;
  const { resolved, ...rest } = was;
  return c.on ? { ...rest, resolved: true } : rest;
}

/** What somebody may do with a score: everything, all but sharing, or look, listen and comment. */
export type Role = 'owner' | 'edit' | 'view';

export type ToServer =
  /** `n`: counts this page's changes, for the answer 'commented'. Sent again after a lost connection. */
  | { type: 'comment'; n: number; change: CommentChange }
  /** `have`: edits this client already has; `tab`: this page, so that its old connection can be dropped; `colour`: the one it had. */
  | { type: 'hello'; version: string; have: number; tab?: string; colour?: number }
  | { type: 'here'; at: Spot | null }      // a few times a second at most; not stored
  | { type: 'edit'; cmd: Command }
  | { type: 'hash'; at: number; hash: string };          // drift check
export type FromServer =
  /** What we may do now. First after hello, and whenever the owner changes it. null: nothing any more. */
  | { type: 'access'; role: Role | null; deleted?: boolean }
  | { type: 'comments'; all: Comment[] }                 // behind the answer to hello
  | { type: 'comment'; comment: Comment }                // new or changed
  | { type: 'commentGone'; id: string }                  // and its replies
  | { type: 'commented'; n: number }                     // yours arrived
  /** Edits `from`, `from`+1, … in order. The answer to hello has `caughtUp`, also when there are no edits. */
  | { type: 'edits'; from: number; cmds: Command[]; caughtUp?: boolean; snapshotAt?: number }
  | { type: 'people'; count: number; you: number; all: Person[] }      // someone came or left; `you`: your colour
  | { type: 'here'; person: Person }                     // somebody else moved, or has another name
  | { type: 'snapshot'; at: number }                     // someone stored one
  | { type: 'drift'; at: number }                        // two copies differ: everyone reloads
  | { type: 'refused'; message: string };

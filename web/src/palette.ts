// The palette at the side: what is put on the selected note, range or bars. The symbols are drawn with the score's own music font.
import type { BarLine, Grace, Jump, TextStyle } from './protocol';
import type { SymbolEdit, SymbolInfo } from './types';

/** `y`: half spaces below the top line of the staff, where the glyph's own line is. */
interface Glyph { x: number; y: number; code: number }
const SPACE = 5;
function icon(width: number, glyphs: Glyph[], { staff = true, size = 4 * SPACE, top = 7, height = 34 } = {}) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', String(width)); svg.setAttribute('height', String(height));
  svg.setAttribute('aria-hidden', 'true');
  if (staff) for (let l = 0; l < 5; l++) {
    const line = document.createElementNS(NS, 'path');
    line.setAttribute('d', `M0 ${top + l * SPACE + .5}H${width}`);
    line.setAttribute('stroke', 'currentColor'); line.setAttribute('stroke-width', '.7'); line.setAttribute('opacity', '.6');
    svg.append(line);
  }
  for (const g of glyphs) {
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', String(g.x)); t.setAttribute('y', String(top + g.y * SPACE / 2 + .5));
    t.setAttribute('font-family', 'Leland, Bravura'); t.setAttribute('font-size', String(size)); t.setAttribute('fill', 'currentColor');
    t.textContent = String.fromCodePoint(g.code);
    svg.append(t);
  }
  return svg;
}

export const MAJOR = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'], MINOR = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯', 'G♯', 'D♯', 'A♯'];
const SHARPS = [0, 3, -1, 2, 5, 1, 4], FLATS = [4, 1, 5, 2, 6, 3, 7];
const keyIcon = (k: number) => icon(48, (k < 0 ? FLATS : SHARPS).slice(0, Math.abs(k)).map((y, i) => ({ x: 4 + i * 5.6, y, code: k < 0 ? 0xe260 : 0xe262 })));
const digits = (n: number, y: number, width: number) => [...String(n)].map((d, i, all) => ({ x: width / 2 - all.length * 4.6 + i * 9.2, y, code: 0xe080 + Number(d) }));
const timeIcon = (t: string) => {
  if (t === 'C' || t === 'cut') return icon(30, [{ x: 10, y: 4, code: t === 'C' ? 0xe08a : 0xe08b }]);
  const [n, d] = t.split('/').map(Number) as [number, number];
  return icon(30, [...digits(n, 2, 30), ...digits(d, 6, 30)]);
};
export const TIMES: [string, string][] = [['2/4', ''], ['3/4', ''], ['4/4', ''], ['5/4', ''], ['6/4', ''], ['3/8', ''], ['5/8', ''], ['6/8', ''], ['7/8', ''], ['9/8', ''], ['12/8', ''], ['3/2', ''], ['C', 'Common time (4/4)'], ['cut', 'Cut time (2/2)']];
const ending = (n: number) => {
  const svg = icon(30, [], { staff: false }), line = document.createElementNS(svg.namespaceURI, 'path') as SVGPathElement, t = document.createElementNS(svg.namespaceURI, 'text');
  line.setAttribute('d', 'M2 24V9H28'); line.setAttribute('stroke', 'currentColor'); line.setAttribute('stroke-width', '1.5'); line.setAttribute('fill', 'none');
  t.setAttribute('x', '7'); t.setAttribute('y', '23'); t.setAttribute('font-size', '12'); t.setAttribute('fill', 'currentColor'); t.textContent = `${n}.`;
  svg.append(line, t);
  return svg;
};
const LINES: [BarLine, string, number][] = [['normal', 'Bar line', 0xe030], ['double', 'Double bar line', 0xe031], ['final', 'Final bar line', 0xe032], ['dashed', 'Dashed bar line', 0xe036], ['dotted', 'Dotted bar line', 0xe037],
  ['startRepeat', 'Start repeat; again takes it away', 0xe040], ['endRepeat', 'End repeat; again takes it away', 0xe041]];
const JUMPS: [Jump, string, number?][] = [['segno', 'Segno', 0xe047], ['coda', 'Coda', 0xe048], ['fine', 'Fine'], ['toCoda', 'To Coda'], ['DC', 'D.C.'], ['DCalFine', 'D.C. al Fine'], ['DCalCoda', 'D.C. al Coda'], ['DS', 'D.S.'], ['DSalFine', 'D.S. al Fine'], ['DSalCoda', 'D.S. al Coda']];
const GRACES: [Grace, string, number][] = [['acciaccatura', 'Acciaccatura', 0xe560], ['appoggiatura', 'Appoggiatura', 0xe562], ['grace4', 'Grace note, quarter', 0xe1d5], ['grace16', 'Grace note, 16th', 0xe1d9], ['grace32', 'Grace note, 32nd', 0xe1db],
  ['after8', 'Grace note after, 8th', 0xe1d7], ['after16', 'Grace note after, 16th', 0xe1d9], ['after32', 'Grace note after, 32nd', 0xe1db]];
const TEXTS: [TextStyle, string, string][] = [['staff', 'Staff', 'Text for this part'], ['system', 'System', 'Text for everyone'], ['expression', 'Expression', 'Expression, in italics'], ['rehearsal', 'Mark', 'Rehearsal mark']];
export const BEATS: [string, string][] = [['1/4', '♩'], ['3/8', '♩.'], ['1/2', 'half'], ['3/4', 'half .'], ['1/8', '♪'], ['3/16', '♪.']];
const WORDS = ['Grave', 'Largo', 'Lento', 'Larghetto', 'Adagio', 'Andante', 'Andantino', 'Moderato', 'Allegretto', 'Allegro', 'Vivace', 'Presto', 'Prestissimo'];
export const isTime = (t: string) => { const m = /^(\d{1,2})\/(1|2|4|8|16|32)$/.exec(t); return !!m && +m[1]! >= 1 && +m[1]! <= 32; };

export interface Palette { show(info: SymbolInfo | null): void }
/** Fills the groups that index.html has. */
export function makePalette(act: (s: SymbolEdit) => void, write: (style: TextStyle) => void, say: (text: string) => void): Palette {
  const states: ((i: SymbolInfo | null) => void)[] = [];
  const group = (id: string) => document.getElementById(id)!;
  const button = (title: string, content: Node | string, s: () => SymbolEdit, on?: (i: SymbolInfo) => boolean) => {
    const b = document.createElement('button');
    b.append(content); b.title = title; b.setAttribute('aria-label', title);
    b.onclick = () => act(s());
    if (on) states.push((i) => b.setAttribute('aria-pressed', String(!!i && on(i))));
    return b;
  };
  const input = (label: string, title: string, enter: (value: string) => void, now: (i: SymbolInfo) => string) => {
    const el = document.createElement('input');
    el.autocomplete = 'off'; el.spellcheck = false; el.placeholder = label; el.title = title; el.setAttribute('aria-label', title);
    el.addEventListener('keydown', (e) => {
      e.stopPropagation();                          // keys are for the field
      if (e.key === 'Escape') { el.value = el.dataset.now ?? ''; el.blur(); }
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      enter(el.value.trim());
    });
    states.push((i) => {
      const value = i ? now(i) : '';
      if (el !== document.activeElement || el.value === el.dataset.now) el.value = value;
      el.dataset.now = value;
    });
    return el;
  };

  group('p-keys').append(...[0, 1, 2, 3, 4, 5, 6, 7, -1, -2, -3, -4, -5, -6, -7].map((k) =>
    button(`${MAJOR[k + 7]} major, ${MINOR[k + 7]} minor`, keyIcon(k), () => ({ type: 'setKey', key: k }), (i) => i.key === k)));
  group('p-keys').append(button('No key signature here', 'None', () => ({ type: 'setKey' })));

  const time = (t: string) => { if (isTime(t)) act({ type: 'setTime', time: t }); else say('Not a time signature'); };
  group('p-times').append(...TIMES.map(([t, name]) => button(name || t, timeIcon(t), () => ({ type: 'setTime', time: t }), (i) => i.time === t)),
    input('Other', 'Another time signature, like 11/8 (Enter)', time, () => ''), button('No time signature here', 'None', () => ({ type: 'setTime' })));

  // tempo: words, a metronome mark, or both
  const words = input('Allegro', 'Tempo in words (Enter)', () => tempo(), (i) => i.tempo?.words ?? '');
  const bpm = input('120', 'Beats per minute (Enter)', () => tempo(), (i) => (i.tempo?.bpm ? String(i.tempo.bpm) : ''));
  const beat = document.createElement('select'), list = document.createElement('datalist');
  words.id = 'tempo-words'; bpm.id = 'tempo-bpm'; beat.id = 'tempo-beat'; bpm.inputMode = 'decimal';
  list.id = 'tempo-list'; words.setAttribute('list', list.id);
  list.append(...WORDS.map((w) => new Option(w)));
  beat.append(...BEATS.map(([v, text]) => new Option(text, v)));
  beat.title = 'Beat'; beat.setAttribute('aria-label', 'Beat');
  beat.onchange = () => beat.blur();                // keys belong to the score again
  states.push((i) => { if (i?.tempo?.beat) beat.value = i.tempo.beat; });
  const tempo = () => {
    const n = Number(bpm.value.trim().replace(',', '.')), text = words.value.trim();
    if (bpm.value.trim() && !(n >= 5 && n <= 999)) return say('Not a tempo');
    act({ type: 'setTempo', ...(text ? { text } : {}), ...(bpm.value.trim() ? { bpm: Math.round(n * 100) / 100, beat: beat.value } : {}) });
  };
  const set = document.createElement('button');
  set.textContent = 'Set'; set.id = 'tempo-set'; set.title = 'Put this tempo at the selection; empty fields take it away'; set.onclick = tempo;
  group('p-tempo').append(words, list, beat, '=', bpm, set);

  group('p-texts').append(...TEXTS.map(([style, name, title]) => {
    const b = document.createElement('button');
    b.textContent = name; b.title = `${title}. Enter: done, Shift+Enter: new line, Esc: cancel. Double click a text to change it`; b.dataset.style = style;
    b.onclick = () => write(style);
    return b;
  }));

  group('p-bars').append(...LINES.map(([l, name, code]) => button(name, icon(26, [{ x: l === 'startRepeat' || l === 'endRepeat' ? 7 : 11, y: 8, code }]),
    () => ({ type: 'setBarLine', line: l }), (i) => (l === 'startRepeat' ? i.startRepeat : l === 'endRepeat' ? i.endRepeat : !i.endRepeat && i.barLine === l))));
  group('p-repeats').append(...JUMPS.map(([sign, name, code]) => button(`${name}; again takes it away`, code ? icon(24, [{ x: 4, y: 7, code }], { staff: false }) : name, () => ({ type: 'setJump', sign }), (i) => i.jumps.includes(sign))),
    ...[1, 2, 3].map((n) => { const b = button(`Ending ${n}, over the selected bars; again takes it away`, ending(n), () => ({ type: 'setEnding', ending: n, ...(n > 1 ? { open: true as const } : {}) }), (i) => i.ending === n); return b; }));
  group('p-graces').append(...GRACES.map(([grace, name, code]) => button(name, icon(24, [{ x: 7, y: 7, code }], { staff: false, size: 22 }), () => ({ type: 'addGrace', grace }))));

  return { show(info) { for (const s of states) s(info); } };
}

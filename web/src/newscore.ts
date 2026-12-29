// The "New score" window: instruments, title, key, time and so on. The engine builds the score (engine/src/create.cpp).
// It is also the "Instruments" window of an open score, where they are added, removed, moved and replaced.
import { BEATS, isTime, MAJOR, MINOR, TIMES } from './palette';
import type { InstrumentList, NewScore, Part, PartChange, PartList } from './types';

/** Our own categories, at the top of a family; the ids are those in MuseScore's share/instruments/instruments.xml. */
const OWN: { family: string; name: string; instruments: string[] }[] = [
  { family: 'common', name: 'Acapella', instruments: ['soprano', 'mezzo-soprano', 'alto', 'tenor', 'baritone', 'bass', 'drumset', 'piano'] },
];

/** The order it starts with: voices on top, then keyboards, then the rest. Desktop's is "orchestra", with drums and piano above the voices. */
const ORDER = 'choir';

type Item = InstrumentList['groups'][number]['items'][number] & { group: string; at: number };
/** A line of the chosen ones. `part`: it is in the score already; then `item` is what replaces it. */
interface Row { item?: Item; part?: Part }

/** What was changed in the window, and not the whole list: somebody else may be changing it too. Null: nothing. */
export function partChange(was: Part[], rows: { item?: { id: string }; part?: Part }[]): PartChange | null {
  const left = rows.flatMap((r) => r.part?.id ?? []), stayed = was.map((p) => p.id).filter((id) => left.includes(id));
  const remove = was.map((p) => p.id).filter((id) => !left.includes(id)), add: PartChange['add'] = [];
  rows.forEach((r, i) => {
    const before = rows[i - 1];
    if (!r.part) add.push({ instrument: r.item!.id, after: !before ? '' : before.part?.id ?? `+${add.length - 1}` });
  });
  const replace = rows.flatMap((r) => (r.part && r.item && r.item.id !== r.part.instrument ? { part: r.part.id, instrument: r.item.id } : []));
  const c: PartChange = { ...(remove.length ? { remove } : {}), ...(add.length ? { add } : {}), ...(replace.length ? { replace } : {}), ...(left.join() !== stayed.join() ? { order: left } : {}) };
  return Object.keys(c).length ? c : null;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...inside: (Node | string)[]) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...inside);
  return e;
};
/** Capitals and accents don't matter, and "bb clarinet" finds "Clarinet in B♭". */
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/♭/g, 'b').replace(/♯/g, '#').toLowerCase();

export interface NewScoreWindow { open(): void; fill(list: InstrumentList): void; /** For the open score. */ change(parts: PartList): void }
export function makeNewScore(dialog: HTMLDialogElement, ask: () => void, create: (o: NewScore) => void, change: (c: PartChange) => void): NewScoreWindow {
  const get = <T extends HTMLElement>(id: string) => dialog.querySelector<T>(`#new-${id}`)!;
  const form = dialog.querySelector('form')!, search = get<HTMLInputElement>('search'), family = get<HTMLSelectElement>('family'), categories = get('categories'), found = get('found'), chosenEl = get('chosen');
  const order = get<HTMLSelectElement>('order'), title = get<HTMLInputElement>('title'), composer = get<HTMLInputElement>('composer'), key = get<HTMLSelectElement>('key');
  const time = get<HTMLSelectElement>('time'), other = get<HTMLInputElement>('time-other'), bars = get<HTMLInputElement>('bars'), beat = get<HTMLSelectElement>('beat'), bpm = get<HTMLInputElement>('bpm');
  const say = (text: string) => { get('error').textContent = text; };          // a toast would be behind the window
  let category = '';
  let list: InstrumentList | null = null, all: Item[] = [], chosen: Row[] = [];
  let open: PartList | null = null;                // the open score's; null: a new score
  let replacing: Row | null = null, sure = false;   // sure: asked about the music that goes

  key.append(...[0, 1, 2, 3, 4, 5, 6, 7, -1, -2, -3, -4, -5, -6, -7].map((k) => new Option(`${MAJOR[k + 7]} major, ${MINOR[k + 7]} minor`, String(k))));
  time.append(...TIMES.map(([t, name]) => new Option(name || t, t)), new Option('Other', 'other'));
  beat.append(...BEATS.map(([v, text]) => new Option(text, v)));
  time.onchange = () => { other.hidden = time.value !== 'other'; if (!other.hidden) other.focus(); };

  /** Where this order puts an instrument; null: orders by hand. */
  const place = (i: Item) => list?.orders[Number(order.value)]?.places[i.at] ?? null;
  const itemOf = (r: Row) => r.item ?? all.find((i) => i.id === r.part!.instrument);
  const placeOf = (r: Row) => { const i = itemOf(r); return i ? place(i) : null; };
  const nameOf = (r: Row) => r.item?.name ?? r.part!.name;
  function add(i: Item) {
    if (replacing) {
      const r = replacing;
      if (r.part!.drums !== !!i.drums) return say(r.part!.drums ? 'Only by other drums' : 'Not by drums');
      if (i.tab) return say('Not by tablature');
      if (i.id === r.part!.instrument) delete r.item; else r.item = i;
      replacing = null;
      return showChosen(chosen.indexOf(r));
    }
    if (chosen.length >= 100) return say('Too many instruments');
    const p = place(i), at = p === null ? -1 : chosen.findIndex((c) => (placeOf(c) ?? -1) > p);
    chosen.splice(at < 0 ? chosen.length : at, 0, { item: i });
    showChosen(at < 0 ? chosen.length - 1 : at);
  }
  /** As on desktop: an instrument is in one category (Woodwinds), and that is in several families (Common, Jazz). No family: all. */
  const inFamily = (i: Item) => !family.value || i.genres.includes(family.value);
  function matches() {
    const words = plain(search.value).split(/\s+/).filter(Boolean);
    if (!words.length) {
      const own = OWN.find((o) => o.family === family.value && o.name === category);
      return own ? own.instruments.flatMap((id) => all.find((i) => i.id === id) ?? []) : all.filter((i) => inFamily(i) && i.group === category);
    }
    const rank = (i: Item) => (plain(i.name).startsWith(words[0]!) ? 0 : 2) + (i.genres.includes('common') ? 0 : 1);
    return all.filter((i) => words.every((w) => plain(i.name).includes(w))).sort((a, b) => rank(a) - rank(b));     // searches them all, as desktop does
  }
  function showFound() {
    const items = matches();
    for (const b of categories.querySelectorAll('button')) b.setAttribute('aria-pressed', String(!search.value.trim() && b.value === category));
    found.replaceChildren(...items.map((i) => {
      const b = el('button', { type: 'button', textContent: i.name, title: replacing ? `Instead of ${nameOf(replacing)}` : 'Add' });
      b.onclick = () => add(i);
      return b;
    }), ...(items.length || !list ? [] : ['Nothing found']));
    found.scrollTop = 0;
  }
  function showCategories() {
    const names = [...OWN.filter((o) => o.family === family.value).map((o) => o.name), ...new Set(all.filter(inFamily).map((i) => i.group))];
    if (!names.includes(category)) category = names[0] ?? '';
    categories.replaceChildren(...names.map((name) => {
      const b = el('button', { type: 'button', textContent: name, value: name });
      b.onclick = () => { category = name; search.value = ''; showFound(); };
      return b;
    }));
    categories.scrollTop = 0;
    showFound();
  }
  function showChosen(at = -1) {
    const total = new Map<Item, number>(), seen = new Map<Item, number>();
    for (const { item: i } of open ? [] : chosen) total.set(i!, (total.get(i!) ?? 0) + 1);
    sure = false;
    chosenEl.replaceChildren(...chosen.map((row, n) => {
      const i = row.item;
      if (i) seen.set(i, (seen.get(i) ?? 0) + 1);
      const name = i && (total.get(i) ?? 0) > 1 ? `${i.name} ${seen.get(i)}` : nameOf(row);
      const act = (text: string, what: string, off: boolean, f: () => void) => {
        const b = el('button', { type: 'button', textContent: text, title: what, disabled: off });
        b.setAttribute('aria-label', `${what}: ${name}`);
        b.onclick = f;
        return b;
      };
      const move = (by: number) => () => {
        [chosen[n], chosen[n + by]] = [chosen[n + by]!, chosen[n]!];
        showChosen(n + by);
        const [up, down] = chosenEl.children[n + by]!.querySelectorAll('button');       // the same button again, for a second step
        const b = by < 0 ? up! : down!;
        (b.disabled ? (by < 0 ? down! : up!) : b).focus();
      };
      const swap = row.part ? [act('Replace', 'Replace by another instrument; the notes stay', false, () => { replacing = replacing === row ? null : row; showChosen(n); search.focus(); })] : [];
      swap[0]?.setAttribute('aria-pressed', String(replacing === row));
      return el('li', {}, el('span', { textContent: name, title: row.part && i ? `${name} instead of ${row.part.name}` : name }), ...swap, act('↑', 'Move up', !n, move(-1)), act('↓', 'Move down', n === chosen.length - 1, move(1)),
        act('×', 'Remove', false, () => { chosen.splice(n, 1); if (replacing === row) replacing = null; showChosen(); (chosenEl.children[Math.min(n, chosen.length - 1)]?.querySelector<HTMLElement>('button:last-child') ?? search).focus(); }));
    }));
    if (at >= 0) chosenEl.children[at]?.scrollIntoView({ block: 'nearest' });
    get('none').hidden = chosen.length > 0;
    get('create').textContent = open ? 'OK' : 'Create';
    say(replacing ? `Choose what replaces ${nameOf(replacing)}` : '');
    for (const b of found.querySelectorAll('button')) b.title = replacing ? `Instead of ${nameOf(replacing)}` : 'Add';
  }
  search.oninput = showFound;
  family.onchange = () => { search.value = ''; showCategories(); };
  order.onchange = () => { if (order.value !== '') chosen.sort((a, b) => placeOf(a)! - placeOf(b)!); showChosen(); };
  get('cancel').onclick = () => dialog.close();
  form.onsubmit = (e) => {
    e.preventDefault();
    say('');
    if (document.activeElement === search) {        // Enter adds the first one found
      const first = search.value.trim() ? matches()[0] : undefined;
      if (first) { add(first); search.select(); }
      return;
    }
    if (!list || !chosen.length) { search.focus(); return say('Choose an instrument'); }
    if (open) {
      const c = partChange(open.parts, chosen), gone = open.parts.filter((p) => p.music && c?.remove?.includes(p.id));
      if (gone.length && !sure) {
        sure = true;
        get('create').textContent = 'Remove';
        return say(gone.length === 1 ? `Remove ${gone[0]!.name} and its music?` : `Remove ${gone.length} instruments and their music?`);
      }
      dialog.close();
      if (c) change(c);
      return;
    }
    const t = time.value === 'other' ? other.value.trim() : time.value, n = Number(bpm.value.trim().replace(',', '.'));
    if (time.value === 'other' && !isTime(t)) { other.focus(); return say('Not a time signature'); }
    if (bpm.value.trim() && !(n >= 5 && n <= 999)) { bpm.focus(); return say('Not a tempo'); }
    const o = list.orders[Number(order.value)], text = (i: HTMLInputElement) => i.value.trim();
    dialog.close();
    create({ instruments: chosen.map((r) => r.item!.id), time: t, key: Number(key.value), bars: Number(bars.value), ...(order.value !== '' && o ? { order: o.id } : {}),
      ...(text(title) ? { title: text(title) } : {}), ...(text(composer) ? { composer: text(composer) } : {}), ...(bpm.value.trim() ? { bpm: Math.round(n * 100) / 100, beat: beat.value } : {}) });
  };

  function start() {
    family.value = 'common';
    const at = list!.orders.findIndex((o) => o.id === (open ? open.order : ORDER));
    order.value = at < 0 ? '' : String(at);
    showCategories();
  }

  function show(parts: PartList | null) {
    if (!list) ask();
    form.reset();
    category = '';
    time.value = '4/4'; other.hidden = true;
    open = parts;
    replacing = null;
    chosen = parts ? parts.parts.map((part) => ({ part })) : [];
    dialog.querySelector('#new-heading')!.textContent = parts ? 'Instruments' : 'New score';
    get('details').hidden = !!parts;
    order.parentElement!.hidden = !!parts;          // the score has its order
    showChosen();
    if (list) start();
    dialog.showModal();
    search.focus();
  }
  return {
    open: () => show(null),
    change: (parts) => show(parts),
    fill(l) {
      list = l;
      all = l.groups.flatMap((g) => g.items.map((i) => ({ ...i, group: g.name }))).map((i, at) => ({ ...i, at }));
      const [common, ...rest] = [...l.genres].sort((a, b) => Number(b.id === 'common') - Number(a.id === 'common')).map((g) => new Option(g.name, g.id));
      family.replaceChildren(common!, new Option('All instruments', ''), ...rest);
      order.replaceChildren(...l.orders.map((o, i) => new Option(o.name, String(i))), new Option('By hand', ''));
      start();
    },
  };
}

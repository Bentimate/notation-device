// The Comments panel at the right, and the markers in the score. A comment is attached to a note, a range or bars (worker.ts); the
// server keeps them. Only who wrote it can edit it, everybody can resolve and delete.
import { MAX_COMMENT } from './protocol';
import type { CommentEntry, CommentText, ToWorker } from './types';

interface Options {
  send(m: ToWorker): void;
  /** Our account's, or null without one. */
  name(): string | null;
  colourOf(n: number): string;
  /** Around the pages: where to put a marker. Null: that page isn't there. */
  spot(place: CommentEntry['place']): { left: number; top: number } | null;
  pages: HTMLElement;
  /** Shared, so that there can be comments. */
  live(): boolean;
  show(el: HTMLElement): void;           // scrolls there
  moved(): void;                         // the panel came or went
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  if (className) e.className = className;
  return e;
};
const button = (text: string, run: () => void) => { const b = el('button', text); b.type = 'button'; b.onclick = (e) => { e.stopPropagation(); run(); }; return b; };
function when(iso: string) {
  const d = new Date(iso), now = new Date(), day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const ago = Math.round((day(now) - day(d)) / 86400000);
  return ago <= 0 ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ago === 1 ? 'yesterday' : d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

export function createComments(o: Options) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = $('comments'), list = $('comment-list'), openButton = $('comments-open'), resolved = $<HTMLInputElement>('comments-resolved');
  let all: CommentEntry[] = [];
  let on: string | null = null;                // the one that was clicked
  let marks: HTMLElement[] = [];
  /** What is being typed: a new one, a reply to one, or a change of one's own. `sent`: gone once the comment with this id is there. */
  let draft: { kind: 'new' | 'reply' | 'edit'; id: string; at?: string; label?: string; text: string; sent?: string } | null = null;
  let sure: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;      // Delete was clicked once

  // the keys belong to the panel, not to the score
  panel.addEventListener('keydown', (e) => e.stopPropagation());

  /** By name, so that everybody sees the same. */
  function colour(name: string) {
    let h = 0;
    for (const c of name) h = (h * 31 + c.codePointAt(0)!) >>> 0;
    return o.colourOf(h);
  }

  function open(yes: boolean) {
    if (yes === !panel.hidden) return;
    panel.hidden = !yes;
    document.body.classList.toggle('with-comments', yes);
    openButton.setAttribute('aria-pressed', String(yes));
    if (!yes) { draft = null; on = null; }
    render();
    o.moved();
  }
  openButton.onclick = () => { open(panel.hidden); openButton.blur(); };
  resolved.onchange = () => { render(); resolved.blur(); };

  function form(label: string, action: string) {
    const f = el('form'), t = el('textarea'), d = draft!;
    t.value = d.text;
    t.rows = 3;
    t.maxLength = MAX_COMMENT;
    t.setAttribute('aria-label', label);
    t.oninput = () => { d.text = t.value; };
    const cancel = () => { draft = null; render(); };
    f.onsubmit = (e) => {
      e.preventDefault();
      const text = t.value.trim(), name = o.name();
      if (!name) return;
      if (!text) return cancel();
      if (d.kind === 'edit') { o.send({ type: 'comment', change: { do: 'edit', id: d.id, text, name } }); return cancel(); }
      d.sent = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
      o.send({ type: 'comment', change: { do: 'add', id: d.sent, text, name, ...(d.kind === 'reply' ? { parent: d.id } : { at: [d.at!] }) } });
    };
    t.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); f.requestSubmit(); }
    };
    const row = el('div', '', 'row');
    row.append(el('button', action), button('Cancel', cancel));
    f.append(t, row);
    f.onclick = (e) => e.stopPropagation();
    return f;
  }

  function remove(id: string) {
    if (sure?.id === id) {
      clearTimeout(sure.timer);
      sure = null;
      return o.send({ type: 'comment', change: { do: 'delete', id } });
    }
    if (sure) clearTimeout(sure.timer);
    sure = { id, timer: setTimeout(() => { sure = null; render(); }, 4000) };
    render();
  }

  function words(c: CommentText, more: HTMLElement[]) {
    const box = el('div', '', 'comment-text'), head = el('p', '', 'by'), who = el('b', c.name), row = el('div', '', 'row');
    who.style.setProperty('--c', colour(c.name));
    const time = el('time', when(c.time) + (c.edited ? ', edited' : ''));
    time.dateTime = c.time;
    time.title = new Date(c.time).toLocaleString();
    head.append(who, time);
    box.append(head);
    if (draft?.kind === 'edit' && draft.id === c.id) { box.append(form('Edit the comment', 'Save')); return box; }
    box.append(el('p', c.text, 'words'));
    row.append(...more);
    if (c.mine) row.append(button('Edit', () => { draft = { kind: 'edit', id: c.id, text: c.text }; render(true); }));
    row.append(button(sure?.id === c.id ? 'Really delete?' : 'Delete', () => remove(c.id)));
    box.append(row);
    return box;
  }

  function card(c: CommentEntry) {
    const li = el('li');
    li.dataset.id = c.id;
    li.classList.toggle('on', on === c.id);
    li.classList.toggle('resolved', !!c.resolved);
    const where = button(c.place.label, () => go(c.id, true));
    where.className = 'where';
    where.title = 'Show it in the score';
    li.append(where, words(c, [
      button('Reply', () => { if (o.name()) { draft = { kind: 'reply', id: c.id, text: '' }; render(true); } }),
      button(c.resolved ? 'Reopen' : 'Resolve', () => o.send({ type: 'comment', change: { do: 'resolve', id: c.id, on: !c.resolved } })),
    ]));
    for (const r of c.replies) { const box = words(r, []); box.classList.add('reply'); li.append(box); }
    if (draft?.kind === 'reply' && draft.id === c.id) { const f = form('Reply', 'Reply'); f.classList.add('reply'); li.append(f); }
    li.onclick = () => { if (!getSelection()?.toString()) go(c.id, true); };
    return li;
  }

  /** `focus`: a field was just opened. */
  function render(focus = false) {
    const active = document.activeElement, typing = active instanceof HTMLTextAreaElement && panel.contains(active) ? [active.selectionStart, active.selectionEnd] as const : null;
    const shown = all.filter((c) => !c.resolved || resolved.checked), unresolved = all.filter((c) => !c.resolved).length;
    $('comments-count').textContent = unresolved ? String(unresolved) : '';
    if (!panel.hidden) {
      const fresh = $('comment-new');
      fresh.replaceChildren();
      if (draft?.kind === 'new') fresh.append(el('p', draft.label, 'where'), form('Comment', 'Comment'));
      list.replaceChildren(...shown.map(card));
      $('comment-none').textContent = o.live() ? 'No comments yet. Right click a note or bar to write one.' : 'Share this score to comment.';
      $('comment-none').hidden = shown.length > 0 || draft?.kind === 'new';
      const t = panel.querySelector('textarea');
      if (t && (focus || typing)) { t.focus(); if (typing && !focus) t.setSelectionRange(...typing); else t.setSelectionRange(t.value.length, t.value.length); }
    }
    place();
  }

  function place() {
    for (const m of marks) m.remove();
    marks = [];
    const taken = new Map<string, number>();
    for (const c of all) {
      if (c.resolved) continue;
      const at = o.spot(c.place);
      if (!at) continue;
      const key = `${Math.round(at.left / 8)}/${Math.round(at.top / 8)}`, n = taken.get(key) ?? 0;
      taken.set(key, n + 1);
      const b = button('', () => { open(true); go(c.id, false); });
      b.className = 'comment-mark';
      b.classList.toggle('on', on === c.id);
      b.dataset.id = c.id;
      b.title = `${c.name}: ${c.text.length > 80 ? `${c.text.slice(0, 80)}...` : c.text}`;
      b.setAttribute('aria-label', `Comment by ${c.name}, ${c.place.label}`);
      b.style.cssText = `left:${at.left + 14 * n}px;top:${at.top}px`;
      b.style.setProperty('--c', colour(c.name));
      o.pages.append(b);
      marks.push(b);
    }
  }

  /** Marks one in the list and in the score, and scrolls to the other end of it. */
  function go(id: string, score: boolean) {
    on = id;
    render();
    const mark = marks.find((m) => m.dataset.id === id), li = list.querySelector<HTMLElement>('li.on');
    if (score) { if (mark) o.show(mark); } else li?.scrollIntoView({ block: 'nearest' });
  }

  return {
    set(c: CommentEntry[]) {
      all = c;
      const texts = c.flatMap((x) => [x as CommentText, ...x.replies]);
      if (draft?.sent && texts.some((x) => x.id === draft!.sent)) { if (draft.kind === 'new') on = draft.sent; draft = null; }
      else if (draft && draft.kind !== 'new' && !texts.some((x) => x.id === draft!.id)) draft = null;       // deleted meanwhile
      if (on && !c.some((x) => x.id === on)) on = null;
      render();
    },
    /** A field for a comment on what is selected. */
    begin(at: string, label: string) {
      if (!o.name()) return;
      open(true);
      draft = { kind: 'new', id: '', at, label, text: draft?.kind === 'new' ? draft.text : '' };
      render(true);
      panel.scrollTop = 0;
    },
    place,
    close: () => open(false),
    refresh: () => render(),
    width: () => (panel.hidden ? 0 : panel.offsetWidth),
  };
}

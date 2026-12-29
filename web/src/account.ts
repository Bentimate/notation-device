// Accounts in the page: logging in, choosing a password from a one-time link, and the windows "People" and "Share". The server decides
// everything (server/accounts.ts); here is only what shows it.
import type { Role } from './protocol';

export interface Me { id: string; name: string; admin: boolean }
export interface ScoreEntry { id: string; title: string; role: Role; owner: string | null; days?: number }
/** Null: the server can't be reached, so there are only files of one's own. */
export let me: Me | null = null;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', props: object = {}): HTMLElementTagNameMap[K] => Object.assign<HTMLElement, object, object>(document.createElement(tag), text ? { textContent: text } : {}, props) as HTMLElementTagNameMap[K];

export class Refused extends Error { readonly status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export async function api<T>(path: string, body?: object): Promise<T> {
  let r: Response;
  try { r = await fetch(`/api/${path}`, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}); } catch { throw new Refused(0, 'No connection'); }
  const b = await r.json().catch(() => null) as (T & { error?: string }) | null;
  if (!r.ok || !b) throw new Refused(r.status, b?.error ?? 'No connection');
  return b;
}
const why = (e: unknown) => (e instanceof Refused ? e.message : 'Error');

/** Shows the login page if need be. True once the app can start. */
export async function enter(): Promise<boolean> {
  const token = /^#password=([\w-]+)$/.exec(location.hash)?.[1];
  if (token) {
    history.replaceState(null, '', location.pathname + location.search);      // not to stay in the address or the history
    try { me = await choose((await api<{ name: string }>('link', { token })).name, token); return true; } catch (e) { if (e instanceof Refused && e.status === 404) await login(e.message); else await login(why(e)); return true; }
  }
  try { me = await api<Me>('me'); } catch (e) { if (e instanceof Refused && e.status === 401) await login(); }
  return true;
}

/** The window over everything. Goes on when `send` has worked. */
function gate(title: string, text: string, fields: HTMLElement[], go: string, send: () => Promise<Me>, error = ''): Promise<Me> {
  return new Promise((done) => {
    const form = el('form'), problem = el('p', error, { className: 'problem' }), button = el('button', go), root = $('gate');
    problem.setAttribute('role', 'alert');
    form.append(el('h1', title), ...(text ? [el('p', text)] : []), ...fields, problem, button);
    form.onsubmit = async (e) => {
      e.preventDefault();
      button.disabled = true;
      problem.textContent = '';
      try { const who = await send(); root.hidden = true; root.replaceChildren(); done(who); } catch (x) { problem.textContent = why(x); form.querySelector<HTMLInputElement>('input[type=password]')?.select(); }
      button.disabled = false;
    };
    root.replaceChildren(form);
    root.hidden = false;
    form.querySelector<HTMLInputElement>('input:not([hidden])')?.focus();
  });
}
function field(label: string, props: Partial<HTMLInputElement>, auto: string) {
  const input = el('input', '', { required: true, ...props }), l = el('label', label);
  input.setAttribute('autocomplete', auto);
  l.append(input);
  return { l, input };
}
async function login(error = '') {
  const name = field('Username', { type: 'text', spellcheck: false, autocapitalize: 'none' }, 'username'), password = field('Password', { type: 'password' }, 'current-password');
  me = await gate('Log in', '', [name.l, password.l, el('p', 'Forgot it? Ask for a new link.', { className: 'small' })], 'Log in', () => api<Me>('login', { name: name.input.value, password: password.input.value }), error);
}
function choose(name: string, token: string) {
  const user = el('input', '', { type: 'text', value: name, hidden: true, readOnly: true });           // for the browser's password manager
  user.setAttribute('autocomplete', 'username');
  const one = field('Password', { type: 'password', minLength: 10 }, 'new-password'), two = field('The same again', { type: 'password' }, 'new-password');
  const note = el('p', 'Your username is ', { className: 'name' });
  note.append(el('b', name), '. Log in with it and your new password from now on.');
  return gate(`Hello ${name}`, 'Choose a password, at least 10 characters. Best one that you don\'t use elsewhere.', [note, user, one.l, two.l], 'Save', () => {
    if (one.input.value !== two.input.value) throw new Refused(0, 'They are not the same');
    return api<Me>('password', { token, password: one.input.value });
  });
}
export async function logOut() { await api('logout', {}); location.href = '/'; }

type Toast = (text: string, bad?: boolean) => void;
async function copy(text: string, toast: Toast) { try { await navigator.clipboard.writeText(text); toast('Link copied'); } catch { toast('Copy the link yourself', true); } }

// ---- People: for the administrator ----
interface Person { id: string; name: string; admin: boolean; ready: boolean }
export async function peopleWindow(toast: Toast) {
  const root = $<HTMLDialogElement>('people'), list = $('people-list'), form = $<HTMLFormElement>('people-new'), name = $<HTMLInputElement>('people-name'), link = $('people-link'), url = $<HTMLInputElement>('people-url');
  const show = async () => {
    const all = await api<Person[]>('people');
    list.replaceChildren(...all.map((p) => {
      const li = el('li'), text = el('span', p.name);
      if (p.admin || !p.ready) text.append(el('small', p.admin ? 'administrator' : 'no password yet'));
      li.append(text, el('button', 'New link', { type: 'button', title: 'A one-time link to choose a password', onclick: () => act(async () => offer(p.name, (await api<{ token: string }>(`people/${p.id}/link`, {})).token)) }));
      if (!p.admin) li.append(el('button', 'Remove', { type: 'button', onclick: () => { if (confirm(`Remove ${p.name}? Their scores become yours.`)) void act(async () => { await api(`people/${p.id}/remove`, {}); link.hidden = true; await show(); }); } }));
      return li;
    }));
  };
  const act = async (f: () => Promise<void>) => { try { await f(); } catch (e) { toast(why(e), true); } };
  const offer = (who: string, token: string) => {
    url.value = `${location.origin}/#password=${token}`;
    $('people-for').textContent = `Send this link to ${who}. It works once, for 7 days.`;
    link.hidden = false;
    url.select();
  };
  link.hidden = true;
  $('people-copy').onclick = () => void copy(url.value, toast);
  $('people-close').onclick = () => root.close();
  form.onsubmit = (e) => {
    e.preventDefault();
    void act(async () => { const who = name.value.trim(), r = await api<{ token: string }>('people', { name: who }); name.value = ''; offer(who, r.token); await show(); });
  };
  await act(async () => { await show(); if (!root.open) root.showModal(); });
}

// ---- Share: for the owner of a score ----
export async function shareWindow(score: string, toast: Toast) {
  const root = $<HTMLDialogElement>('sharing'), list = $('sharing-list');
  try {
    const [all, now] = await Promise.all([api<{ id: string; name: string }[]>('names'), api<{ people?: { id: string; role: Role }[] }>(`scores/${score}/access`)]);
    const roles = new Map(now.people?.map((p) => [p.id, p.role]));
    list.replaceChildren(...all.filter((p) => p.id !== me?.id).map((p) => {
      const li = el('li'), pick = el('select');
      let was: string = roles.get(p.id) ?? '';
      for (const [value, text] of [['', 'No access'], ['view', 'Can view'], ['edit', 'Can edit']] as const) pick.append(el('option', text, { value }));
      pick.value = was;
      pick.setAttribute('aria-label', p.name);
      pick.onchange = async () => {
        try { await api(`scores/${score}/access`, { person: p.id, role: pick.value || null }); was = pick.value; } catch (e) { pick.value = was; toast(why(e), true); }
      };
      li.append(el('span', p.name), pick);
      return li;
    }));
    $('sharing-none').hidden = list.childElementCount > 0;
    $('sharing-close').onclick = () => root.close();
    root.showModal();
  } catch (e) { toast(why(e), true); }
}

const BIN_ICON = '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 5.5h13M8 5.5V3h4v2.5M5 5.5l.8 11.5h8.4L15 5.5M8.3 8.5v5.5M11.7 8.5v5.5"/></svg>';
// ---- names: no two of one's own scores should look the same in the list ----
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** `saved`: one's own score of that name, the last opened first; `free`: the name with a number, if it is taken. */
export async function nameFor(name: string): Promise<{ saved?: ScoreEntry; free: string }> {
  const all = me ? await api<ScoreEntry[]>('scores').catch(() => []) : [], own = all.filter((s) => s.role === 'owner' && s.days === undefined);
  const taken = (n: string) => own.find((s) => same(s.title || 'Untitled score', n)), saved = taken(name);
  if (!saved) return { free: name };
  const base = name.trim().replace(/ \(\d+\)$/, '');
  for (let i = 2; ; i++) if (!taken(`${base} (${i})`)) return { saved, free: `${base} (${i})` };
}

/** The scores one may open, the last one opened first. */
export async function showScores(root: HTMLElement, open: (id: string) => void, toast: Toast) {
  if (!me) return;
  const list = await api<ScoreEntry[]>('scores').catch(() => null), all = list?.filter((s) => s.days === undefined), bin = list?.filter((s) => s.days !== undefined) ?? [];
  const act = async (id: string, what: 'delete' | 'restore') => { try { await api(`scores/${id}/${what}`, {}); await showScores(root, open, toast); } catch (e) { toast(why(e), true); } };
  root.replaceChildren(el('h2', 'Your scores'), ...(all?.length ? [el('ul')] : [el('p', all ? 'None yet. Start a new one, or open a file.' : 'Can\'t load them, reload the page')]));
  root.querySelector('ul')?.append(...all!.map((s) => {
    const li = el('li'), a = el('a', '', { href: `/?score=${s.id}` }), more = [s.role === 'owner' ? '' : s.owner ?? '', s.role === 'view' ? 'view only' : ''].filter(Boolean).join(', ');
    a.append(el('span', s.title || 'Untitled score'), el('small', more));
    a.onclick = (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); open(s.id); };
    li.append(a);
    if (s.role === 'owner') {
      const b = el('button', '', { type: 'button', title: 'Delete', innerHTML: BIN_ICON, onclick: () => { if (confirm(`Delete "${s.title || 'Untitled score'}"? Nobody can open it any more. You can restore it for 30 days.`)) void act(s.id, 'delete'); } });
      b.setAttribute('aria-label', `Delete ${s.title || 'Untitled score'}`);
      li.append(b);
    }
    return li;
  }));
  if (!bin.length) return;
  const more = el('details'), ul = el('ul');
  ul.append(...bin.map((s) => {
    const li = el('li'), text = el('span', s.title || 'Untitled score');
    li.append(text, el('small', `${s.days} day${s.days === 1 ? '' : 's'} left`), el('button', 'Restore', { type: 'button', onclick: () => void act(s.id, 'restore') }));
    return li;
  }));
  more.append(el('summary', `Deleted (${bin.length})`), ul);
  root.append(more);
}

// Menus: the right-click menu on the score, and the mixer's sounds. An item with `sub` opens another list beside it, as on desktop.
export interface MenuItem { text: string; key?: string; run?: () => void; off?: boolean; /** The one in use, or the list that holds it. */ on?: boolean; sub?: Items }
export type Items = (MenuItem | null)[];          // null: a line between two groups

const REST = 180;                                 // ms on another item before its list takes the place of the open one: on the way there one crosses others
const root = document.createElement('div');
root.id = 'menu';
let open: HTMLElement[] = [];                     // from the first list to the innermost
let owner: Element | null = null;                 // the button that opened it
let timer: ReturnType<typeof setTimeout> | null = null;
function list(el: HTMLElement) {
  el.classList.add('menu');
  el.hidden = true;
  el.setAttribute('role', 'menu');
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  document.body.append(el);
  return el;
}
list(root);
const wait = (f: (() => void) | null) => { if (timer) clearTimeout(timer); timer = f && setTimeout(() => { timer = null; f(); }, REST); };

export function closeMenu() { closeFrom(0); owner?.classList.remove('open'); owner = null; }
function closeFrom(level: number) {
  wait(null);
  for (const el of open.splice(level)) {
    if (el === root) { el.hidden = true; el.replaceChildren(); } else el.remove();
  }
  open.at(-1)?.querySelector('[aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
}
function fill(el: HTMLElement, items: Items, level: number) {
  el.replaceChildren(...items.map((i) => {
    if (!i) return document.createElement('hr');
    const b = document.createElement('button'), text = document.createElement('span'), key = document.createElement('kbd');
    b.setAttribute('role', 'menuitem');
    b.tabIndex = -1;
    b.disabled = !!i.off;
    if (i.on) b.setAttribute('aria-current', 'true');
    text.textContent = i.text;
    key.textContent = i.sub ? '▸' : i.key ?? '';
    if (i.sub) key.setAttribute('aria-hidden', 'true');
    b.append(text, key);
    if (i.sub) {
      const show = (first = false) => {
        if (b.getAttribute('aria-expanded') !== 'true') {
          closeFrom(level + 1);
          b.setAttribute('aria-expanded', 'true');
          const r = b.getBoundingClientRect();
          put(list(document.createElement('div')), i.sub!, r.right - 2, r.top - 5, r.left + 2);
        }
        if (first) focusOn(open[level + 1]!);
      };
      b.setAttribute('aria-haspopup', 'menu');
      b.setAttribute('aria-expanded', 'false');
      b.onclick = (e) => show(!e.detail);         // from the keyboard: into the list
      b.onpointerenter = () => { b.focus({ preventScroll: true }); if (open.length > level + 1) wait(show); else show(); };
    } else {
      b.onclick = () => { closeMenu(); i.run?.(); };
      b.onpointerenter = () => { b.focus({ preventScroll: true }); if (open.length > level + 1) wait(() => closeFrom(level + 1)); };
    }
    return b;
  }));
  el.onpointerenter = () => { if (level === open.length - 1) wait(null); };      // arrived in the list: it stays
}
/** The item in use, else the first one. */
function focusOn(el: HTMLElement) { (el.querySelector<HTMLElement>('button[aria-current]:enabled') ?? el.querySelector<HTMLElement>('button:enabled'))?.focus(); }
/** `left`: where its right edge goes if there is no room at the right. */
function put(el: HTMLElement, items: Items, x: number, y: number, left = x) {
  fill(el, items, open.length);
  open.push(el);
  el.hidden = false;
  el.style.left = `${Math.max(4, x + el.offsetWidth > innerWidth - 4 ? (left === x ? innerWidth - 4 : left) - el.offsetWidth : x)}px`;
  el.style.top = `${Math.max(4, Math.min(y, innerHeight - el.offsetHeight - 4))}px`;
  el.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
}
/** At this place of the window. */
export function openMenu(x: number, y: number, items: Items) { closeMenu(); put(root, items, x, y); }
/** At a button, below it or above, wherever there is room. The button again closes it. */
export function menuOf(button: HTMLElement, items: Items) {
  if (owner === button) return closeMenu();
  closeMenu();
  const r = button.getBoundingClientRect();
  put(root, items, r.left, r.bottom + 2);
  if (r.bottom + 2 + root.offsetHeight > innerHeight - 4) root.style.top = `${Math.max(4, r.top - root.offsetHeight - 2)}px`;
  owner = button;
  owner.classList.add('open');
  focusOn(root);
}
// ---- the menu bar: a click opens a menu, then pointing at another one, or the left and right arrows, opens that ----
let bar: { button: HTMLElement; items: () => Items }[] = [];
export function menuBar(el: HTMLElement, menus: [string, () => Items][]) {
  bar = menus.map(([name, items]) => {
    const button = document.createElement('button');
    button.textContent = name;
    button.setAttribute('role', 'menuitem');
    button.setAttribute('aria-haspopup', 'menu');
    button.onclick = () => menuOf(button, items());
    button.onpointerenter = (e) => { if (e.pointerType === 'mouse' && owner !== button && bar.some((b) => b.button === owner)) menuOf(button, items()); };
    return { button, items };
  });
  el.replaceChildren(...bar.map((b) => b.button));
}
function besides(by: 1 | -1) {
  const shown = bar.filter((b) => b.button.offsetWidth), i = shown.findIndex((b) => b.button === owner), next = i < 0 || shown.length < 2 ? undefined : shown[(i + by + shown.length) % shown.length];
  if (next) menuOf(next.button, next.items());
}
// before everything else that listens to keys
window.addEventListener('keydown', (e) => {
  if (!open.length) return;
  const at = document.activeElement as HTMLButtonElement, held = open.findIndex((el) => el.contains(at)), level = held < 0 ? open.length - 1 : held;
  const all = [...open[level]!.querySelectorAll<HTMLButtonElement>('button:enabled')], i = all.indexOf(at);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    closeFrom(level + 1);
    all[e.key === 'ArrowDown' ? (i + 1) % all.length : i <= 0 ? all.length - 1 : i - 1]?.focus();
  }
  else if (e.key === 'ArrowRight') { if (e.repeat) { /* held */ } else if (at.getAttribute('aria-haspopup')) at.click(); else besides(1); }
  else if (e.key === 'ArrowLeft' || (e.key === 'Escape' && level > 0)) {
    if (level > 0) { const from = open[level - 1]!.querySelector<HTMLElement>('[aria-expanded=true]'); closeFrom(level); from?.focus(); }
    else besides(-1);
  }
  else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) { if (!e.repeat) all[i]!.click(); }
  else if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  else closeMenu();
  if (e.key === 'Escape' || e.key.startsWith('Arrow') || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopImmediatePropagation(); }
}, { capture: true });
const inside = (e: Event) => e.target instanceof Node && open.some((el) => el.contains(e.target as Node));
document.addEventListener('pointerdown', (e) => { if (!inside(e) && !(e.target instanceof Node && owner?.contains(e.target))) closeMenu(); }, { capture: true });
// not `scroll`: the pages also move by themselves, when an edit of somebody else makes one longer
window.addEventListener('wheel', (e) => { if (!inside(e)) closeMenu(); });
for (const t of ['resize', 'blur']) window.addEventListener(t, closeMenu);

// People with accounts, for the tests: made as in the app, by the administrator's links.
interface Live { port: number; setup(name: string): Promise<string> }
export interface One { id: string; name: string; password: string; cookie: string }

export async function crowd(live: Live, admin = 'Boss') {
  const all = new Map<string, One>();
  const call = async (path: string, body?: object | null, cookie = '', headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${live.port}/api/${path}`, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { cookie, ...headers } });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, set: r.headers.getSetCookie(), cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  };
  const choose = async (name: string, token: string) => {
    const password = `${name} has a long password`, r = await call('password', { token, password });
    if (r.status !== 200) throw new Error(`${name}: ${r.text}`);
    const one = { id: r.json.id as string, name, password, cookie: r.cookie };
    all.set(name, one);
    return one;
  };
  const boss = await choose(admin, await live.setup(admin));
  const making = new Map<string, Promise<One>>();
  /** Somebody, with an account from now on. */
  const person = (name: string) => {
    let p = name === admin ? Promise.resolve(boss) : making.get(name);
    if (!p) making.set(name, p = call('people', { name }, boss.cookie).then((r) => { if (r.status !== 201) throw new Error(r.text); return choose(name, r.json.token); }));
    return p;
  };
  /** By whoever owns the score. */
  const share = async (score: string, name: string, role: 'edit' | 'view' | null = 'edit') => {
    const who = await person(name);
    for (const p of all.values()) {
      const r = await call(`scores/${score}/access`, null, p.cookie);
      if (r.json?.role !== 'owner') continue;
      if (p === who) return;
      const s = await call(`scores/${score}/access`, { person: who.id, role }, p.cookie);
      if (s.status !== 200) throw new Error(s.text);
      return;
    }
    throw new Error(`score ${score} is nobody's`);
  };
  /** Logs a browser (Playwright's context) in. */
  const enter = async (context: { addCookies(c: object[]): Promise<void> }, name: string, url: string) => {
    const { cookie } = await person(name);
    await context.addCookies(cookie.split('; ').map((c) => { const [n, value] = c.split('='); return { name: n!, value: value!, url: new URL('/api/', url).href, httpOnly: true, sameSite: 'Lax' }; }));
  };
  return { call, person, share, enter, boss };
}

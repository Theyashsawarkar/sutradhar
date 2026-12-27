// Tab ids are the daemon's own. Each browser numbers its tabs by itself, and
// anew each time it starts, so "tab 12" can be an agent's page in one browser
// and the user's mail in another, or in the same one after a restart. Agents
// only ever see ids from here: whole numbers never used twice, each tied to one
// run of one browser. They're turned into the browser's numbers, and back, at
// the one place where frames go to and come from a browser (daemon.ts).

/** Milliseconds since 2025: a later daemon starts above every id an earlier one gave out, however many tabs it listed. */
let next = Date.now() - 1_735_689_600_000;

interface Run { native: Map<number, number>; ours: Map<number, number> }
const runs = new Map<string, Run>();
const where = new Map<number, string>();

const runOf = (key: string) => { let r = runs.get(key); if (!r) runs.set(key, r = { native: new Map(), ours: new Map() }); return r; };

/** Our id for a browser's tab (a new one the first time it's seen). */
export function ourTab(run: string, native: number): number {
  const r = runOf(run);
  let id = r.ours.get(native);
  if (id === undefined) { id = ++next; r.ours.set(native, id); r.native.set(id, native); where.set(id, run); }
  return id;
}

/** The browser's number for one of our ids; an error when that tab isn't in this run of this browser. */
export function nativeTab(run: string, id: number): number {
  const n = runs.get(run)?.native.get(id);
  if (n === undefined) throw new Error(where.has(id) ? `tab ${id} is in another browser` : `tab ${id} is gone (closed, or its browser restarted); call tabs`);
  return n;
}

/** The browser run a tab is in, while it's known. */
export const runOfTab = (id: number) => where.get(id);

export function forgetTab(id: number) {
  const run = where.get(id); if (run === undefined) return;
  const r = runs.get(run)!;
  r.ours.delete(r.native.get(id)!); r.native.delete(id); where.delete(id);
}

/** That run of the browser is over: none of its ids means anything any more. Returns them. */
export function dropRun(run: string): number[] {
  const ids = [...(runs.get(run)?.native.keys() ?? [])];
  for (const id of ids) where.delete(id);
  runs.delete(run);
  return ids;
}

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);

/** For a call to a browser: our ids in its input become the browser's. */
export function toBrowser(run: string, input: unknown): unknown {
  if (!isObj(input)) return input;
  const out = { ...input };
  if (typeof out.tab === 'number') out.tab = nativeTab(run, out.tab);
  if (Array.isArray(out.tabs)) out.tabs = out.tabs.map((t: number) => nativeTab(run, t));
  return out;
}

/** The answers that carry tabs, by procedure. Everything else goes through as it is. */
const info = (run: string, t: any) => (isObj(t) && typeof t.id === 'number' ? { ...t, id: ourTab(run, t.id) } : t);
export function fromBrowser(run: string, path: string, data: unknown): unknown {
  switch (path) {
    case 'tabs.list': return Array.isArray(data) ? data.map((t) => info(run, t)) : data;
    case 'tabs.get': case 'tabs.open': case 'tabs.focus': case 'tabs.update': case 'tabs.duplicate': case 'tabs.navigate': return info(run, data);
    case 'windows.create': return isObj(data) && typeof data.tab === 'number' ? { ...data, tab: ourTab(run, data.tab) } : data;
  }
  return data;
}

/** For a call from a browser (events, gates, real input): its tab number becomes ours. */
export function inbound(run: string, input: unknown): unknown {
  return isObj(input) && typeof input.tab === 'number' ? { ...input, tab: ourTab(run, input.tab) } : input;
}

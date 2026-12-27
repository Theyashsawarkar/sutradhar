// Which browser is called what, kept across restarts of the daemon. "chrome" and "chrome-2" may be your work and your
// private accounts, so a name belongs to a profile, whichever connects first.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from './paths.ts';

interface Named { id: string; seen: number; /** Names of other profiles of its kind it was connected beside: surely not the same browser, reinstalled. */ beside: string[] }
const KEEP_MS = 30 * 86400_000;
const file = () => join(paths.state, 'browsers.json');
let known: Map<string, Named> | undefined;

function load() {
  if (!known) {
    known = new Map();
    try { for (const [p, n] of Object.entries(JSON.parse(readFileSync(file(), 'utf8')) as Record<string, Named>)) if (n?.id && Date.now() - n.seen < KEEP_MS) known.set(p, { ...n, beside: n.beside ?? [] }); } catch { /* none yet */ }
  }
  return known;
}

/** The name of this profile's browser: the one it had, else the first free one of its kind. `connected`: names in use now. */
export function nameFor(profile: string, kind: string, connected: string[]): string {
  const all = load();
  let me = all.get(profile);
  if (!me || !(me.id === kind || me.id.startsWith(`${kind}-`))) {
    const taken = new Set([...connected, ...[...all].filter(([p]) => p !== profile).map(([, n]) => n.id)]);
    let id = kind;
    for (let n = 2; taken.has(id); n++) id = `${kind}-${n}`;
    all.set(profile, me = { id, seen: 0, beside: [] });
  }
  me.seen = Date.now();
  for (const other of all.values()) {
    if (other === me || !connected.includes(other.id) || other.id.replace(/-\d+$/, '') !== kind) continue;
    if (!me.beside.includes(other.id)) me.beside.push(other.id);
    if (!other.beside.includes(me.id)) other.beside.push(me.id);
  }
  save();
  return me.id;
}

/** It just went away: the thirty days count from now. */
export function seenNow(profile: string) { const n = load().get(profile); if (n) { n.seen = Date.now(); save(); } }

function save() {
  try {
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    writeFileSync(file() + '.new', JSON.stringify(Object.fromEntries(load()), null, 1), { mode: 0o600 });
    renameSync(file() + '.new', file());
  } catch { /* remembered until this daemon ends */ }
}

/** Are these two known to be different profiles (they were connected at the same time)? */
export const surelyOther = (id: string, than: string) => [...load().values()].some((n) => n.id === than && n.beside.includes(id));

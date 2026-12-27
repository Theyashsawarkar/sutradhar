// Home: the user's own browser, the one with their logins. Everything that
// doesn't name a browser happens there. It's asked for by name, never "the one
// that connected last", which could be a browser with other accounts or none.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig } from './config.ts';
import { surelyOther } from './names.ts';
import { D, type BrowserConn } from './state.ts';

const run = promisify(execFile);

/** "zen.desktop" → "zen": the names browsers go by, here and in their processes. */
export function browserKind(desktop: string): string {
  return ['zen', 'librewolf', 'floorp', 'waterfox', 'firefox', 'brave', 'vivaldi', 'opera', 'chromium', 'chrome', 'edge'].find((k) => desktop.toLowerCase().includes(k)) ?? '';
}

let desk: { id: string; at: number } | undefined;
/** The system's default browser ("zen.desktop"), looked up at most once a minute. */
export async function defaultBrowser(): Promise<string> {
  if (desk && Date.now() - desk.at < 60000) return desk.id;
  let id = '';
  try { id = (await run('xdg-settings', ['get', 'default-web-browser'], { timeout: 10000 })).stdout.trim(); } catch { /* none, or no xdg-utils */ }
  desk = { id, at: Date.now() };
  return id;
}

/** What home is called: $SUTRADHAR_BROWSER, `[browsers] home`, else the default browser. "" when nothing says. */
export async function homeName(): Promise<string> {
  return process.env.SUTRADHAR_BROWSER || loadConfig().browsers.home || browserKind(await defaultBrowser());
}

/** Home, when it's connected. With no name to go by: the user's browser that has been connected longest. */
export async function homeBrowser(): Promise<BrowserConn | undefined> {
  const all = [...D.browsers.values()].sort((a, b) => a.connectedAt - b.connectedAt);
  const name = await homeName();
  if (!name) return all[0];
  // Browsers without a kind of their own say they're the one they're made from, or "other".
  const kinds = { librewolf: ['firefox', 'other'], floorp: ['firefox', 'other'], waterfox: ['firefox', 'other'], vivaldi: ['chrome', 'chromium', 'other'], opera: ['chrome', 'chromium', 'other'] }[name] ?? [name];
  const it = all.find((b) => b.id === name);
  // Another profile of the same browser has other accounts: not home. (One that never was open beside it may be home itself, its extension reinstalled.)
  return it ?? all.find((b) => kinds.includes(b.hello.kind) && !surelyOther(b.id, name));
}

export async function noHome(): Promise<string> {
  const name = await homeName(), others = [...D.browsers.keys()];
  if (!name) return 'No browser is connected. Open Chrome, Firefox or Zen with the sutradhar extension (see `sutradhar doctor`).';
  return `No browser is connected that is the user's own (${name}). Open it (\`sutradhar browser\` does)`
    + (others.length ? `, name another one with browsers use (connected: ${others.join(', ')}), or set \`home\` under [browsers] in config.toml.` : ', with the sutradhar extension on (see `sutradhar doctor`).');
}

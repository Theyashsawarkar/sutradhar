// Opening the user's browser when none is connected: once, whoever asks.
// Two Kīrti posts due at the same second used to open two (2026-12-26), and
// each browser died with the job that had started it, one of them in the
// middle of the other's Post click. So the daemon, the one process every agent
// shares, opens it, and in a systemd scope of its own, so nothing that ends
// takes it along.

import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { D, log } from './state.ts';

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitMs = () => Number(process.env.SUTRADHAR_BROWSER_WAIT_MS) || 90000;

/** "zen.desktop" → "zen": what the browser's processes are called. */
export function browserKind(desktop: string): string {
  return ['zen', 'librewolf', 'floorp', 'waterfox', 'firefox', 'brave', 'vivaldi', 'opera', 'chromium', 'chrome', 'edge'].find((k) => desktop.toLowerCase().includes(k)) ?? '';
}

/** Is this browser already running (a real window, not a headless one)? */
export function isRunning(kind: string, proc = '/proc'): boolean {
  if (process.env.SUTRADHAR_BROWSER_RUNNING) return process.env.SUTRADHAR_BROWSER_RUNNING === '1';
  if (!kind) return false;
  for (const pid of readdirSync(proc).filter((x) => /^\d+$/.test(x))) {
    try {
      if (statSync(`${proc}/${pid}`).uid !== process.getuid!()) continue;
      const argv = readFileSync(`${proc}/${pid}/cmdline`, 'utf8').split('\0');
      const exe = (argv[0] ?? '').split('/').at(-1)!.toLowerCase();
      if (exe.startsWith(kind) && !argv.some((a) => /^--?headless/.test(a))) return true;
    } catch { /* gone, or not ours */ }
  }
  return false;
}

async function defaultBrowser(): Promise<string> {
  try { return (await run('xdg-settings', ['get', 'default-web-browser'], { timeout: 10000 })).stdout.trim(); } catch { return ''; }
}

async function launch(desktop: string) {
  const own = process.env.SUTRADHAR_BROWSER_LAUNCH?.split(' ').filter(Boolean);
  const cmd = own ?? (desktop ? ['gtk-launch', desktop] : ['xdg-open', 'about:blank']);
  // Outside this daemon's cgroup: restarting sutradhar must not close the user's browser.
  const scoped = !own && await run('systemd-run', ['--version']).then(() => true, () => false);
  const args = scoped ? ['systemd-run', '--user', '--scope', '--collect', '--quiet', '--slice=app.slice', '--', ...cmd] : cmd;
  await new Promise<void>((ok, bad) => {
    const p = spawn(args[0], args.slice(1), { stdio: 'ignore', detached: true });
    p.on('error', bad);
    p.on('spawn', () => { p.unref(); ok(); });
  });
}

async function connected(ms: number) {
  const end = Date.now() + ms;
  while (!D.browsers.size && Date.now() < end) await sleep(100);
  return D.browsers.size > 0;
}

let opening: Promise<string> | undefined;

/** A connected browser's id; opens the default one when none is. Everyone who asks meanwhile gets the same one. */
export function ensureBrowser(): Promise<string> {
  const have = [...D.browsers.keys()][0];
  if (have) return Promise.resolve(have);
  opening ??= (async () => {
    const desktop = process.env.SUTRADHAR_BROWSER_LAUNCH ? '' : await defaultBrowser();
    if (isRunning(browserKind(desktop))) {
      // Open already: its extension is on its way (it reconnects within seconds). A second one would only be in the way.
      if (!await connected(Math.min(30000, waitMs()))) throw new Error('your browser is open, but its sutradhar extension isn\'t connected (is it on?)');
    } else {
      log({ event: 'browser-open', browser: desktop || 'default' });
      await launch(desktop);
      if (!await connected(waitMs())) throw new Error('opened the default browser, but it didn\'t connect (is its sutradhar extension on?)');
    }
    return [...D.browsers.keys()][0];
  })().finally(() => { opening = undefined; });
  return opening;
}

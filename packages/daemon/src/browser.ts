// Opening the user's browser when none is connected: once, whoever asks.
// Two Kīrti posts due at the same second used to open two (2026-12-26), and
// each browser died with the job that had started it, one of them in the
// middle of the other's Post click. So the daemon, the one process every agent
// shares, opens it, and in a systemd scope of its own, so nothing that ends
// takes it along.

import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { browserKind, defaultBrowser, homeBrowser, homeName } from './home.ts';
import { log } from './state.ts';

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitMs = () => Number(process.env.SUTRADHAR_BROWSER_WAIT_MS) || 90000;

/** What each browser's main program is called. (A prefix would take chrome_crashpad_handler, which Electron apps run too, or zenity.) */
const EXE: Record<string, RegExp> = {
  zen: /^zen(-bin|-browser|-twilight)?$/, firefox: /^firefox(-bin|-esr|-developer-edition|-nightly)?$/, chrome: /^(google-)?chrome(-stable|-beta|-unstable)?$/,
  chromium: /^chromium(-browser)?$/, brave: /^brave(-browser)?(-stable|-beta|-nightly)?$/, edge: /^(msedge|microsoft-edge)(-stable|-beta|-dev)?$/, vivaldi: /^vivaldi(-bin|-stable)?$/,
};

/** Is this browser already running (a real window: not a headless one, nor a helper process, which doesn't say which it belongs to)? */
export function isRunning(kind: string, proc = '/proc'): boolean {
  if (process.env.SUTRADHAR_BROWSER_RUNNING) return process.env.SUTRADHAR_BROWSER_RUNNING === '1';
  if (!kind) return false;
  for (const pid of readdirSync(proc).filter((x) => /^\d+$/.test(x))) {
    try {
      if (statSync(`${proc}/${pid}`).uid !== process.getuid!()) continue;
      const argv = readFileSync(`${proc}/${pid}/cmdline`, 'utf8').split('\0');
      // Chromium rewrites its arguments into one string with spaces.
      const line = argv.join(' '), exe = (argv[0] ?? '').split(' ')[0].split('/').at(-1)!.toLowerCase();
      if ((EXE[kind] ?? new RegExp(`^${kind}(-bin)?$`)).test(exe) && !/ (--?headless|--type=|-contentproc)/.test(line)) return true;
    } catch { /* gone, or not ours */ }
  }
  return false;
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
  for (;;) { const b = await homeBrowser(); if (b || Date.now() > end) return b?.id; await sleep(100); }
}

let opening: Promise<string> | undefined;

/** Home's id (the user's own browser), opened when it isn't connected. Everyone who asks meanwhile gets the same one. */
export async function ensureBrowser(): Promise<string> {
  const have = await homeBrowser();
  if (have) return have.id;
  opening ??= (async () => {
    const home = await homeName(), desktop = process.env.SUTRADHAR_BROWSER_LAUNCH ? '' : await defaultBrowser();
    if (home && desktop && browserKind(desktop) !== home) throw new Error(`home is ${home}, which isn't the system's default browser: open it yourself`);
    if (isRunning(home)) {
      // Open already: its extension is on its way (it reconnects within seconds). A second one would only be in the way.
      const id = await connected(Math.min(30000, waitMs()));
      if (!id) throw new Error(`your browser (${home}) is open, but its sutradhar extension isn't connected (is it on?)`);
      return id;
    }
    log({ event: 'browser-open', browser: desktop || 'default' });
    await launch(desktop);
    const id = await connected(waitMs());
    if (!id) throw new Error('opened the default browser, but it didn\'t connect (is its sutradhar extension on?)');
    return id;
  })().finally(() => { opening = undefined; });
  return opening;
}

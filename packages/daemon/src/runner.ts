// The queue's real world: systemd runs the jobs, the user's own browser is the one they work in.

import { execFile } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { barChanged } from './bar.ts';
import { ensureBrowser } from './browser.ts';
import { handback, resume, takeover } from './control.ts';
import { homeBrowser } from './home.ts';
import { root } from './install.ts';
import { jobsDir, Queue, type Job } from './jobs.ts';
import { notify } from './notify.ts';
import { paths } from './paths.ts';
import { D, log } from './state.ts';

const run = promisify(execFile);
const systemctl = (...a: string[]) => run('systemctl', ['--user', ...a], { timeout: 120_000 }).then((r) => r.stdout.trim());
export const unitOf = (j: Pick<Job, 'id' | 'run'>) => `sutradhar-job-${j.id}-${j.run}.service`;

/** Quoted for one word of a unit's command: systemd's own escapes, and a $ that is the shell's to read. (% stays: a unit made by systemd-run knows no specifiers.) */
const word = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$')}"`;

/** The systemd-run arguments of a job's run. Its result is written by systemd's own last step: after a kill or its time limit, too. */
export function unitArgs(j: Job, bin = join(root(), 'bin', 'sutradhar')): string[] {
  const result = join(jobsDir(), `${j.id}.${j.run}.result`);
  const last = `echo "$SERVICE_RESULT $EXIT_STATUS" > "$1.tmp" && mv "$1.tmp" "$1"; exec "$2" job poke`;
  return ['--user', '--collect', '--quiet', `--unit=${unitOf(j)}`, `--description=sutradhar job: ${j.title}`, '--service-type=exec', '--slice=background.slice', '--expand-environment=no',
    // Which daemon and folders it belongs to (a test's, or the user's).
    ...Object.entries(process.env).filter(([k, v]) => v && (/^SUTRADHAR_/.test(k) || k === 'XDG_STATE_HOME' || k === 'XDG_CONFIG_HOME')).map(([k, v]) => `--setenv=${k}=${v}`),
    '-p', `RuntimeMaxSec=${j.limit_min * 60}`, '-p', 'TimeoutStopSec=30', '-p', 'After=sutradhar.service', '-p', 'PartOf=graphical-session.target',
    '-p', `ExecStopPost=/bin/sh -c ${word(last)} sh ${word(result)} ${word(bin)}`, '--', ...j.cmd];
}

// Stop and Take over hold the queue until the user carries on; written down, so a restart doesn't let go of it.
const holdFile = () => join(paths.state, 'jobs-held');
const HELD = { stop: 'you pressed Stop, and it still holds', pause: 'you have control of the browser' } as const;
export function hold(why: keyof typeof HELD | undefined) {
  try { if (why) writeFileSync(holdFile(), why, { mode: 0o600 }); else rmSync(holdFile(), { force: true }); } catch (e) { log({ event: 'queue-error', error: (e as Error).message }); }
  if (!why) void queue?.poke();
}
function held(): string | undefined {
  if (takeover.paused) return HELD.pause;
  try { return HELD[readFileSync(holdFile(), 'utf8').trim() as keyof typeof HELD]; } catch { return undefined; }
}

let isReady = false;
const readyUnit = () => process.env.SUTRADHAR_READY_UNIT || 'desktop-ready.service';

export let queue: Queue | undefined;
export function startQueue() {
  D.onHold = hold;
  queue = new Queue({
    now: Date.now,
    // At login the daemon is restarted once: nothing starts before that is over. (A desktop without this unit is ready.)
    ready: async () => {
      if (isReady) return true;
      try { if ((await systemctl('show', '-p', 'LoadState', '--value', readyUnit())) === 'loaded') await systemctl('start', readyUnit()); return (isReady = true); } catch { return false; }
    },
    browser: async (open) => !!(open ? await ensureBrowser() : (await homeBrowser())?.id),
    start: async (j) => { await run('systemd-run', unitArgs(j), { timeout: 60_000 }); },
    over: async (j) => { try { return ['inactive', 'failed', ''].includes(await systemctl('show', '-p', 'ActiveState', '--value', unitOf(j))); } catch { return false; } },   // systemd doesn't answer: not known, so not over
    notify: (n) => { notify({ urgency: 'critical', ...n }); },
    held, release: () => { resume(); void handback('a notification'); },
    changed: barChanged, log,
  });
  D.jobs = () => {
    const all = queue!.all();
    return { running: all.find((j) => j.state === 'running'), failed: all.filter((j) => j.state === 'failed' && !j.seen), next: all.filter((j) => j.state === 'waiting').sort((a, b) => a.next_at - b.next_at)[0] };
  };
  queue.tellAgain();
  void queue.poke();
  return queue;
}

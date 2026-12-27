// The queue: work that runs with nobody watching (Kīrti's posts, its daily run, outreach), one job after another in the
// user's browser. A job that was accepted ends done, or the user is told; whatever crashes. One file per job, changed whole.
// The plan, with every reason: docs/adr/0005-a-queue-for-jobs.md.

import { accessSync, closeSync, constants, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { paths } from './paths.ts';

export type JobState = 'waiting' | 'running' | 'done' | 'failed' | 'dropped';

export interface JobSpec {
  id: string; title: string; cmd: string[]; owner?: string; sites?: string[];
  /** Recurring jobs of one kind: a newer one replaces an older one that still waits. */
  kind?: string;
  /** timed: a post with its hour, before all background work. */
  class?: 'timed' | 'background';
  /** Not before this moment (ms). */
  not_before?: number;
  limit_min?: number; max_tries?: number;
}
export interface Job extends JobSpec {
  class: 'timed' | 'background'; limit_min: number; max_tries: number;
  state: JobState; created: number;
  /** Every start, only up: a result names the run it's for. */
  run: number;
  /** Those that count against max_tries. */
  tries: number;
  next_at: number; last_error?: string; ended?: number;
  /** The user was told that it is late, or looked at its failure. */
  told?: boolean; seen?: boolean;
}

export const jobsDir = () => join(paths.state, 'jobs');
const ID = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const MIN = 60_000, KEEP = 14 * 24 * 60 * MIN;
const AGAIN = [1, 5, 15, 30];   // minutes

function put(file: string, text: string, fresh = false) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`, dir = jobsDir();
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    if (fresh) linkSync(tmp, file); else renameSync(tmp, file);   // link: fails when the name exists, in one step
    const d = openSync(dir, 'r');
    try { fsyncSync(d); } finally { closeSync(d); }
  } finally { rmSync(tmp, { force: true }); }
}

export function readJob(id: string): Job | undefined {
  if (!ID.test(id)) return undefined;
  try { const j = JSON.parse(readFileSync(join(jobsDir(), `${id}.json`), 'utf8')); return j.id === id && Array.isArray(j.cmd) ? j : undefined; } catch { return undefined; }
}

/** Adds a job; needs no daemon. An id that exists, in whatever state, is left as it is. */
export function addJob(s: JobSpec, now = Date.now()): { added: boolean; state: JobState } {
  if (!ID.test(s.id)) throw new Error(`a job's id is a-z, 0-9 and -, not ${JSON.stringify(s.id)}`);
  if (!s.cmd?.length || !s.cmd[0]) throw new Error('a job needs a command');
  for (const [k, v, most] of [['limit_min', s.limit_min, 24 * 60], ['max_tries', s.max_tries, 100]] as const) if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= most)) throw new Error(`${k} is a whole number from 1 to ${most}`);
  if (s.not_before !== undefined && !Number.isFinite(s.not_before)) throw new Error('not_before is not a time');
  const job: Job = { ...s, cmd: [program(s.cmd[0]), ...s.cmd.slice(1)], class: s.class ?? 'background', limit_min: s.limit_min ?? 30, max_tries: s.max_tries ?? 5, state: 'waiting', run: 0, tries: 0, next_at: s.not_before ?? now, created: now };
  mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  try { put(join(jobsDir(), `${s.id}.json`), JSON.stringify(job, null, 1), true); return { added: true, state: 'waiting' }; } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return { added: false, state: readJob(s.id)?.state ?? 'waiting' };
  }
}

/** The whole path of a command: systemd's PATH isn't the terminal's. */
function program(name: string) {
  for (const p of name.includes('/') ? [resolve(name)] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((d) => join(d, name))) {
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return p; } catch { /* the next */ }
  }
  throw new Error(`no program ${name}`);
}

/** Everything outside the queue, so a test can be all of it. */
export interface World {
  now(): number;
  /** Is the desktop up (at login the daemon itself is restarted once)? */
  ready(): Promise<boolean>;
  /** Is the user's browser connected? With `open`, it's opened when it isn't running. */
  browser(open: boolean): Promise<boolean>;
  start(job: Job): Promise<void>;
  /** Is the unit of this run over: inactive, failed or unknown (not: still stopping)? */
  over(job: Job): Promise<boolean>;
  notify(n: { title: string; body: string; actions?: Record<string, string>; onAction?: (a: string) => void }): void;
  /** Why nothing may start now: Stop or Take over. */
  held(): string | undefined;
  release(): void;
  changed(): void;
  log(e: Record<string, unknown>): void;
}

const when = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export class Queue {
  private w: World;
  /** What the disk had no room for: the truth until it does. */
  private unsaved = new Map<string, Job>();
  private full = false;
  private quietUntil = 0;
  private opened = -Infinity;
  private why = '';
  private turn: Promise<void> | undefined;
  private again = false;
  private ending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(w: World) { this.w = w; }

  all(): Job[] {
    let names: string[] = [];
    try { names = readdirSync(jobsDir()); } catch { /* none yet */ }
    return names.filter((n) => n.endsWith('.json')).flatMap((n) => { const id = n.slice(0, -5), j = this.unsaved.get(id) ?? readJob(id); return j ? [j] : []; });
  }
  private get(id: string) { const j = this.unsaved.get(id) ?? readJob(id); if (!j) throw new Error(`no job ${id}`); return j; }

  /** Saves a job whole. False when the disk had no room: it's kept in memory and tried again. */
  private save(j: Job): boolean {
    try { put(join(jobsDir(), `${j.id}.json`), JSON.stringify(j, null, 1)); this.unsaved.delete(j.id); if (!this.unsaved.size) this.full = false; return true; } catch (e) {
      this.unsaved.set(j.id, j);
      if (!this.full) { this.full = true; this.w.notify({ title: 'Jobs can’t be saved', body: `${(e as Error).message}. sutradhar keeps trying; don’t restart until there is room.` }); }
      return false;
    }
  }

  /** Something changed (a job added, a run ended, the user resumed), or a minute went by. Turns never overlap. */
  poke(): Promise<void> {
    if (this.turn) { this.again = true; return this.turn; }
    this.turn = (async () => { do { this.again = false; try { await this.look(); } catch (e) { this.w.log({ event: 'queue-error', error: (e as Error).message }); } } while (this.again); })()
      .finally(() => { this.turn = undefined; this.sleep(); this.w.changed(); });
    return this.turn;
  }

  /** While a job waits or runs, a look at the clock each minute (suspend, a clock that jumps and a lost poke are harmless); else no timer. */
  private sleep() {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.ending) return;
    const live = this.all().filter((j) => j.state === 'waiting' || j.state === 'running');
    if (!this.unsaved.size && !live.length) return;
    // A run that has left its result is over in a moment: its very last step is what told us, so its unit was still stopping.
    const ends = live.some((j) => j.state === 'running' && existsSync(this.resultOf(j)));
    this.timer = setTimeout(() => void this.poke(), ends ? 300 : MIN); this.timer.unref?.();
  }
  /** No new job from here on (the daemon goes; what runs is systemd's and runs on). */
  stop() { this.ending = true; clearTimeout(this.timer); }

  private async look() {
    for (const j of [...this.unsaved.values()]) this.save(j);
    for (const j of this.all()) if (j.state === 'running') await this.settle(j);
    this.tidy();
    const now = this.w.now(), jobs = this.all();
    if (jobs.some((j) => j.state === 'running')) return;
    const due = jobs.filter((j) => j.state === 'waiting' && j.next_at <= now)
      .sort((a, b) => Number(b.class === 'timed') - Number(a.class === 'timed') || (a.not_before ?? a.created) - (b.not_before ?? b.created) || (a.id < b.id ? -1 : 1));
    if (!due[0]) return;
    if (await this.begin(due[0])) return;
    // It is due and can't start: after ten minutes the user hears why, once.
    for (const j of due) if (!j.told && now - Math.max(j.next_at, j.not_before ?? 0) >= 10 * MIN) {
      this.save({ ...j, told: true });
      const held = this.w.held();
      this.w.notify({ title: `Still waiting: ${j.title}`, body: this.why, ...(held ? { actions: { go: 'Carry On' }, onAction: (a) => { if (a === 'go') { this.w.release(); void this.poke(); } } } : {}) });
    }
  }

  private async begin(j: Job): Promise<boolean> {
    const held = this.w.held(), now = this.w.now();
    if (held) { this.why = held; return false; }
    if (now < this.quietUntil) { this.why = 'the session may be ending'; return false; }
    if (this.unsaved.size) { this.why = 'the disk is full'; return false; }
    if (!(await this.w.ready())) { this.why = 'the desktop isn’t ready yet'; return false; }
    // Opened once, then only watched for; again after half an hour at the earliest: the user may have closed it.
    if (!(await this.w.browser(false))) {
      const open = now - this.opened >= 30 * MIN;
      if (open) this.opened = now;
      if (!open || !(await this.w.browser(true).catch((e) => { this.why = (e as Error).message; return false; }))) { this.why ||= 'your browser isn’t connected'; return false; }
    }
    if (this.ending) return false;
    if (this.w.held()) { this.why = this.w.held()!; return false; }   // pressed while the browser opened
    const run: Job = { ...j, state: 'running', run: j.run + 1, told: false };
    if (!this.save(run)) { this.unsaved.set(j.id, j); this.why = 'the disk is full'; return false; }   // not started: nothing may run that isn't written down
    this.why = '';
    try { await this.w.start(run); } catch (e) {
      // It never ran: no try is used.
      this.save({ ...run, state: 'waiting', next_at: now + MIN, last_error: `could not start: ${(e as Error).message}` });
      this.why = (e as Error).message; return false;
    }
    this.w.log({ event: 'job-start', job: j.id, run: run.run });
    return true;
  }

  private resultOf(j: Job) { return join(jobsDir(), `${j.id}.${j.run}.result`); }

  private async settle(j: Job) {
    if (!(await this.w.over(j))) return;
    const file = this.resultOf(j);
    let how = '', code = '';
    try { [how = '', code = ''] = readFileSync(file, 'utf8').trim().split(/\s+/); } catch { /* it died without a word */ }
    const now = this.w.now(), secs = { how: how || 'none', code };
    this.w.log({ event: 'job-end', job: j.id, run: j.run, ...secs });
    // At a SIGTERM the session may be ending: nothing new for two minutes.
    if (code === '143' || code === 'TERM') this.quietUntil = now + 2 * MIN;
    let next: Job;
    if (code === '0' && how === 'success') next = { ...j, state: 'done', ended: now, last_error: undefined };
    else {
      const error = how === 'timeout' ? `stopped at its limit of ${j.limit_min} min` : code === '75' ? 'not now (it asked to be tried again)' : how ? `ended with ${code || how}` : 'it was cut off';
      const tries = j.tries + 1;
      next = tries >= j.max_tries ? { ...j, tries, state: 'failed', ended: now, seen: false, last_error: error }
        : { ...j, tries, state: 'waiting', next_at: now + AGAIN[Math.min(tries, AGAIN.length) - 1]! * MIN, last_error: error };
    }
    if (this.save(next)) rmSync(file, { force: true });
    if (next.state === 'failed') this.tell(next);
  }

  private tell(j: Job) {
    this.w.notify({ title: `Didn’t work: ${j.title}`, body: `${j.last_error}${j.max_tries > 1 ? `, after ${j.tries} tries` : ''}.`, actions: { retry: 'Retry', ok: 'All Right' },
      onAction: (a) => { try { if (a === 'retry') this.retry(j.id); else this.save({ ...this.get(j.id), seen: true }); } catch { /* gone meanwhile */ } this.w.changed(); } });
  }
  /** At login: failures nobody looked at are told again. */
  tellAgain() { for (const j of this.all()) if (j.state === 'failed' && !j.seen) this.tell(j); }

  private tidy() {
    const now = this.w.now(), jobs = this.all();
    for (const j of jobs) {
      if (j.state !== 'waiting' && j.state !== 'running' && now - (j.ended ?? j.created) > KEEP) rmSync(join(jobsDir(), `${j.id}.json`), { force: true });
      // A day that was held doesn't pile up: the newer one of a kind takes its place.
      const newer = j.state === 'waiting' && j.kind ? jobs.filter((x) => x.kind === j.kind && x.created > j.created).sort((a, b) => b.created - a.created)[0] : undefined;
      if (newer) this.save({ ...j, state: 'done', ended: now, last_error: `replaced by ${newer.id}` });
    }
    // Half-written files and results of runs that are over.
    const live = new Set(jobs.filter((j) => j.state === 'running').map((j) => `${j.id}.${j.run}.result`));
    for (const n of (() => { try { return readdirSync(jobsDir()); } catch { return []; } })()) {
      if (!/\.(tmp|result)$/.test(n) || live.has(n)) continue;
      const f = join(jobsDir(), n);
      try { if (now - statSync(f).mtimeMs > 24 * 60 * MIN) rmSync(f, { force: true }); } catch { /* gone */ }
    }
  }

  private change(id: string, from: JobState[], to: (j: Job) => Partial<Job>) {
    const j = this.get(id);
    if (!from.includes(j.state)) return j.state;
    const next = { ...j, ...to(j) };
    if (!this.save(next)) throw new Error('the disk is full: not saved yet');
    void this.poke();
    return next.state;
  }
  /** A done job is due again (its owner says the work isn't done); one that waits or runs is left alone. */
  reopen(id: string) { return this.change(id, ['done'], () => ({ state: 'waiting', tries: 0, next_at: this.w.now(), ended: undefined, told: false })); }
  close(id: string) { return this.change(id, ['failed'], () => ({ state: 'done', seen: true })); }
  retry(id: string) { return this.change(id, ['failed', 'waiting', 'dropped'], () => ({ state: 'waiting', tries: 0, next_at: this.w.now(), ended: undefined, told: false })); }
  drop(id: string) { return this.change(id, ['waiting', 'failed'], () => ({ state: 'dropped', ended: this.w.now(), seen: true })); }
  /** The user looked at the list: failures in it aren't news any more. */
  look_at() { for (const j of this.all()) if (j.state === 'failed' && !j.seen) this.save({ ...j, seen: true }); this.w.changed(); }

  /** For programs (`sutradhar job show`): reading isn't the user looking, so failures stay news. */
  show(id: string) {
    const j = this.get(id), running = this.all().find((x) => x.state === 'running' && x.id !== id);
    return { id: j.id, title: j.title, state: j.state, tries: j.tries, max_tries: j.max_tries, next_at: j.next_at, last_error: j.last_error ?? '', held: this.w.held() || '', ahead: j.state === 'waiting' && running ? running.title : '' };
  }

  /** For people: what runs, what waits and until when, what went wrong. */
  list(): string {
    const order: JobState[] = ['running', 'waiting', 'failed', 'done', 'dropped'], now = this.w.now();
    const lines = this.all().sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || (a.state === 'waiting' ? a.next_at - b.next_at : (b.ended ?? b.created) - (a.ended ?? a.created)))
      .map((j) => `${j.state.padEnd(8)} ${j.id}  ${j.title}${j.state === 'waiting' ? (j.next_at > now ? `  · at ${when(j.next_at)}` : '  · due') : ''}${j.tries ? `  · ${j.tries} of ${j.max_tries} tries` : ''}${j.last_error ? `  · ${j.last_error}` : ''}`);
    const held = this.w.held();
    return [...(held ? [`held: ${held}`] : []), ...(lines.length ? lines : ['no jobs'])].join('\n');
  }
}

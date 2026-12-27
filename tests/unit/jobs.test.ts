import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sutradhar-jobs-'));
process.env.XDG_STATE_HOME = dir; process.env.XDG_CONFIG_HOME = dir; process.env.XDG_RUNTIME_DIR = dir;
const { addJob, jobsDir, Queue, readJob } = await import('../../packages/daemon/src/jobs.ts');
type J = NonNullable<ReturnType<typeof readJob>>;
const MIN = 60_000, T0 = Date.parse('2027-01-10T10:00:00Z');

/** A world of our own: units that run until told, a browser, a clock. */
function world() {
  const w = {
    t: T0, up: true, browserUp: true, opens: 0, canOpen: true, hold: undefined as string | undefined, startFails: '',
    units: new Map<string, 'running' | 'stopping' | 'over'>(), started: [] as string[], notes: [] as { title: string; body: string; actions?: Record<string, string>; onAction?: (a: string) => void }[], events: [] as any[],
    now: () => w.t, ready: async () => w.up,
    browser: async (open: boolean) => { if (open && !w.browserUp) { w.opens++; w.browserUp = w.canOpen; } return w.browserUp; },
    start: async (j: J) => {
      if (w.startFails) throw new Error(w.startFails);
      if ([...w.units.values()].some((s) => s !== 'over')) throw new Error('TWO AT ONCE');
      expect(readJob(j.id)).toMatchObject({ state: 'running', run: j.run });   // written down before it starts
      w.started.push(`${j.id}.${j.run}`); w.units.set(`${j.id}.${j.run}`, 'running');
    },
    over: async (j: J) => (w.units.get(`${j.id}.${j.run}`) ?? 'over') === 'over',
    notify: (n: any) => { w.notes.push(n); }, held: () => w.hold, release: () => { w.hold = undefined; }, changed: () => {}, log: (e: any) => { w.events.push(e); },
  };
  return w;
}
let w: ReturnType<typeof world>, q: InstanceType<typeof Queue>;
const add = (id: string, more: object = {}) => addJob({ id, title: id, cmd: ['/bin/true'], ...more }, w.t);
const end = async (id: string, how: string | null, code: string | number = '') => {
  const run = readJob(id)!.run; if (how !== null) writeFileSync(join(jobsDir(), `${id}.${run}.result`), `${how} ${code}\n`);
  w.units.set(`${id}.${run}`, 'over'); await q.poke();
};
const later = async (min: number) => { w.t += min * MIN; await q.poke(); };
beforeEach(() => { rmSync(jobsDir(), { recursive: true, force: true }); w = world(); q?.stop(); q = new Queue(w as never); });
afterAll(() => { q.stop(); rmSync(dir, { recursive: true, force: true }); });

describe('adding', () => {
  it('takes an id once, whatever its state, and says which', () => {
    expect(add('a')).toEqual({ added: true, state: 'waiting' }); expect(add('a', { title: 'other' })).toEqual({ added: false, state: 'waiting' });
    expect(readJob('a')!.title).toBe('a'); expect(readdirSync(jobsDir())).toEqual(['a.json']);
  });
  it('refuses what could not run', () => {
    for (const id of ['', '../x', 'A', 'a.b', '-a', 'a-', 'x'.repeat(81)]) expect(() => add(id)).toThrow(/id/);
    expect(() => addJob({ id: 'a', title: 'a', cmd: [] })).toThrow(/command/); expect(() => add('a', { cmd: ['no-such-program-here'] })).toThrow(/no program/);
    expect(() => add('a', { limit_min: 0 })).toThrow(/limit_min/); expect(() => add('a', { max_tries: 1.5 })).toThrow(/max_tries/); expect(() => add('a', { not_before: NaN })).toThrow(/time/);
    expect(existsSync(join(jobsDir(), 'a.json'))).toBe(false);
  });
  it('keeps the whole path of its program', () => { add('a', { cmd: ['true', 'x'] }); expect(readJob('a')!.cmd).toEqual([expect.stringMatching(/^\/.*\/true$/), 'x']); });
});

describe('which runs next', () => {
  it('one at a time: posts with their hour first, then the oldest', async () => {
    add('back1'); w.t++; add('back2'); w.t++; add('post', { class: 'timed' }); await q.poke(); expect(w.started).toEqual(['post.1']);
    await q.poke(); expect(w.started).toHaveLength(1);
    await end('post', 'success', 0); expect(w.started.at(-1)).toBe('back1.1'); await end('back1', 'success', 0); expect(w.started.at(-1)).toBe('back2.1');
  });
  it('not before its time, and one that waits for its next try lets others by', async () => {
    add('later', { not_before: T0 + 30 * MIN, class: 'timed' }); add('now'); await q.poke(); expect(w.started).toEqual(['now.1']);
    await end('now', 'exit-code', 75); expect(readJob('now')).toMatchObject({ state: 'waiting', tries: 1 }); await later(30); expect(w.started.at(-1)).toBe('later.1');
  });
  it('never starts the next while the last is still stopping', async () => {
    add('a'); w.t++; add('b'); await q.poke(); writeFileSync(join(jobsDir(), 'a.1.result'), 'success 0\n'); w.units.set('a.1', 'stopping');
    await q.poke(); expect(w.started).toEqual(['a.1']); w.units.set('a.1', 'over');
    await vi.waitFor(() => expect(w.started).toHaveLength(2), 5000); expect(w.started).toEqual(['a.1', 'b.1']);   // it looks again by itself, soon
  });
  it('a newer one of a kind replaces an older that waits, never one that runs', async () => {
    w.hold = 'Stop is on'; add('day-1', { kind: 'day' }); w.t += MIN; add('day-2', { kind: 'day' }); await q.poke();
    expect(readJob('day-1')).toMatchObject({ state: 'done', last_error: 'replaced by day-2' }); w.hold = undefined; await q.poke(); expect(w.started).toEqual(['day-2.1']);
    w.t += MIN; add('day-3', { kind: 'day' }); await q.poke(); expect(readJob('day-2')!.state).toBe('running');
  });
});

describe('how a run ends', () => {
  const rows: [string, string | null, string | number, Partial<J>][] = [
    ['done', 'success', 0, { state: 'done' }], ['not now', 'exit-code', 75, { state: 'waiting', tries: 1, next_at: T0 + MIN }],
    ['its time limit, whatever the code', 'timeout', 0, { state: 'waiting', tries: 1, last_error: 'stopped at its limit of 30 min' }],
    ['a crash', 'signal', 'SEGV', { state: 'waiting', tries: 1 }], ['any other code', 'exit-code', 1, { state: 'waiting', tries: 1, last_error: 'ended with 1' }],
    ['no word at all (power cut)', null, '', { state: 'waiting', tries: 1, last_error: 'it was cut off' }],
  ];
  for (const [name, how, code, then] of rows) it(name, async () => {
    add('a'); await q.poke(); await end('a', how, code); expect(readJob('a')).toMatchObject(then); expect(readdirSync(jobsDir())).toEqual(['a.json']);
  });
  it('tries again after 1, 5, 15, then every 30 minutes, and then tells the user, once', async () => {
    add('a', { max_tries: 6 }); await q.poke();
    for (const m of [1, 5, 15, 30, 30]) { await end('a', 'exit-code', 75); expect(readJob('a')!.next_at).toBe(w.t + m * MIN); await later(m - 0.5); expect(readJob('a')!.state).toBe('waiting'); await later(0.5); expect(readJob('a')!.state).toBe('running'); }
    expect(w.notes).toHaveLength(0); await end('a', 'exit-code', 75); expect(readJob('a')).toMatchObject({ state: 'failed', tries: 6, run: 6 }); expect(w.notes).toHaveLength(1); expect(w.notes[0]!.title).toBe('Didn’t work: a');
    await later(60); expect(w.notes).toHaveLength(1);
    w.notes[0]!.onAction!('retry'); await q.poke(); expect(readJob('a')).toMatchObject({ state: 'running', tries: 0, run: 7 });
  });
  it('a result of an earlier run counts for nothing', async () => {
    add('a'); await q.poke(); await end('a', 'exit-code', 75); await later(1); writeFileSync(join(jobsDir(), 'a.1.result'), 'success 0\n'); await end('a', null); expect(readJob('a')).toMatchObject({ state: 'waiting', tries: 2 });
  });
  it('after a SIGTERM nothing starts for two minutes: the session may be ending', async () => {
    add('a'); w.t++; add('b'); await q.poke(); await end('a', 'exit-code', 143); expect(w.started).toEqual(['a.1']); await later(1.9); expect(w.started).toHaveLength(1); await later(0.2); expect(w.started).toHaveLength(2);
  });
});

describe('what keeps a job from starting', () => {
  it('uses no try, and after ten minutes says why, once', async () => {
    w.browserUp = false; w.canOpen = false; add('a'); await q.poke(); expect(w.opens).toBe(1);
    for (let i = 0; i < 29; i++) await later(1);
    expect(w.opens).toBe(1); expect(w.notes).toHaveLength(1); expect(w.notes[0]).toMatchObject({ title: 'Still waiting: a', body: 'your browser isn’t connected' });
    await later(1); expect(w.opens).toBe(2); expect(readJob('a')).toMatchObject({ state: 'waiting', tries: 0, run: 0 });
    w.browserUp = true; await later(1); expect(w.started).toEqual(['a.1']);
  });
  it('Stop holds it until the user carries on, also from the notice', async () => {
    w.hold = 'you pressed Stop'; add('a'); await q.poke(); await later(11); expect(w.started).toEqual([]); expect(w.notes[0]).toMatchObject({ body: 'you pressed Stop', actions: { go: 'Carry On' } });
    w.notes[0]!.onAction!('go'); await q.poke(); expect(w.started).toEqual(['a.1']);
  });
  it('a desktop that is not up yet, a unit that does not start', async () => {
    w.up = false; add('a'); await q.poke(); expect(w.started).toEqual([]); w.up = true; w.startFails = 'systemd is away'; await q.poke();
    expect(readJob('a')).toMatchObject({ state: 'waiting', tries: 0, last_error: 'could not start: systemd is away' }); w.startFails = ''; await later(1); expect(w.started).toEqual(['a.2']);
  });
  it('Stop does not even open the browser', async () => { w.hold = 'x'; w.browserUp = false; add('a'); await q.poke(); expect(w.opens).toBe(0); });
  it('a disk that fills up at that very moment: it does not start', async () => {
    const { chmodSync } = await import('node:fs'); add('a'); const up = w.browser; w.browser = async (o) => { chmodSync(jobsDir(), 0o500); return up(o); };
    try { await q.poke(); expect(w.started).toEqual([]); } finally { chmodSync(jobsDir(), 0o700); } w.browser = up; await later(1); expect(w.started).toEqual(['a.1']);
  });
  it('a running job is no reason to complain', async () => { add('a'); w.t++; add('b'); await q.poke(); await later(60); expect(w.notes).toEqual([]); });
});

describe('the user, and the owner', () => {
  it('retry, drop, close and reopen do what fits the state, and nothing else', async () => {
    add('a', { max_tries: 1 }); await q.poke(); expect(q.drop('a')).toBe('running'); await end('a', 'exit-code', 1); expect(readJob('a')!.state).toBe('failed');
    expect(q.reopen('a')).toBe('failed'); expect(q.close('a')).toBe('done'); expect(q.close('a')).toBe('done'); w.hold = 'x'; expect(q.reopen('a')).toBe('waiting'); expect(q.reopen('a')).toBe('waiting');
    expect(q.drop('a')).toBe('dropped'); expect(add('a')).toEqual({ added: false, state: 'dropped' }); expect(q.retry('a')).toBe('waiting'); expect(() => q.retry('nope')).toThrow(/no job/);
  });
  it('failures nobody looked at are told again at login', async () => {
    add('a', { max_tries: 1 }); await q.poke(); await end('a', 'exit-code', 1); const q2 = new Queue(w as never); q2.tellAgain(); expect(w.notes).toHaveLength(2); q2.look_at(); q2.tellAgain(); expect(w.notes).toHaveLength(2);
  });
  it('old ones go after 14 days, waiting ones never', async () => {
    add('a'); await q.poke(); await end('a', 'success', 0); w.hold = 'x'; add('b'); await later(13 * 24 * 60); expect(readJob('a')).toBeDefined(); await later(2 * 24 * 60); expect(readJob('a')).toBeUndefined(); expect(readJob('b')).toBeDefined();
  });
  it('lists them for people', async () => {
    add('a'); w.t++; add('b', { not_before: T0 + 60 * MIN }); await q.poke(); const l = q.list().split('\n'); expect(l[0]).toMatch(/^running +a/); expect(l[1]).toMatch(/^waiting +b .* at \d\d:\d\d/);
  });
});

it('a daemon that dies at any moment loses nothing and runs nothing twice at once', async () => {
  for (const dies of ['before the start', 'after the start', 'after the end']) {
    rmSync(jobsDir(), { recursive: true, force: true }); w = world(); add('a'); add('b', { not_before: T0 + 1 }); q = new Queue(w as never);
    if (dies === 'before the start') { w.start = async () => new Promise(() => {}) as never; void q.poke(); await new Promise((r) => setTimeout(r, 20)); w = Object.assign(world(), { t: w.t }); }
    else { await q.poke(); if (dies === 'after the end') { writeFileSync(join(jobsDir(), 'a.1.result'), 'success 0\n'); w.units.set('a.1', 'over'); } }
    q.stop(); q = new Queue(w as never);   // the next daemon, the same folder and units
    for (let i = 0; i < 200 && [...'ab'].some((x) => readJob(x)!.state !== 'done'); i++) { await later(1); for (const [u, s] of w.units) if (s === 'running') await end(u.split('.')[0]!, 'success', 0); }
    expect([...'ab'].map((x) => readJob(x)!.state), dies).toEqual(['done', 'done']);
    expect(w.started.filter((x) => x.startsWith('a')).length, dies).toBeLessThanOrEqual(1);
  }
});

it('a full disk: nothing starts that is not written down, results are kept, and the user hears it once', async () => {
  const { chmodSync } = await import('node:fs');
  add('a'); w.t++; add('b'); await q.poke(); const run = readFileSync(join(jobsDir(), 'a.json'), 'utf8'); expect(run).toContain('"running"');
  writeFileSync(join(jobsDir(), 'a.1.result'), 'success 0\n'); w.units.set('a.1', 'over'); chmodSync(jobsDir(), 0o500);
  try { await q.poke(); await later(1); await later(1); expect(w.started).toEqual(['a.1']); expect(w.notes.filter((n) => n.title.includes('saved'))).toHaveLength(1); expect(q.all().find((j) => j.id === 'a')!.state).toBe('done'); } finally { chmodSync(jobsDir(), 0o700); }
  await later(1); expect(readJob('a')!.state).toBe('done'); expect(w.started).toEqual(['a.1', 'b.1']);
});

describe('show', () => {
  it('says what runs before a job, and a program reading a failure leaves it news', async () => {
    add('a', { max_tries: 1, title: 'The first' }); add('b'); await q.poke();
    expect(q.show('b')).toMatchObject({ state: 'waiting', ahead: 'The first', held: '' }); expect(q.show('a')).toMatchObject({ state: 'running', ahead: '' });
    await end('a', 'exit-code', 1); w.hold = 'Stop'; expect(q.show('a')).toMatchObject({ state: 'failed', tries: 1, held: 'Stop' }); expect(readJob('a')!.seen).toBeFalsy();
    expect(() => q.show('nobody')).toThrow('no job nobody');
  });
});

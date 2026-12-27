import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sutradhar-bar-'));
process.env.XDG_CONFIG_HOME = dir; process.env.XDG_STATE_HOME = dir; process.env.XDG_RUNTIME_DIR = dir;
process.env.SUTRADHAR_BAR_FILE = join(dir, 'bar.json'); process.env.SUTRADHAR_BAR_LINGER_MS = '300';
delete process.env.SUTRADHAR_BAR_SIGNAL;
const { barState, describeCall, noteCall, watchTarget, writeBar } = await import('../../packages/daemon/src/bar.ts');
const { D } = await import('../../packages/daemon/src/state.ts');

const NOW = 1_800_000_000_000;
const sess = (o: any = {}) => ({ id: 'kirti#1', name: 'kirti', tabs: new Set([4]), tab: 4, browserId: 'zen', started: NOW - 9000, stopped: false, calls: new Set(), lastUsed: NOW, ...o });
const gate = (o: any = {}) => ({ id: 'g', kind: 'handoff', session: 'kirti#1', browserId: 'zen', tab: 7, url: 'https://shop.example/pay', title: 'Pay for the order', created: NOW, resolve() {}, ...o });
const read = () => JSON.parse(readFileSync(process.env.SUTRADHAR_BAR_FILE!, 'utf8'));
beforeEach(() => { D.sessions.clear(); D.gates.clear(); });

describe('the bar', () => {
  it('hides when nothing works: no session, no tab, stopped, or quiet too long', () => {
    for (const s of [[], [sess({ tabs: new Set() })], [sess({ stopped: true, calls: new Set([1]) })], [sess({ lastUsed: NOW - 301 })]])
      expect(barState(NOW, s as any, [], false)).toMatchObject({ text: '', class: 'none' });
    expect(barState(NOW, [], [], true).class).toBe('none');   // paused, with nothing to pause
  });
  it('works while a call runs, however long, and a while after the last one', () => {
    expect(barState(NOW, [sess({ calls: new Set([1]), lastUsed: NOW - 9e6 })] as any, [], false).class).toBe('working');
    expect(barState(NOW, [sess()] as any, [], false)).toMatchObject({ class: 'working', text: ' ' });
    expect(barState(NOW, [sess(), sess({ id: 'claude#2', name: 'claude' })] as any, [], false).text).toBe(' 2');
  });
  it('a step that waits on the user wins over everything', () => {
    const b = barState(NOW, [sess()] as any, [gate()] as any, true);
    expect(b.class).toBe('waiting');
    expect(b.tooltip).toContain('Pay for the order on shop.example');
    expect(b.tooltip).toContain('go to the tab that waits');
    expect(barState(NOW, [sess()] as any, [], true)).toMatchObject({ class: 'paused' });
  });
  it('tells what, where and why, and never lets a page write markup into the bar', () => {
    const s: any = sess({ why: 'Post <b>about</b> R&D ' + 'x'.repeat(200) });
    noteCall(s, 'navigate', { url: 'https://www.x.com/intent/post?text=secret' });
    noteCall(s, 'act', { steps: 'wait,click,wait' });
    const t = barState(NOW, [s], [gate({ session: 'other', title: '<i>hi</i>' })] as any, false).tooltip;
    expect(t).toContain('kirti: Clicking on x.com');
    expect(t).not.toContain('secret');
    expect(t).toContain('&lt;i&gt;hi&lt;/i&gt;');
    expect(t).toContain('&lt;b&gt;about&lt;/b&gt; R&amp;D');
    expect(Math.max(...t.split('\n').map((l) => l.length))).toBeLessThan(140);
    expect(describeCall('brand_new_tool', {})).toBe('Working');
  });
  it('a click goes to the waiting tab, else the busy one, else the last used', () => {
    const a: any = sess({ tab: 1, lastUsed: NOW }), b: any = sess({ tab: 2, lastUsed: NOW - 50, calls: new Set([1]) });
    expect(watchTarget([a, b], [gate()] as any)?.tab).toBe(7);
    expect(watchTarget([a, b], [])?.tab).toBe(2);
    b.calls.clear(); expect(watchTarget([b, a], [])?.tab).toBe(1);
    expect(watchTarget([], [])).toBeUndefined();
  });
  it('the queue: red when a job did not work, the job that runs, and what is next', () => {
    const job = (o: any) => ({ id: 'x', title: 'Post 12', next_at: NOW + 3_600_000, ...o });
    const bad = barState(NOW, [], [], false, { failed: [job({ last_error: 'ended with 1' })] } as any);
    expect(bad.class).toBe('waiting'); expect(bad.tooltip).toMatch(/Didn’t work: Post 12[\s\S]*ended with 1.*sutradhar jobs/);
    const runs = barState(NOW, [], [], false, { failed: [], running: job({}), next: job({ title: '<b>Next</b>' }) } as any);
    expect(runs).toMatchObject({ class: 'working', text: ' ' }); expect(runs.tooltip).toMatch(/Job: Post 12\nNext: &lt;b&gt;Next/);
    expect(barState(NOW, [], [], false, { failed: [], next: job({}) } as any).class).toBe('none');   // waiting for its hour is no news
  });
  it('the file follows, and clears itself when the last call is long past', async () => {
    D.sessions.set('kirti#1', sess({ started: Date.now(), lastUsed: Date.now() }) as any);
    writeBar(); expect(read().class).toBe('working');
    await new Promise((r) => setTimeout(r, 700));
    expect(read()).toMatchObject({ class: 'none', text: '' });
  });
});

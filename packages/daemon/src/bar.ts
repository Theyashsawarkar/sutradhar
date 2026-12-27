// What sutradhar is doing, for a status bar: a small JSON file (waybar's
// custom-module shape) rewritten when something changes, and a signal that
// makes the bar read it. Nothing polls: the calls, gates and pauses that
// change it call barChanged().

import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { takeover } from './control.ts';
import { paths } from './paths.ts';
import { D, type Gate, type Session } from './state.ts';

/** A session still counts as working this long after its last call: an agent thinks between calls. */
export const LINGER_MS = Number(process.env.SUTRADHAR_BAR_LINGER_MS) || 45000;

export interface Bar { text: string; class: 'none' | 'working' | 'waiting' | 'paused'; alt: string; tooltip: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s: string, n: number) => { const c = [...s.replace(/\s+/g, ' ').trim()]; return c.length > n ? c.slice(0, n - 1).join('') + '…' : c.join(''); };
const host = (u?: string) => { try { return new URL(u ?? '').hostname.replace(/^www\./, ''); } catch { return ''; } };
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const VERB: Record<string, string> = {
  tab_open: 'Opening', navigate: 'Opening', act: 'Working', snapshot: 'Reading', page_text: 'Reading', find: 'Looking', eval_js: 'Reading',
  screenshot: 'Looking', wait_for: 'Waiting', downloads: 'Downloading', page_pdf: 'Saving a PDF', handoff: 'Waiting for you',
};
const DOING: Record<string, string> = { click: 'Clicking', type: 'Typing', fill: 'Filling a form', select: 'Choosing', scroll: 'Scrolling', upload: 'Uploading', wait: 'Waiting', press: 'Pressing keys' };

/** What a call is, in plain words. Only sutradhar's own words and the site's name: never typed text or page content. */
export function describeCall(tool: string, detail: Record<string, unknown>): string {
  const step = tool === 'act' ? String(detail.steps ?? '').split(',').find((x) => x && x !== 'wait') : undefined;
  return (step && DOING[step]) || VERB[tool] || 'Working';
}

/** Notes the start of a call on its session (agent-router's call()). */
export function noteCall(s: Session, tool: string, detail: Record<string, unknown>) {
  s.doing = describeCall(tool, detail);
  const h = host(typeof detail.url === 'string' ? detail.url : undefined);
  if (h) s.site = h;
}

const active = (s: Session, now: number) => !s.stopped && (s.calls.size > 0 || (s.tabs.size > 0 && now - (s.lastUsed ?? s.started) < LINGER_MS));

export function barState(now = Date.now(), sessions: Iterable<Session> = D.sessions.values(), gates: Iterable<Gate> = D.gates.values(), paused = takeover.paused, jobs = D.jobs?.()): Bar {
  const work = [...sessions].filter((s) => active(s, now));
  const wait = [...gates];
  const { running, failed = [], next } = jobs ?? {};
  const kind: Bar['class'] = wait.length || failed.length ? 'waiting' : paused && work.length ? 'paused' : work.length || running ? 'working' : 'none';
  if (kind === 'none') return { text: '', class: 'none', alt: 'none', tooltip: '' };
  const lines = [{ waiting: '<b>Sutradhar needs you</b>', paused: '<b>Sutradhar is paused</b>, you have control', working: '<b>Sutradhar is working</b>' }[kind]];
  for (const g of wait.slice(0, 5)) {
    const h = host(g.url);
    lines.push(`● ${esc(cut(g.title, 60))}${h ? ` on ${esc(h)}` : ''}  ·  since ${clock(g.created)}`);
  }
  for (const s of work.slice(0, 6)) {
    if (wait.some((g) => g.session === s.id)) continue;
    lines.push(`${esc(s.name)}: ${esc(s.doing ?? 'Working')}${s.site ? ` on ${esc(s.site)}` : ''}  ·  since ${clock(s.started)}`);
    if (s.why) lines.push(`    ${esc(cut(s.why, 70))}`);
  }
  if (work.length > 6) lines.push(`and ${work.length - 6} more`);
  for (const f of failed.slice(0, 3)) lines.push(`● Didn’t work: ${esc(cut(f.title, 60))}`, `    ${esc(cut(f.last_error ?? '', 70))}  ·  sutradhar jobs`);
  if (running) lines.push(`Job: ${esc(cut(running.title, 60))}`);
  if (next) lines.push(`Next: ${esc(cut(next.title, 60))}  ·  ${clock(next.next_at)}`);
  lines.push(`<small>Click: ${kind === 'waiting' ? 'go to the tab that waits' : 'watch it work'}  ·  right click: ${paused ? 'hand back' : 'take over'}</small>`);
  const n = kind === 'waiting' ? wait.length + failed.length : Math.max(work.length, running ? 1 : 0);
  return { text: n > 1 ? ` ${n}` : ' ', class: kind, alt: kind, tooltip: lines.join('\n') };
}

export const barFile = () => process.env.SUTRADHAR_BAR_FILE || join(dirname(paths.socket), 'bar.json');

let last = '';
let soon: ReturnType<typeof setTimeout> | undefined;
let later: ReturnType<typeof setTimeout> | undefined;

/** Writes the file and signals the bar, when the state really changed. */
export function writeBar() {
  clearTimeout(soon); soon = undefined;
  clearTimeout(later); later = undefined;
  const now = Date.now();
  const text = JSON.stringify(barState(now)) + '\n';
  if (text !== last) {
    try {
      const f = barFile();
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      writeFileSync(f + '.new', text, { mode: 0o600 });
      renameSync(f + '.new', f);
      last = text;
      const sig = Number(process.env.SUTRADHAR_BAR_SIGNAL) || 0;
      if (sig > 0) execFile('pkill', [`-RTMIN+${sig}`, '-x', 'waybar'], () => {});
    } catch { /* a bar never breaks an action */ }
  }
  // One timer for the moment the last call stops counting; none when nothing lingers.
  const ends = [...D.sessions.values()].filter((s) => !s.calls.size && active(s, now)).map((s) => (s.lastUsed ?? s.started) + LINGER_MS - now);
  if (ends.length) { later = setTimeout(writeBar, Math.max(50, Math.min(...ends) + 50)); later.unref(); }
}

/** Something changed: write soon, once for a burst of calls. */
export function barChanged() {
  if (!soon) { soon = setTimeout(writeBar, 250); soon.unref(); }
}

/** The tab a click should show: the one waiting on the user, else the one worked in last. */
export function watchTarget(sessions: Iterable<Session> = D.sessions.values(), gates: Iterable<Gate> = D.gates.values()): { browserId: string; tab: number } | undefined {
  const g = [...gates].sort((a, b) => a.created - b.created)[0];
  if (g) return { browserId: g.browserId, tab: g.tab };
  const s = [...sessions].filter((x) => x.tab !== undefined && x.browserId)
    .sort((a, b) => Number(b.calls.size > 0) - Number(a.calls.size > 0) || (b.lastUsed ?? b.started) - (a.lastUsed ?? a.started))[0];
  return s && { browserId: s.browserId!, tab: s.tab! };
}

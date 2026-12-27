// The daemon's memory: connected browsers, agent sessions, waiting gates.

import type { Job } from './jobs.ts';
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TRPCClient } from '@trpc/client';
import type { BrowserRouter } from '../../../extension/src/background/router.ts';
import type { Hello } from '../../../packages/protocol/src/schemas.ts';
import { logFile } from './paths.ts';

export interface BrowserConn {
  id: string;
  hello: Hello;
  client: TRPCClient<BrowserRouter>;
  /** Fails every call it hasn't answered (Stop). */
  cancelAll: (reason: string) => void;
  connectedAt: number;
  /** Which run of the browser this is (its process and start time): tab ids live as long as it does. */
  run: string;
  events: { time: number; kind: string; tab?: number; data: any }[];
}

export interface Session {
  id: string;
  name: string;
  browserId?: string;
  tab?: number;
  tabs: Set<number>;
  /** Of those, the user's own, lent with tab_attach. */
  lent: Set<number>;
  started: number;
  /** Set when the user pressed Stop after this session started. */
  stopped: boolean;
  calls: Set<AbortController>;
  /** The connections it's used through: several for a CLI session, one after another or at once. */
  links: Set<number>;
  /** The agent's working directory, for relative paths it passes. */
  cwd?: string;
  /** The MCP client's name from its initialize (clientInfo), e.g. claude-code. */
  client?: string;
  /** Set for CLI sessions: they survive between calls (see daemon.ts). */
  key?: string;
  detachedAt?: number;
  /** When it last called a tool: an hour without one and its tabs are closed (it keeps its session). */
  lastUsed?: number;
  /** The sites whose notes it was shown. */
  noted?: Set<string>;
  /** For the status bar (bar.ts): what it's doing, on which site, and why (the user's request). */
  doing?: string;
  site?: string;
  why?: string;
  /** Milliseconds its calls stood still for the user (cards), so they don't count towards a call's limit. */
  held?: number;
  /** The browser its current tab was in, when that browser restarted: said once, on its next call. */
  lost?: string;
}

export type Outcome = 'handoff-done' | 'handoff-declined' | 'approved' | 'denied' | 'timeout' | 'stopped';

export interface Gate {
  id: string;
  kind: 'handoff' | 'approve';
  session: string;
  browserId: string;
  tab: number;
  url: string;
  title: string;
  what?: string;
  reason?: string;
  why?: string;
  /** What the user does, in order, shown as numbered steps on the card. */
  steps?: string[];
  /** What to ring on the page: 'step' (the gated step's element) or a snapshot ref. */
  ring?: string;
  /** Opened from inside an act, which puts its own marks on the page away. */
  inAct?: boolean;
  created: number;
  resolve: (o: Outcome) => void;
}

export interface Conn {
  id: number;
  role?: 'browser' | 'agent';
  browserId?: string;
  sessionId?: string;
  /** The browser executable, as the native host saw its parent. */
  exe?: string;
  /** The browser's process and its start time, from the host; without them (an old host) every connection is a run of its own. */
  run?: string;
  /** The agent's working directory (pranali's hello, or the CLI's session_start). */
  cwd?: string;
  /** The other end is gone. */
  closed?: boolean;
}

export const D = {
  browsers: new Map<string, BrowserConn>(),
  sessions: new Map<string, Session>(),
  gates: new Map<string, Gate>(),
  /** Browsers that went away: which run it was, and when. */
  gone: new Map<string, { run: string; at: number }>(),
  /** When the user last pressed Stop (0: resumed since). */
  stoppedAt: 0,
  /** How often they did: a call begun before a Stop never goes on after it, also when they resume. */
  stops: 0,
  seq: 0,
  /** The queue, for the status bar (runner.ts). */
  jobs: undefined as undefined | (() => { running?: Job; failed: Job[]; next?: Job }),
  /** Told when Stop or Take over begins (and why), and when the user carries on: the queue is held meanwhile. */
  onHold: (_why: 'stop' | 'pause' | undefined) => {},
  started: Date.now(),
  /** In every session's id, so an id is never used by two agents, also across restarts (the extension remembers a tab's owner by it). */
  tag: Math.floor(Date.now() / 1000 - 1_735_689_600).toString(36),
};

const LOG_MAX = 5_000_000;
let written = 0;
/** One old log is kept beside the new one. */
function rotate() { try { if (statSync(logFile()).size > LOG_MAX) renameSync(logFile(), logFile() + '.1'); } catch { /* none yet */ } }
try { chmodSync(dirname(logFile()), 0o700); chmodSync(logFile(), 0o600); } catch { /* none yet: made so below */ }

export function log(entry: Record<string, unknown>) {
  try {
    if (written++ % 1000 === 0) rotate();
    mkdirSync(dirname(logFile()), { recursive: true, mode: 0o700 });
    appendFileSync(logFile(), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  } catch { /* logging never breaks an action */ }
}

/** What the calls of the last `days` cost, by tool: how many, how many failed (an act counts when one of its steps did), what the answers cost (tokens, about), time. */
export function logSummary(days = 7, now = Date.now()): { tool: string; calls: number; failed: number; tokens: number; median: number; ms: number }[] {
  const by = new Map<string, { calls: number; failed: number; tokens: number[]; ms: number[] }>();
  for (const f of [logFile() + '.1', logFile()]) {
    let text = '';
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e.tool || !(Date.parse(e.time) > now - days * 86400000)) continue;
      const t = by.get(e.tool) ?? { calls: 0, failed: 0, tokens: [], ms: [] };
      t.calls++; if (!e.ok || e.failed) t.failed++;
      // Claude's: 2.2 characters or 750 of a picture's pixels to a token (measured in sutradhar-optimization.md)
      if (e.chars !== undefined) t.tokens.push(Math.round(e.chars / 2.2 + (e.px ?? 0) / 750));
      if (e.ms !== undefined) t.ms.push(e.ms);
      by.set(e.tool, t);
    }
  }
  const middle = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1] ?? 0;
  return [...by].map(([tool, t]) => ({ tool, calls: t.calls, failed: t.failed, tokens: t.tokens.reduce((n, x) => n + x, 0), median: middle(t.tokens), ms: middle(t.ms) }))
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls);
}

export function readLog(limit = 50, session?: string): any[] {
  try {
    // The end of it is enough: a line cut in half at the start doesn't parse and is skipped.
    const fd = openSync(logFile(), 'r');
    let tail: Buffer;
    try { const { size } = fstatSync(fd); tail = Buffer.alloc(Math.min(size, 1_000_000)); readSync(fd, tail, 0, tail.length, size - tail.length); } finally { closeSync(fd); }
    const lines = tail.toString('utf8').trim().split('\n');
    const out: any[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try { const e = JSON.parse(lines[i]); if (!session || e.session === session) out.push(e); } catch { /* */ }
    }
    return out.reverse();
  } catch { return []; }
}

/** How long a session may sit without a call before its tabs are closed (SUTRADHAR_TAB_IDLE_MS for tests). */
export const TAB_IDLE_MS = Number(process.env.SUTRADHAR_TAB_IDLE_MS) || 60 * 60000;

/**
 * Closes, in every connected browser, the tabs of sessions that have ended (finished, crashed or
 * cut off) and of sessions idle past TAB_IDLE_MS with no call running, and hands back tabs the
 * user lent them. Runs when a session ends, when a browser connects, and every minute.
 */
export function sweepTabs(onlyIfIdle = false) {
  const now = Date.now();
  const live: string[] = [];
  let idled = false;
  for (const s of D.sessions.values()) {
    const idle = s.tabs.size > 0 && s.calls.size === 0 && now - (s.lastUsed ?? s.started) > TAB_IDLE_MS;
    if (idle) { idled = true; s.tabs.clear(); s.lent.clear(); s.tab = undefined; log({ session: s.id, event: 'tabs-idle-closed' }); }
    else live.push(s.id);
  }
  if (onlyIfIdle && !idled) return;   // the minute tick: nothing new, so the browser isn't woken
  for (const b of D.browsers.values()) {
    // An older extension has no sweep, and a browser may go away mid-call: never let that reach the daemon.
    b.client.tabs.sweep.mutate({ live }).then((r: { closed?: number; returned?: number } | null) => {
      if (r?.closed || r?.returned) log({ browser: b.id, event: 'tabs-swept', closed: r.closed, returned: r.returned });
    }).catch(() => {});
  }
}

// The daemon's memory: connected browsers, agent sessions, waiting gates.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TRPCClient } from '@trpc/client';
import type { BrowserRouter } from '../../../extension/src/background/router.ts';
import type { Hello } from '../../../packages/protocol/src/schemas.ts';
import { logFile } from './paths.ts';

export interface BrowserConn {
  id: string;
  hello: Hello;
  client: TRPCClient<BrowserRouter>;
  connectedAt: number;
  events: { time: number; kind: string; tab?: number; data: any }[];
}

export interface Session {
  id: string;
  name: string;
  browserId?: string;
  tab?: number;
  tabs: Set<number>;
  started: number;
  /** Set when the user pressed Stop after this session started. */
  stopped: boolean;
  calls: Set<AbortController>;
  /** The agent's working directory, for relative paths it passes. */
  cwd?: string;
  /** The MCP client's name from its initialize (clientInfo), e.g. claude-code. */
  client?: string;
  /** Set for CLI sessions: they survive between calls (see daemon.ts). */
  key?: string;
  detachedAt?: number;
  /** When it last called a tool: an hour without one and its tabs are closed (it keeps its session). */
  lastUsed?: number;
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
  /** The agent's working directory (pranali's hello, or the CLI's session_start). */
  cwd?: string;
}

export const D = {
  browsers: new Map<string, BrowserConn>(),
  sessions: new Map<string, Session>(),
  gates: new Map<string, Gate>(),
  seq: 0,
  started: Date.now(),
};

export function log(entry: Record<string, unknown>) {
  try {
    mkdirSync(dirname(logFile()), { recursive: true });
    appendFileSync(logFile(), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* logging never breaks an action */ }
}

export function readLog(limit = 50, session?: string): any[] {
  try {
    const lines = readFileSync(logFile(), 'utf8').trim().split('\n');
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
    if (idle) { idled = true; s.tabs.clear(); s.tab = undefined; log({ session: s.id, event: 'tabs-idle-closed' }); }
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

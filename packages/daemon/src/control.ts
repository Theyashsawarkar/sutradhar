// Stop and resume: one Stop ends everything agents are doing, everywhere.

import { barChanged } from './bar.ts';
import { settleAll } from './gates.ts';
import { notify } from './notify.ts';
import { D, log } from './state.ts';

export async function stopAll(from: string) {
  let calls = 0;
  D.stoppedAt = Date.now(); D.stops++; D.onHold('stop');
  for (const s of D.sessions.values()) {
    s.stopped = true;
    for (const ac of s.calls) { ac.abort(); calls++; }
    s.calls.clear();
  }
  settleAll('stopped');
  for (const b of D.browsers.values()) b.cancelAll('stopped by the user');
  if (takeover.paused) { takeover.paused = false; takeover.total += Date.now() - takeover.since; await Promise.all([...D.browsers.values()].map((b) => b.client.ui.paused.mutate({ paused: false }).catch(() => {}))); }
  await Promise.all([...D.browsers.values()].map((b) => b.client.ui.stop.mutate().catch(() => {})));
  log({ event: 'stop', from, calls }); barChanged();
  notify({ title: 'Sutradhar stopped', body: `Every agent was stopped (${from}). They'll ask before carrying on.`, urgency: 'normal' });
  return { stoppedSessions: D.sessions.size, cancelledCalls: calls };
}

export function resume() {
  D.stoppedAt = 0; if (!takeover.paused) D.onHold(undefined);
  for (const s of D.sessions.values()) s.stopped = false;
  log({ event: 'resume' }); barChanged();
  return true;
}

/** A new session is stopped too for ten minutes after Stop, and as long as anyone keeps trying: reconnecting is no way around it. */
const STOP_HOLDS_MS = 10 * 60000;
export const stopHolds = () => D.stoppedAt > 0 && Date.now() - D.stoppedAt < STOP_HOLDS_MS;
export function stillStopped() {
  if (!stopHolds()) return false;
  D.stoppedAt = Date.now();
  return true;
}

/** The user took over (Pause): agents' calls and steps wait until they hand back. */
export const takeover = { paused: false, since: 0, total: 0 };

export async function pause(from: string) {
  if (takeover.paused) return true;
  takeover.paused = true; takeover.since = Date.now(); D.onHold('pause');
  await Promise.all([...D.browsers.values()].map((b) => b.client.ui.paused.mutate({ paused: true }).catch(() => {})));
  log({ event: 'pause', from }); barChanged();
  return true;
}

export async function handback(from: string) {
  if (!takeover.paused) return true;
  takeover.paused = false; takeover.total += Date.now() - takeover.since; D.onHold(undefined);
  await Promise.all([...D.browsers.values()].map((b) => b.client.ui.paused.mutate({ paused: false }).catch(() => {})));
  barChanged();
  log({ event: 'handback', from, ms: Date.now() - takeover.since });
  return true;
}

/** How long the user has had control, all in all: no call's time runs meanwhile. */
export const pausedMs = (now = Date.now()) => takeover.total + (takeover.paused ? now - takeover.since : 0);

/** Waits while the user has control (Stop still ends it). */
export async function whileUserHasControl(signal: AbortSignal) {
  while (takeover.paused && !signal.aborted) await new Promise((r) => setTimeout(r, 250));
}

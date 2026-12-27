// What an agent's call may still do. It ends with the call: when the user presses Stop, when it runs out of time, when
// its caller is gone. Code that was waiting for something then goes on for nobody, so whatever leaves the daemon (a
// request to a browser, the real mouse and keyboard) asks proceed() first, in the one place it goes out.

import { AsyncLocalStorage } from 'node:async_hooks';
import { TRPCError } from '@trpc/server';
import { D, type Conn } from './state.ts';

/** The log line of the call under way, written once its answer is made: how big that was is part of it. */
interface Made { entry?: Record<string, unknown> }
interface Scope { conn: Conn; stops: number; signal?: AbortSignal; made: Made }
const scope = new AsyncLocalStorage<Scope | undefined>();

/** Runs `fn` as part of a call that came in on `conn`. */
export const within = <T>(conn: Conn, fn: () => T, signal?: AbortSignal): T => scope.run({ conn, stops: D.stops, signal, made: {} }, fn);
export const made = () => scope.getStore()?.made;
/** What ends the current call from outside (its caller cancelled it). */
export const ended = () => scope.getStore()?.signal;
/** Runs `fn` as a part of the current call that `signal` ends. */
export const until = <T>(signal: AbortSignal, fn: () => T): T => { const s = scope.getStore(); return s ? scope.run({ ...s, signal: s.signal ? AbortSignal.any([s.signal, signal]) : signal }, fn) : fn(); };
/** Runs `fn` for the daemon itself: tidying up goes on after the call that caused it. */
export const outside = <T>(fn: () => T): T => scope.run(undefined, fn);

/** Throws when the call this runs for has ended. */
export function proceed() {
  const s = scope.getStore();
  if (!s) return;
  if (s.stops !== D.stops) throw new TRPCError({ code: 'CLIENT_CLOSED_REQUEST', message: 'stopped by the user' });
  if (s.conn.closed || s.signal?.aborted) throw new TRPCError({ code: 'CLIENT_CLOSED_REQUEST', message: 'this call has ended' });
}

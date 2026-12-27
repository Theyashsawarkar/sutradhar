// agentRouter: the API agents use. Every procedure here is also an MCP tool
// (same name, same zod input, `description` from its meta).

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { Step } from '../../protocol/src/schemas.ts';
import { needsApproval, scriptsLimited } from './config.ts';
import { barChanged, noteCall } from './bar.ts';
import { openGate } from './gates.ts';
import { MIME, osAct } from './hub-router.ts';
import { pausedMs, stillStopped, whileUserHasControl } from './control.ts';
import { homeBrowser, noHome } from './home.ts';
import { runOfTab } from './tabs.ts';
import { frame, recorder, startRecording, stopRecording } from './record.ts';
import { addNote, formatNotes, readNotes, siteKey, writeNotes } from './notes.ts';
import { paths } from './paths.ts';
import { ended, made, outside, proceed, until } from './scope.ts';
import { D, log, readLog, type BrowserConn, type Session } from './state.ts';
import { agentProc, t, type Ctx } from './trpc.ts';

const run = promisify(execFile);
/** The tab group sutradhar works in: the strings the sūtradhāra holds. The user works outside it. */
export const SUTRA = 'sutra';
const TabArg = { tab: z.number().optional().describe('Tab id (from tabs); defaults to the tab this session used last') };

// ------------------------------------------------------------------ sessions
export function sessionFor(ctx: Ctx, name?: string): Session {
  let s = ctx.conn.sessionId ? D.sessions.get(ctx.conn.sessionId) : undefined;
  if (!s) {
    const base = (name || 'agent').replace(/[^\w.-]/g, '').slice(0, 24) || 'agent';
    const id = `${base}#${D.tag}.${++D.seq}`;
    s = { id, name: base, tabs: new Set(), lent: new Set(), started: Date.now(), stopped: stillStopped(), calls: new Set(), links: new Set([ctx.conn.id]), cwd: ctx.conn.cwd };
    D.sessions.set(id, s);
    ctx.conn.sessionId = id;
    log({ session: id, event: 'session-start' });
  }
  s.lastUsed = Date.now();
  if (s.stopped) { stillStopped(); throw new TRPCError({ code: 'FORBIDDEN', message: 'The user pressed Stop. Ask them before you carry on; they can resume from the extension panel or with `sutradhar resume`.' }); }
  return s;
}

/** A path the agent gave: relative ones are relative to the agent's directory (from pranali's hello, or the CLI's). */
const here = (s: Session, p: string) => (isAbsolute(p) || !s.cwd ? p : resolve(s.cwd, p));

/** How long a call waits for a browser that just went away: an extension update brings it back within seconds. */
const BACK_MS = Number(process.env.SUTRADHAR_BACK_MS) || 10000;

const fail = (code: TRPCError['code'], message: string) => new TRPCError({ code, message });

/** The browser called `id`; waits a little when it only just went away. Never another one in its place. */
async function named(id: string): Promise<BrowserConn | undefined> {
  for (;;) {
    const b = D.browsers.get(id);
    if (b) return b;
    const gone = D.gone.get(id);
    if (!gone || Date.now() - gone.at > BACK_MS) return undefined;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** This session's browser: the one it's working in, else home (home.ts). */
async function browserFor(s: Session): Promise<BrowserConn> {
  if (s.browserId) {
    const b = await named(s.browserId);
    if (b) return b;
    const was = s.browserId;
    s.browserId = undefined; s.tab = undefined;
    throw fail('PRECONDITION_FAILED', `The browser you were working in (${was}) went away, and its tabs with it. Your last step may or may not have happened: check before you repeat it. Your next call starts in the user's own browser.`);
  }
  const b = await homeBrowser();
  if (!b) throw fail('PRECONDITION_FAILED', await noHome());
  s.browserId = b.id;
  return b;
}

/** `tab` becomes the session's current one, in whichever browser it is. */
function current(s: Session, tab: number | undefined) {
  s.tab = tab;
  if (tab === undefined) return;
  s.lost = undefined;   // it has a tab again: nothing left to tell
  const b = [...D.browsers.values()].find((x) => x.run === runOfTab(tab));
  if (b) s.browserId = b.id;
}

/** Said once, on the first call after the session's current tab went with its browser. */
function sayLost(s: Session) {
  if (!s.lost) return;
  const name = s.lost; s.lost = undefined;
  throw fail('PRECONDITION_FAILED', `${name} was restarted, and your tab went with it. Your last step may or may not have happened: check before you repeat it. Open a new tab to go on.`);
}

/** The tab a call is about, which becomes the session's current one, unless it's only looked up (`stay`). */
async function tabFor(s: Session, tab?: number, open = true, stay = false): Promise<{ b: BrowserConn; tab: number }> {
  sayLost(s);
  const id = tab ?? s.tab;
  if (id !== undefined && (tab !== undefined || s.tabs.has(id))) {
    // The tab says which browser: its id belongs to one run of one browser.
    let run = runOfTab(id);
    let b = run === undefined ? undefined : [...D.browsers.values()].find((x) => x.run === run);
    if (!b && run !== undefined) {
      const away = [...D.gone].find(([, g]) => g.run === run)?.[0];
      b = away ? await named(away) : undefined;
      sayLost(s);
      if (b && b.run !== run) { b = undefined; run = undefined; }
    }
    if (!b) { s.tabs.delete(id); s.lent.delete(id); if (s.tab === id) s.tab = undefined; throw fail('NOT_FOUND', `tab ${id} is gone (closed, or its browser went away); call tabs`); }
    if (!s.tabs.has(id)) {
      const info = await b.client.tabs.get.query({ tab: id }).catch(() => null);
      if (!info) throw fail('NOT_FOUND', `tab ${id} doesn't exist; call tabs`);
      if (info.agent && info.agent !== s.id) throw fail('FORBIDDEN', `tab ${id} belongs to another agent (${info.agent})`);
      if (info.agent !== s.id) throw fail('FORBIDDEN', `tab ${id} is the user's, not yours. Open your own with tab_open, or ask to borrow it with tab_attach.`);
      s.tabs.add(id);
    }
    if (!stay) { s.tab = id; s.browserId = b.id; }
    return { b, tab: id };
  }
  const b = await browserFor(s);
  if (!open) throw fail('PRECONDITION_FAILED', 'no tab yet: open one with tab_open or navigate');
  // Its own tab, in the background: the user keeps working in theirs.
  const info = await b.client.tabs.open.mutate({ url: 'about:blank', session: s.id, group: SUTRA, active: false, wait: false });
  s.tabs.add(info.id); current(s, info.id);
  return { b, tab: info.id };
}

/** How long a call may take: nothing hangs for good (two eval_js calls once sat there for three days). */
export const LIMIT_MS = Number(process.env.SUTRADHAR_CALL_LIMIT_MS) || 60000;

/** Time this session's calls stood still for the user: cards waiting for them, and Pause. */
function heldMs(s: Session, now = Date.now()) {
  let ms = (s.held ?? 0) + pausedMs(now);
  for (const g of D.gates.values()) if (g.session === s.id) ms += now - g.created;
  return ms;
}

/** What typing takes: a pace the user can follow in a tab they watch; the real keyboard goes line by line, with a look at each. */
const typingMs = (text: unknown, real = false) => (typeof text === 'string' ? text.length * 15 + (real ? (text.match(/[\t\r\n]/g)?.length ?? 0) * 1000 : 0) : 0);

/** act: its own waits and typing, and time for each step, on top of the limit. */
export function actLimit(steps: { do: string; ms?: number; timeout?: number; value?: unknown; fields?: { value?: unknown }[]; trusted?: boolean }[], base = LIMIT_MS) {
  return steps.reduce((n, x) => n + (x.ms ?? 0) + (x.timeout ?? 0) + [x, ...(x.fields ?? [])].reduce((m, f) => m + typingMs(f.value, x.trusted), 0) + 5000, base);
}

/** A picture smaller than the page it shows says so: act's x and y are the page's own pixels. (An extension before 0.1.16 doesn't tell.) */
export function pictureScale(p: { width?: number; of?: { width: number; height: number } }) {
  return p.width && p.of && p.width < p.of.width ? `the page is ${p.of.width}×${p.of.height}: to click a point of this picture, multiply its x and y by ${(p.of.width / p.width).toFixed(2)}` : '';
}

/** What earlier runs learned on this site comes with its first page; after that one line says where it is (a subagent may share the session). */
function notesOnce(s: Session, url: string) {
  const all = formatNotes(url), site = siteKey(url);
  if (!all || !(s.noted ??= new Set()).has(site)) { if (all) s.noted!.add(site); return all; }
  const n = readNotes(url).length;
  return `\n(${n} note${n === 1 ? '' : 's'} for ${site}: see site_notes)`;
}

/** An act can answer and still have failed: how many of its steps, and why the first one did. */
export function failedSteps(r: unknown): { failed?: number; why?: string } {
  const steps = (r as { results?: { do: string; ok: boolean; gate?: string; error?: string }[] } | null)?.results;
  const bad = Array.isArray(steps) ? steps.filter((x) => !x.ok) : [];
  return bad.length ? { failed: bad.length, why: `${bad[0]!.do}: ${bad[0]!.gate ?? bad[0]!.error ?? ''}`.slice(0, 160) } : {};
}

/** Runs `fn` with an AbortSignal that Stop can fire, within a time limit (0: none), and logs the call. */
async function call<T>(s: Session, tool: string, detail: Record<string, unknown>, fn: (signal: AbortSignal) => Promise<T>, limit = LIMIT_MS): Promise<T> {
  const ac = new AbortController(), cancelled = ended();   // the agent took it back (Esc)
  cancelled?.addEventListener('abort', () => ac.abort(), { once: true });
  if (cancelled?.aborted) ac.abort();
  s.calls.add(ac);
  noteCall(s, tool, detail); barChanged();
  const started = Date.now(), held = heldMs(s);
  let late = false, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // While the user has taken over, a call waits (it doesn't fail) until they hand back.
    await whileUserHasControl(ac.signal);
    // Stop may have come while this waited, here or for its browser: then it never starts.
    if (ac.signal.aborted || s.stopped) { ac.abort(); throw new Error('stopped'); }
    const work = until(ac.signal, () => fn(ac.signal));
    const r = await Promise.race([work, new Promise<never>((_ok, stop) => {
      ac.signal.addEventListener('abort', () => stop(new Error('stopped')), { once: true });
      if (!limit) return;
      const look = () => {
        const left = limit - (Date.now() - started - (heldMs(s) - held));
        if (left > 0) { timer = setTimeout(look, Math.max(left, 50)); return; }
        late = true;
        stop(new Error(`no answer after ${Math.round(limit / 1000)} s, so it was stopped. It may or may not have happened: look before you repeat it.`));
        ac.abort();   // the steps not begun yet are cancelled in the page too
      };
      timer = setTimeout(look, limit);
    })]);
    const entry = { session: s.id, tool, ...detail, ok: true, ...failedSteps(r), ms: Date.now() - started }, m = made();
    if (m) { if (m.entry) log(m.entry); m.entry = entry; } else log(entry);
    return r;
  } catch (e) {
    log({ session: s.id, tool, ...detail, ok: false, error: (e as Error).message, ms: Date.now() - started });
    if (late) throw new TRPCError({ code: 'TIMEOUT', message: (e as Error).message });
    if (ac.signal.aborted) throw new TRPCError({ code: 'CLIENT_CLOSED_REQUEST', message: cancelled?.aborted ? 'cancelled' : 'stopped by the user' });
    throw e;
  } finally { clearTimeout(timer); s.calls.delete(ac); s.lastUsed = Date.now(); barChanged(); }
}

const turns = new Map<number, Promise<void>>();
/** One act (or os_input) at a time in a tab: two at once would mix their keys, one moving the focus under the other's typing. */
async function inTurn<T>(tab: number, fn: () => Promise<T>): Promise<T> {
  for (let before; (before = turns.get(tab)); ) {
    if ([...D.gates.values()].some((g) => g.tab === tab)) throw fail('PRECONDITION_FAILED', 'sutradhar is waiting for the user in this tab; wait for their answer');
    proceed();
    await Promise.race([before, new Promise((r) => setTimeout(r, 200))]);
  }
  let done!: () => void;
  turns.set(tab, new Promise((r) => { done = r; }));
  try { proceed(); return await fn(); } finally { turns.delete(tab); done(); }
}

/** `about`: the site it concerns, when that isn't the tab's. */
async function approve(s: Session, b: BrowserConn, tab: number, title: string, what: string, why?: string, kind: 'approve' | 'eval' | 'cookies' = 'approve', about?: string) {
  const url = about ?? (await b.client.tabs.get.query({ tab }).catch(() => ({ url: '' }))).url;
  const rule = needsApproval(url, kind);
  if (rule === 'allow') return;
  if (rule === 'deny') throw new TRPCError({ code: 'FORBIDDEN', message: 'the user turned this off for this site' });
  const o = await openGate({ kind: 'approve', session: s.id, browserId: b.id, tab, url, title, what, why });
  if (o !== 'approved') throw new TRPCError({ code: 'FORBIDDEN', message: o === 'timeout' ? 'the user did not answer in time' : o === 'stopped' ? 'the user pressed Stop' : 'the user said no' });
}

/**
 * An extension before 0.1.15 doesn't know `once` and drops it: it may repeat a click with the real mouse, or in
 * the page the click led to. There, the click goes to a ref (which no other page has) and never to the mouse.
 * shortcut: for browsers whose extension hasn't updated yet, remove two releases after 0.1.15.
 */
async function onceOnly(b: BrowserConn, tab: number, steps: any[]): Promise<any[]> {
  if (!steps.some((x) => x.do === 'click' && x.once) || !olderThan(b.hello.extension, '0.1.15')) return steps;
  return Promise.all(steps.map(async (x) => {
    if (x.do !== 'click' || !x.once) return x;
    const { selector, text, x: _x, y: _y, ...rest } = x;
    // find reads a selector as one only when it looks like one; a bare "a" would be searched for as text.
    const query = selector === undefined ? text : /^[#.\[]|^[a-z]+[#.\[:]/i.test(selector) ? selector : undefined;
    const ref = x.ref ?? (query ? (await b.client.page.find.query({ tab, query, limit: 1 }))[0]?.ref : undefined);
    if (!ref) throw fail('PRECONDITION_FAILED', `${b.hello.name}'s sutradhar extension (${b.hello.extension}) is too old to promise one click only: update it, or click by ref`);
    return { ...rest, ref, trusted: false };
  }));
}
export function olderThan(v: string, than: string) {
  const [a, b] = [v, than].map((x) => x.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  return false;
}

/** "example.com" → https; what a tab can't work with is refused. ("localhost:3000" is a host and a port.) */
function fullUrl(url?: string) {
  if (!url) return undefined;
  if (/^view-source:/i.test(url)) throw fail('BAD_REQUEST', "a view-source: page can't be worked with; open the page itself (eval_js reads its HTML: document.documentElement.outerHTML)");
  if (/^[a-z][\w+.-]*:(?!\d)/i.test(url)) return url;
  return (/^(localhost|127\.|\[::1\])/i.test(url) ? 'http://' : 'https://') + url;
}

/** For a card: all of it when that's readable, and never cut without saying so. */
const short = (t: string) => (t.length > 4000 ? `${t.slice(0, 4000)}\n… and ${t.length - 4000} more characters, not shown` : t);

const tabLine = (x: any, s: Session) => `${x.id}${x.active ? '*' : ''}  ${x.agent === s.id ? `[yours${x.group ? ' · ' + x.group : ''}] ` : x.agent ? `[${x.agent}] ` : ''}${x.title || '(untitled)'} — ${x.url}`;

// ------------------------------------------------------------------ the tools
export const agentRouter = t.router({
  session_start: agentProc.meta({ description: 'internal: name this session' })
    .input(z.object({ name: z.string(), key: z.string().optional(), cwd: z.string().optional(), client: z.string().optional() })).mutation(({ ctx, input }) => {
      if (input.cwd && isAbsolute(input.cwd) && !ctx.conn.cwd) ctx.conn.cwd = input.cwd;
      if (ctx.conn.sessionId) { const s = D.sessions.get(ctx.conn.sessionId); if (s) return s.id; }
      // A keyed session (the CLI's) outlives its connection: the next call with the same key picks it up, tabs and all.
      if (input.key) {
        const old = [...D.sessions.values()].find((x) => x.key === input.key);
        if (old) { ctx.conn.sessionId = old.id; old.links.add(ctx.conn.id); old.detachedAt = undefined; old.cwd = ctx.conn.cwd ?? old.cwd; return old.id; }
      }
      const s = sessionFor(ctx, input.name);
      // The MCP client's own name (clientInfo), shown beside the session's.
      if (input.client) s.client = input.client.slice(0, 64);
      if (input.key) s.key = input.key;
      return s.id;
    }),

  browsers: agentProc.meta({ description: 'List connected browsers (Chrome, Firefox, Zen…) and pick the one this session uses.' })
    .input(z.object({ use: z.string().optional().describe('Browser id to use from now on, e.g. "zen" or "chrome"') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx);
      if (input.use) {
        const b = D.browsers.get(input.use) ?? [...D.browsers.values()].find((x) => x.hello.kind === input.use);
        if (!b) throw new TRPCError({ code: 'NOT_FOUND', message: `no connected browser "${input.use}"` });
        if (s.browserId !== b.id) { s.browserId = b.id; s.tab = [...s.tabs].findLast((x) => runOfTab(x) === b.run); }
      }
      const home = (await homeBrowser())?.id, cur = s.browserId ?? home;
      return [...D.browsers.values()].map((b) => `${b.id === cur ? '* ' : '  '}${b.id}: ${b.hello.name} ${b.hello.version} (${b.hello.engine})${b.id === home ? ', the user\'s own' : ''}`).join('\n') || 'No browser is connected.';
    }),

  tabs: agentProc.meta({ description: 'List the tabs in the current browser. [yours] marks tabs this session may use; * is the active tab.', untrusted: true })
    .input(z.object({})).query(async ({ ctx }) => {
      const s = sessionFor(ctx);
      const b = await browserFor(s);
      const list = await b.client.tabs.list.query();
      return list.map((x: any) => tabLine(x, s)).join('\n') + `\n\ncurrent tab: ${s.tab ?? 'none (tab_open or navigate makes one)'}`;
    }),

  tab_open: agentProc.meta({ description: "Open a new tab in the \"sutra\" tab group (sutradhar's own), in the background (the user keeps working in theirs), and make it the current tab.", untrusted: true })
    .input(z.object({ url: z.string().optional(), front: z.boolean().optional().describe('Bring it to the front (only if the user asked to watch)') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      const url = fullUrl(input.url);
      return call(s, 'tab_open', { url }, async () => {
        const info = await b.client.tabs.open.mutate({ url, session: s.id, group: SUTRA, active: !!input.front });
        s.tabs.add(info.id); current(s, info.id);
        return tabLine(info, s);
      });
    }),

  tab_close: agentProc.meta({ description: 'Close one of your tabs (a tab the user lent you is handed back instead). Close each tab once you are done with it; when your session ends, every tab you opened is closed for you.' }).input(z.object({ tab: z.number() })).mutation(async ({ ctx, input }) => {
    // The agent stays where it is, unless that is the tab that goes.
    const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab, true, true);
    const rest = [...s.tabs].filter((x) => x !== tab), was = s.tab === tab;   // the browser says it closed before the answer comes
    const how = await call(s, 'tab_close', { tab }, () => b.client.tabs.close.mutate({ tab }));
    s.tabs.delete(tab); s.lent.delete(tab); if (was && (s.tab === undefined || s.tab === tab)) current(s, rest.findLast((x) => s.tabs.has(x)));   // unless another became current meanwhile
    return how === 'returned' ? `tab ${tab} handed back to the user (it's theirs: not closed)` : `closed tab ${tab}`;
  }),

  tab_focus: agentProc.meta({ description: 'Bring one of your tabs to the front. Only when the user asks to watch or take over: sutradhar works in background tabs while the user uses theirs.' }).input(z.object({ tab: z.number() })).mutation(async ({ ctx, input }) => {
    const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
    const info = await b.client.tabs.focus.mutate({ tab });
    return tabLine(info, s);
  }),

  tab_update: agentProc.meta({ description: 'Pin, mute, zoom or duplicate one of your tabs.' })
    .input(z.object({ ...TabArg, pinned: z.boolean().optional(), muted: z.boolean().optional(), zoom: z.number().optional().describe('1 = 100%'), duplicate: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      if (input.duplicate) { const d = await b.client.tabs.duplicate.mutate({ tab }); s.tabs.add(d.id); await b.client.tabs.claim.mutate({ tab: d.id, session: s.id }); return tabLine(d, s); }
      return tabLine(await b.client.tabs.update.mutate({ tab, pinned: input.pinned, muted: input.muted, zoom: input.zoom }), s);
    }),

  tab_attach: agentProc.meta({ description: "Ask the user to let you use one of their own tabs (they approve it first)." })
    .input(z.object({ tab: z.number(), why: z.string().describe('What you want to do in it, in the user\'s words') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      const info = await b.client.tabs.get.query({ tab: input.tab });
      if (s.tabs.has(input.tab)) { current(s, input.tab); return `tab ${input.tab} is already yours: ${info.title}`; }
      if (info.agent && D.sessions.has(info.agent)) throw fail('FORBIDDEN', `tab ${input.tab} belongs to another agent (${info.agent})`);
      await approve(s, b, input.tab, `Let ${s.name} use this tab`, info.title, input.why);
      const now = await b.client.tabs.get.query({ tab: input.tab });   // another agent may have asked for it meanwhile
      if (now.agent && now.agent !== s.id && D.sessions.has(now.agent)) throw fail('FORBIDDEN', `tab ${input.tab} went to another agent (${now.agent})`);
      s.lent.add(input.tab);
      await b.client.tabs.claim.mutate({ tab: input.tab, session: s.id, lent: true });
      s.tabs.add(input.tab); current(s, input.tab);
      return `tab ${input.tab} is yours to use: ${info.title}`;
    }),

  navigate: agentProc.meta({ description: 'Go to a URL (or back/forward/reload) in the current tab and wait for it to load. Opens a tab if you have none.', untrusted: true })
    .input(z.object({ ...TabArg, url: z.string().optional(), action: z.enum(['back', 'forward', 'reload']).optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const url = fullUrl(input.url);
      return call(s, 'navigate', { tab, url, action: input.action }, async () => {
        await b.client.ui.acting.mutate({ tab, session: s.id, on: true }).catch(() => {});
        try {
          const info = await b.client.tabs.navigate.mutate({ tab, url, action: input.action });
          // What earlier runs learned on this site comes with the page.
          if (info.failed) return `couldn't load ${url ?? info.url}: ${info.failed}`;
          return `${info.status === 'complete' ? 'loaded' : 'still loading'}: ${info.title} — ${info.url}${notesOnce(s, info.url)}`;
        } finally { await outside(() => b.client.ui.acting.mutate({ tab, session: s.id, on: false })).catch(() => {}); }
      });
    }),

  snapshot: agentProc.meta({ description: 'Read the page as a tree of roles, names and states, with a ref (e12, f3:e7 in frames) for everything you can act on. Use refs in act. Includes iframes and shadow DOM. Password, card and OTP values are never shown.', untrusted: true })
    .input(z.object({ ...TabArg, interactive: z.boolean().optional().describe('Only controls, no text'), viewport: z.boolean().optional().describe('Only what is on screen'), root: z.string().optional().describe('Ref to zoom into'), maxChars: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const r = await call(s, 'snapshot', { tab }, () => b.client.page.snapshot.query({ ...input, tab }));
      return r.text;
    }),

  page_text: agentProc.meta({ description: "The page's main content as Markdown (articles, docs, results). Use snapshot to act.", untrusted: true })
    .input(z.object({ ...TabArg, maxChars: z.number().optional(), all: z.boolean().optional().describe('Whole page, not just the main content') }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      return (await call(s, 'page_text', { tab }, () => b.client.page.text.query({ ...input, tab }))).markdown;
    }),

  screenshot: agentProc.meta({ description: 'Screenshot the visible page, the full page, or one element (ref). About 1,000 pixels wide; detail "high" (1,600) costs more than twice as much: for small text or judging a design.' })
    .input(z.object({ ...TabArg, full: z.boolean().optional(), ref: z.string().optional(), format: z.enum(['png', 'jpeg']).optional(), detail: z.enum(['normal', 'high']).optional(), save: z.string().optional().describe('Also save to this path, in high detail') }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const shoot = (maxWidth: number) => b.client.page.screenshot.query({ tab, full: input.full, ref: input.ref, format: input.format ?? 'jpeg', quality: 80, maxWidth });
      const save = input.save && here(s, input.save);
      const img = await call(s, 'screenshot', { tab }, () => shoot(input.detail === 'high' ? 1600 : 1024));
      if (save) writeFileSync(save, Buffer.from((input.detail === 'high' ? img : await shoot(1600)).data, 'base64'));
      frame(tab, img.data);
      const note = [save && `saved to ${save}`, !input.full && !input.ref && pictureScale(img)].filter(Boolean).join('\n');
      return { image: img, note: note || undefined };
    }),

  find: agentProc.meta({ description: 'Find elements by visible text, accessible name, role or CSS selector. Returns refs for act.', untrusted: true })
    .input(z.object({ ...TabArg, query: z.string(), role: z.string().optional().describe('button, link, textbox, checkbox…'), limit: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const m = await call(s, 'find', { tab, query: input.query }, () => b.client.page.find.query({ ...input, tab }));
      return m.length ? m.map((x: any) => `${x.ref}  ${x.what}${x.text ? `  "${x.text}"` : ''}`).join('\n') : 'nothing matched';
    }),

  act: agentProc.meta({ description: `Do things in the page, in order: click, hover, move, type, press, select, check, fill, clear, focus, scroll, drag, upload, wait. Target an element by ref (from snapshot/find: "e12", or "f3:e7" in a frame), selector (CSS, first match), text (visible text or accessible name; exact first, then contains) or x+y (viewport CSS pixels, for canvas and maps). force acts even if it looks covered or disabled; trusted uses the real mouse and keyboard (Firefox/Zen; Chrome's input always counts as real). Stops at the first failure.
Payments, card/bank details, passwords, OTPs, CAPTCHAs and buy/pay/transfer/delete-account buttons are never done by you: the user is notified, does it themselves, and you get the result (gate=handoff-done). Send/publish/delete need the user's Allow first.`, untrusted: true })
    .input(z.object({ ...TabArg, steps: z.array(Step).min(1), why: z.string().optional().describe("What the user asked for, in their words (shown when a step needs them)"), snapshot: z.boolean().optional().describe('Return a fresh snapshot after') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      if (input.why) s.why = input.why;
      const steps = await onceOnly(b, tab, input.steps);
      const r = await inTurn(tab, () => call(s, 'act', { tab, steps: input.steps.map((x) => x.do).join(',') }, (signal) =>
        b.client.page.act.mutate({ tab, session: s.id, why: input.why, steps }, { signal }), actLimit(input.steps as never)));
      if (recorder.current?.tab === tab) void b.client.page.screenshot.query({ tab, format: 'jpeg', quality: 75, maxWidth: 1280 }).then((i) => frame(tab, i.data)).catch(() => {});
      const lines = r.results.map((x: any, i: number) => `${i + 1}. ${x.do}: ${x.ok ? 'ok' : 'FAILED'}${x.gate ? ` [${x.gate}]` : ''}${x.note ? ' — ' + x.note : ''}${x.error ? ' — ' + x.error : ''}`);
      if (r.results.length < input.steps.length) lines.push(`(${input.steps.length - r.results.length} step(s) not run)`);
      for (const d of r.dialogs ?? []) lines.push(`dialog: ${d.kind} "${d.message}" → ${d.answer}`);
      lines.push(`now: ${r.title} — ${r.url}${r.status === 'loading' ? ' (loading)' : ''}`);
      if (input.snapshot) lines.push('', (await b.client.page.snapshot.query({ tab, viewport: true })).text);
      return lines.join('\n');
    }),

  dialog: agentProc.meta({ description: "Set how the page's next alert/confirm/prompt is answered (they're answered automatically so they never freeze the page: confirm/prompt default to Cancel). Then repeat the step that opened it." })
    .input(z.object({ ...TabArg, accept: z.boolean(), text: z.string().optional().describe('Text for a prompt()') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      await b.client.page.dialog.mutate({ tab, accept: input.accept, text: input.text });
      const seen = await b.client.page.dialogs.query({ tab });
      return `the next dialog will be answered ${input.accept ? 'OK' : 'Cancel'}${seen.length ? `\nrecent: ${seen.slice(-3).map((d: any) => `${d.kind} "${d.message}" → ${d.answer}`).join('; ')}` : ''}`;
    }),

  eval_js: agentProc.meta({ description: "Run JavaScript in the page and get the JSON result (asks the user first unless they allowed it for the site). On Chrome it runs in the page; on Firefox/Zen in the content script (page globals through window.wrappedJSObject).", untrusted: true })
    .input(z.object({ ...TabArg, code: z.string(), why: z.string().describe('Why, in the user\'s words') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const info = await b.client.tabs.get.query({ tab });
      await approve(s, b, tab, 'Run JavaScript in this page', short(input.code), input.why, 'eval');
      const r = await call(s, 'eval_js', { tab, code: input.code.slice(0, 200), ...(input.code.length > 200 ? { chars: input.code.length, sha256: createHash('sha256').update(input.code).digest('hex') } : {}) }, () => b.client.page.eval.mutate({ tab, code: input.code }));
      return JSON.stringify(r.value, null, 2) ?? 'undefined';
    }),

  console_read: agentProc.meta({ description: "The page's console messages and errors (captured from the start of each page).", untrusted: true })
    .input(z.object({ ...TabArg, pattern: z.string().optional().describe('Regex filter'), onlyErrors: z.boolean().optional(), limit: z.number().optional(), clear: z.boolean().optional() }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const list = await b.client.page.console.query({ ...input, tab });
      return list.map((c: any) => `[${c.level}] ${c.text}`).join('\n') || 'no console messages';
    }),

  network_read: agentProc.meta({ description: 'Requests the page made since it loaded: method, URL, status, type, time.', untrusted: true })
    .input(z.object({ ...TabArg, pattern: z.string().optional().describe('Regex on the URL'), onlyErrors: z.boolean().optional(), limit: z.number().optional(), clear: z.boolean().optional() }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const list = await b.client.page.network.query({ ...input, tab });
      return list.map((n: any) => `${n.method} ${n.status ?? (n.error ? 'ERR' : '…')} ${n.type} ${n.url}${n.error ? ` (${n.error})` : ''}${n.ms !== undefined ? ` ${n.ms}ms` : ''}`).join('\n') || 'no requests';
    }),

  network_rules: agentProc.meta({ description: 'Testing a site: block requests, redirect them, or answer them with a made-up response, in your current tab only (never the user\'s). match is a URL substring or /regex/. Rules last until cleared or the tab closes; reload the page to see them apply to its first requests.' })
    .input(z.object({ ...TabArg, action: z.enum(['list', 'add', 'clear']),
      rule: z.object({ match: z.string(), type: z.enum(['block', 'redirect', 'mock']), to: z.string().optional().describe('redirect: the new URL'),
        body: z.string().optional().describe('mock: the response body'), status: z.number().optional().describe('mock: HTTP status (Chrome)'), contentType: z.string().optional() }).optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      if (input.action === 'add' && !input.rule) throw new TRPCError({ code: 'BAD_REQUEST', message: 'add needs a rule' });
      // A made-up answer can be a script, and then runs as the page's own: the site's rule for eval_js holds for it, and
      // where such rules exist at all it stays on the site it was allowed for.
      let on: string | undefined;
      if (input.action === 'add' && input.rule!.type !== 'block') {
        await approve(s, b, tab, 'Answer this site\'s requests with something else', `${input.rule!.type} ${input.rule!.match}: ${short(input.rule!.to ?? input.rule!.body ?? '')}`, undefined, 'eval');
        if (scriptsLimited()) {
          on = new URL((await b.client.tabs.get.query({ tab })).url).hostname;
          if (!on || olderThan(b.hello.extension, '0.1.15')) throw fail('PRECONDITION_FAILED', on ? 'the browser extension is too old for this where scripts are limited; update it' : 'open the site first');
        }
      }
      const list = await call(s, 'network_rules', { tab, action: input.action }, () => b.client.page.netRules.mutate({ tab, add: input.action === 'add' ? [{ ...input.rule!, on }] : undefined, clear: input.action === 'clear' }));
      return list.length ? list.map((r: any) => `${r.id}. ${r.type} ${r.match}${r.to ? ' → ' + r.to : ''}${r.body !== undefined ? ` (body ${r.body.length} chars)` : ''} · ${r.hits} hit(s)`).join('\n') : 'no rules';
    }),

  wait_for: agentProc.meta({ description: 'Wait for text, an element (ref/selector), its disappearance, a URL, the network going quiet, or a download.' })
    .input(z.object({ ...TabArg, text: z.string().optional(), selector: z.string().optional(), ref: z.string().optional(), gone: z.boolean().optional(),
      url: z.string().optional(), networkIdle: z.boolean().optional(), download: z.boolean().optional(), timeout: z.number().optional().describe('ms, default 15000') }))
    .query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const timeout = input.timeout ?? 15000;
      if (!input.text?.trim() && !input.selector && !input.ref && !input.url && !input.networkIdle && !input.download) throw fail('BAD_REQUEST', 'say what to wait for: text, selector, ref, url, networkIdle or download');
      return call(s, 'wait_for', { tab }, async () => {
        if (input.download) { const d = await b.client.downloads.wait.query({ since: Date.now() - 2000, timeout }); return `download ${d.state}: ${d.filename}`; }
        if (input.networkIdle) return (await b.client.page.networkIdle.query({ tab, timeout })) ? 'network is quiet' : 'network still busy';
        if (input.url) {
          const end = Date.now() + timeout;
          while (Date.now() < end) { const i = await b.client.tabs.get.query({ tab }); if (i.url.includes(input.url) && i.status === 'complete') return `at ${i.url}`; await new Promise((r) => setTimeout(r, 200)); }
          throw new TRPCError({ code: 'TIMEOUT', message: `URL never contained ${input.url}` });
        }
        const ok = await b.client.page.wait.query({ tab, text: input.text, selector: input.selector, ref: input.ref, gone: input.gone, timeout });
        if (!ok) throw new TRPCError({ code: 'TIMEOUT', message: 'timed out' });
        return input.gone ? 'gone' : 'there';
      }, LIMIT_MS + timeout);
    }),

  downloads: agentProc.meta({ description: 'Downloads: list recent ones, start one from a URL, wait for one to finish, or read a finished file.', untrusted: true })
    .input(z.object({ action: z.enum(['list', 'start', 'wait', 'read']), url: z.string().optional(), id: z.number().optional(), path: z.string().optional(), timeout: z.number().optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      const fmt = (d: any) => `${d.id} ${d.state} ${d.filename || d.url} ${d.bytes ?? ''}${d.error ? ' ' + d.error : ''}`;
      if (input.action === 'list') return (await b.client.downloads.list.query({ limit: 20 })).map(fmt).join('\n') || 'no downloads';
      if (input.action === 'start') { if (!input.url) throw new TRPCError({ code: 'BAD_REQUEST', message: 'url needed' }); const r = await b.client.downloads.start.mutate({ url: input.url }); return `started download ${r.id}`; }
      if (input.action === 'wait') return fmt(await b.client.downloads.wait.query({ id: input.id, timeout: input.timeout ?? 60000 }));
      let path = input.path && here(s, input.path);
      if (!path) { const [d] = await b.client.downloads.list.query({ limit: 1 }); path = input.id ? (await b.client.downloads.list.query({ limit: 50 })).find((x: any) => x.id === input.id)?.filename : d?.filename; }
      if (!path) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such download' });
      const st = statSync(path);
      const mime = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
      if (mime.startsWith('text/') || mime === 'application/json') return `${path} (${st.size} bytes)\n\n` + readFileSync(path, 'utf8').slice(0, 200000);
      if (mime === 'application/pdf') { try { const { stdout } = await run('pdftotext', ['-layout', path, '-'], { maxBuffer: 20e6 }); return `${path} (PDF, ${st.size} bytes)\n\n${stdout.slice(0, 200000)}`; } catch { /* no pdftotext */ } }
      return `${path} (${mime}, ${st.size} bytes); binary, not shown`;
    }),

  page_pdf: agentProc.meta({ description: 'Save the page as a PDF; returns the path.' }).input(z.object({ ...TabArg, path: z.string().optional() })).mutation(async ({ ctx, input }) => {
    const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
    const info = await b.client.tabs.get.query({ tab });
    const name = (info.title || 'page').replace(/[^\w.-]+/g, '-').slice(0, 60) + '.pdf';
    const r = await b.client.page.pdf.mutate({ tab, name });
    if ('data' in r && r.data) {
      const path = input.path ? here(s, input.path) : join(paths.downloads, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, Buffer.from(r.data, 'base64'));
      return `saved ${path}`;
    }
    return `Firefox/Zen show a save dialog for PDFs: ${(r as any).status}`;
  }),

  window: agentProc.meta({ description: 'Browser windows: list, open a new one (optionally private), resize, maximize, fullscreen.' })
    .input(z.object({ action: z.enum(['list', 'create', 'resize', 'state']), url: z.string().optional(), incognito: z.boolean().optional(), width: z.number().optional(), height: z.number().optional(), state: z.enum(['normal', 'minimized', 'maximized', 'fullscreen']).optional(), ...TabArg }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      if (input.action === 'list') return (await b.client.windows.list.query()).map((w: any) => `${w.id}${w.focused ? '*' : ''} ${w.width}x${w.height} ${w.state}${w.incognito ? ' private' : ''}`).join('\n');
      if (input.action === 'create') {
        const w = await b.client.windows.create.mutate({ url: fullUrl(input.url), incognito: input.incognito, width: input.width, height: input.height });
        if (w.tab !== undefined) { s.tabs.add(w.tab); current(s, w.tab); await b.client.tabs.claim.mutate({ tab: w.tab, session: s.id }); }
        return `window ${w.id} with tab ${w.tab}`;
      }
      const { tab } = await tabFor(s, input.tab);
      const info = await b.client.tabs.get.query({ tab });
      const w = await b.client.windows.update.mutate({ windowId: info.windowId, width: input.width, height: input.height, state: input.action === 'state' ? input.state : input.width ? 'normal' : undefined });
      return `window ${w.id}: ${w.width}x${w.height} ${w.state}`;
    }),

  clipboard: agentProc.meta({ description: "The system clipboard: set it, or read it (asks the user first)." })
    .input(z.object({ action: z.enum(['get', 'set']), text: z.string().optional(), why: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx);
      if (input.action === 'set') {
        await new Promise<void>((res, rej) => { const c = spawn('wl-copy', [], { stdio: ['pipe', 'ignore', 'ignore'] }); c.on('error', rej); c.stdin.on('error', () => {}); c.on('close', (code) => (code ? rej(new Error(`the clipboard wasn't set (wl-copy ended with ${code}; is there a desktop?)`)) : res())); c.stdin.end(input.text ?? ''); });
        log({ session: s.id, tool: 'clipboard', action: 'set' });
        return 'copied';
      }
      const { b, tab } = await tabFor(s);
      await approve(s, b, tab, 'Read your clipboard', '', input.why);
      const { stdout } = await run('wl-paste', ['--no-newline']).catch(() => ({ stdout: '' }));
      return stdout;
    }),

  bookmarks: agentProc.meta({ description: 'Search bookmarks (or list recent ones), or add one.', untrusted: true })
    .input(z.object({ query: z.string().optional(), add: z.object({ title: z.string(), url: z.string() }).optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      return (await b.client.data.bookmarks.mutate(input)).map((x: any) => `${x.title} — ${x.url}`).join('\n') || 'none';
    }),

  history: agentProc.meta({ description: 'Search browsing history.', untrusted: true })
    .input(z.object({ query: z.string().optional(), days: z.number().optional(), limit: z.number().optional() })).query(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const b = await browserFor(s);
      return (await b.client.data.history.query(input)).map((h: any) => `${new Date(h.lastVisit).toISOString().slice(0, 16)} ${h.title} — ${h.url}`).join('\n') || 'none';
    }),

  cookies: agentProc.meta({ description: "Read a site's cookies (asks the user first unless allowed for the site).", untrusted: true })
    .input(z.object({ url: z.string(), why: z.string() })).mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s);
      // The rule that counts is the one for the site the cookies belong to, not for the tab it's asked from.
      await approve(s, b, tab, `Read cookies of ${input.url}`, '', input.why, 'cookies', input.url);
      return JSON.stringify(await b.client.data.cookies.query({ url: input.url }), null, 1);
    }),

  record: agentProc.meta({ description: 'Record what happens in the current tab (pointer and captions included) as a GIF or WebM: start, then stop (returns the file path; the user gets a notification to open it).' })
    .input(z.object({ action: z.enum(['start', 'stop']), format: z.enum(['gif', 'webm']).optional(), path: z.string().optional(), ...TabArg }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      if (input.action === 'start') { startRecording(b, tab, input.format ?? 'gif'); return 'recording (two frames a second, and one after every act)'; }
      try { const r = await stopRecording(input.path && here(s, input.path)); return `saved ${r.path} (${r.frames} frames)`; }
      catch (e) { throw new TRPCError({ code: 'PRECONDITION_FAILED', message: (e as Error).message }); }
    }),

  handoff: agentProc.meta({ description: "Hand a step to the user and wait: logging in, a CAPTCHA, a 2FA code, a payment, anything only they should do. They're notified at once, do it in the tab, press Done; you get done / declined / timeout." })
    .input(z.object({ ...TabArg, task: z.string().describe('What the user should do, short: "Log in to your bank"'),
      steps: z.array(z.string()).optional().describe('The steps, in order, shown numbered with a picture each: ["Press Buy Now", "Log in with your phone number and OTP", "At the address step, press Done here"]'),
      ref: z.string().optional().describe('Snapshot ref of the element to press or fill (not one inside a frame): it is ringed on the page, with an arrow from the card'),
      why: z.string().optional(), timeoutMinutes: z.number().positive().max(1440).optional() }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      const info = await b.client.tabs.get.query({ tab });
      if (input.why) s.why = input.why;
      const o = await call(s, 'handoff', { tab, task: input.task }, () => openGate({ kind: 'handoff', session: s.id, browserId: b.id, tab, url: info.url, title: input.task, why: input.why, steps: input.steps, ring: input.ref },
        input.timeoutMinutes ? input.timeoutMinutes * 60000 : undefined), 0);
      const after = await b.client.tabs.get.query({ tab }).catch(() => info);
      return `${o === 'handoff-done' ? 'done' : o === 'handoff-declined' ? 'declined: stop and ask the user' : o}; now at ${after.title} — ${after.url}`;
    }),

  os_input: agentProc.meta({ description: "Use the real mouse and keyboard on the browser window (asks the user first): for the browser's own menus, address bar, permission prompts, file pickers, or pages that ignore normal input. x/y are viewport pixels unless relative is 'window' or 'screen'." })
    .input(z.object({ ...TabArg, why: z.string(), steps: z.array(z.object({
      do: z.enum(['click', 'move', 'drag', 'key', 'type', 'wheel']), x: z.number().optional(), y: z.number().optional(), x2: z.number().optional(), y2: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(), count: z.number().optional(), keys: z.string().optional().describe('e.g. "Control+l", "Return"'), text: z.string().optional(),
      direction: z.enum(['up', 'down']).optional(), relative: z.enum(['viewport', 'window', 'screen']).optional(),
    })).min(1) }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx); const { b, tab } = await tabFor(s, input.tab);
      await approve(s, b, tab, 'Use your mouse and keyboard', input.steps.map((x) => x.do + (x.keys ? ` ${x.keys}` : x.text ? ` "${x.text.slice(0, 30)}"` : x.x !== undefined ? ` ${x.x},${x.y}` : '')).join(', '), input.why);
      const out: string[] = [];
      await inTurn(tab, async () => { for (const st of input.steps) out.push(await call(s, 'os_input', { tab, do: st.do }, () => osAct(b.id, tab, { ...st, action: st.do, agent: { session: s.id, why: input.why } }), LIMIT_MS + typingMs(st.text, true))); });
      return out.join('\n');
    }),

  site_notes: agentProc.meta({ description: "Notes per site from earlier runs: how a flow worked there (which button, which editor, what to avoid). navigate shows them; read them before a task on a site, and add one short note after finishing a flow that took figuring out (steps and control names, no personal data)." })
    .input(z.object({ site: z.string().optional().describe('Host or URL; defaults to the current tab'), add: z.string().optional().describe('A short recipe to remember'), remove: z.number().optional().describe('Number of a note to delete') }))
    .mutation(async ({ ctx, input }) => {
      const s = sessionFor(ctx);
      let site = input.site;
      if (!site) { const { b, tab } = await tabFor(s, undefined, false); site = (await b.client.tabs.get.query({ tab })).url; }
      if (input.add) addNote(site, input.add);
      if (input.remove !== undefined) { const n = readNotes(site); if (!Number.isInteger(input.remove) || input.remove < 1 || input.remove > n.length) throw fail('BAD_REQUEST', `there is no note ${input.remove} (${n.length} here)`); n.splice(input.remove - 1, 1); writeNotes(site, n); }
      return formatNotes(site).trim() || `no notes for ${siteKey(site)} yet`;
    }),

  log: agentProc.meta({ description: "This session's recent actions (or everyone's with all=true)." })
    .input(z.object({ limit: z.number().optional(), all: z.boolean().optional() })).query(({ ctx, input }) => {
      const s = sessionFor(ctx);
      return readLog(input.limit ?? 30, input.all ? undefined : s.id).map((e) => JSON.stringify(e)).join('\n');
    }),
});

export type AgentRouter = typeof agentRouter;

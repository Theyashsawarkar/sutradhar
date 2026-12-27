// hubRouter: what a browser's extension may ask the daemon. Served by the
// daemon; the extension is the client (its calls are prefixed "hub.").

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { handoffSteps, onlyTheSite } from './steps.ts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { Hello } from '../../protocol/src/schemas.ts';
import { loadConfig, needsApproval, riskConfig, saveConfig } from './config.ts';
import { openGate, settle, settleFor } from './gates.ts';
import * as os from './osinput.ts';
import { D, log, readLog, sweepTabs } from './state.ts';
import { browserProc, t } from './trpc.ts';
import { nameFor } from './names.ts';
import { within } from './scope.ts';
import { dropRun, forgetTab, runOfTab } from './tabs.ts';
import { stopHolds, handback, pause, resume, stopAll, takeover } from './control.ts';
import { recorder, startRecording, stopRecording, workingTab } from './record.ts';
import type { BrowserRouter, PageGeometry } from '../../../extension/src/background/router.ts';
import type { TRPCClient } from '@trpc/client';

export const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.zip': 'application/zip', '.doc': 'application/msword', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Set by daemon.ts: the browser-side client of the connection a call came in on. */
export const clients = new Map<number, { client: TRPCClient<BrowserRouter>; cancelAll: (reason: string) => void }>();

export const hubRouter = t.router({
  hello: browserProc.input(Hello).mutation(({ input, ctx }) => {
    if (ctx.conn.role === 'agent') throw new TRPCError({ code: 'FORBIDDEN', message: 'an agent connection cannot become a browser' });
    // Zen tells extensions it is Firefox; the host saw the real executable.
    if (ctx.conn.exe && /zen/i.test(ctx.conn.exe) && input.kind !== 'zen') input = { ...input, kind: 'zen', name: 'Zen' };
    const id = nameFor(input.profile, input.kind, [...D.browsers.values()].filter((b) => b.hello.profile !== input.profile).map((b) => b.id));
    const { client, cancelAll } = clients.get(ctx.conn.id)!;
    ctx.conn.role = 'browser';
    // Chrome runs every profile in one process, and each has its own tabs and accounts.
    const run = ctx.conn.browserId ? ctx.conn.run! : (ctx.conn.run = `${ctx.conn.run ?? `conn-${ctx.conn.id}`}/${input.profile}`);
    ctx.conn.browserId = id;
    // Another run than before: the browser numbered its tabs anew, so what we knew of them is void.
    const before = D.browsers.get(id)?.run ?? D.gone.get(id)?.run;
    if (before !== undefined && before !== run) {
      const dead = new Set(dropRun(before));
      for (const s of D.sessions.values()) { for (const x of [...s.tabs]) if (dead.has(x)) { s.tabs.delete(x); s.lent.delete(x); } if (s.tab !== undefined && dead.has(s.tab)) { s.tab = undefined; s.lost = input.name; } }
    }
    D.gone.delete(id);
    D.browsers.set(id, { id, hello: input, client, cancelAll, connectedAt: Date.now(), run, events: [] });
    log({ browser: id, event: 'connected', name: input.name, version: input.version, run });
    const cfg = loadConfig();
    // Both ways: an extension still paused from before this daemon started would wait for a hand-back nobody can give.
    void client.ui.paused.mutate({ paused: takeover.paused }).catch(() => {});
    // A card nobody waits on any more (the link dropped while it was up) would keep its tab blocked.
    void client.ui.clearCards.mutate({ open: [...D.gates.keys()] }).catch(() => {});
    // The same browser, its extension updated or restarted: tell it again whose tabs are whose (it only finds those in its group).
    for (const s of D.sessions.values()) for (const tab of s.tabs) if (runOfTab(tab) === run) void client.tabs.claim.mutate({ tab, session: s.id, lent: s.lent.has(tab) }).catch(() => {});
    // Tabs left by agents that ended while this browser was away (or before a daemon restart) go now.
    setTimeout(sweepTabs, 0);
    return { browserId: id, risk: riskConfig(), osInput: cfg.os_input.enabled, autoRetry: cfg.os_input.auto_retry };
  }),

  event: browserProc.input(z.object({ kind: z.string(), tab: z.number().optional(), data: z.any() })).mutation(({ input, ctx }) => {
    const b = D.browsers.get(ctx.conn.browserId!);
    if (!b) return false;
    b.events.push({ time: Date.now(), ...input });
    if (b.events.length > 300) b.events.shift();
    // Popups and new tabs opened from an agent's tab belong to that agent.
    if (input.kind === 'tab-created' && input.data?.owner) {
      const s = D.sessions.get(input.data.owner);
      if (s && input.tab !== undefined) s.tabs.add(input.tab);
    }
    if (input.kind === 'tab-removed' && input.tab !== undefined) {
      settleFor({ tab: input.tab });
      if (recorder.current?.tab === input.tab) clearInterval(recorder.current.timer);   // no more frames; what there is stays for Stop to save
      for (const s of D.sessions.values()) { s.tabs.delete(input.tab); s.lent.delete(input.tab); if (s.tab === input.tab) s.tab = undefined; }
      forgetTab(input.tab);
    }
    return true;
  }),

  /** A step the page judged risky: wait for the user. */
  gate: browserProc.input(z.object({
    tab: z.number(), session: z.string(), url: z.string(), kind: z.enum(['handoff', 'approve']),
    reason: z.string(), what: z.string().optional(), step: z.string(), why: z.string().optional(),
    frame: z.number().optional(),
  })).mutation(async ({ input, ctx, signal }) => {
    if (input.kind === 'approve') {
      const rule = needsApproval(input.url, 'approve');
      if (rule === 'allow') return 'approved' as const;
      if (rule === 'deny') return 'denied' as const;
    }
    const title = input.kind === 'handoff' ? handoffTitle(input.reason, input.step) : `${input.step === 'click' ? 'Click' : input.step} ${input.what ?? ''}`.trim();
    const steps = input.kind === 'handoff' ? handoffSteps(input.reason, input.step, input.what) : undefined;
    // The overlay lives in the top frame, so only a top-frame element can be ringed.
    return openGate({ kind: input.kind, session: input.session, browserId: ctx.conn.browserId!, tab: input.tab, url: input.url, title, what: input.what, reason: input.reason, why: input.why,
      steps, ring: input.frame === 0 ? 'step' : undefined, inAct: true }, undefined, signal);
  }),

  /** The user's answer from the overlay card or the extension's panel. */
  resolve: browserProc.input(z.object({ id: z.string(), outcome: z.enum(['done', 'declined', 'approved', 'denied']) })).mutation(({ input }) => {
    const map = { done: 'handoff-done', declined: 'handoff-declined', approved: 'approved', denied: 'denied' } as const;
    return settle(input.id, map[input.outcome]);
  }),

  stop: browserProc.mutation(() => stopAll('the stop button in the browser')),
  pause: browserProc.mutation(() => pause('the pause button in the browser')),
  record: browserProc.mutation(async () => {
    if (recorder.current) return { recording: false, path: (await stopRecording()).path };
    const w = await workingTab();
    if (!w) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'sutradhar has no tab to record' });
    startRecording(w.b, w.tab);
    return { recording: true };
  }),
  handback: browserProc.mutation(() => handback('the hand back button in the browser')),
  resume: browserProc.mutation(() => resume()),

  state: browserProc.query(() => ({
    paused: takeover.paused,
    stopped: stopHolds(),
    recording: !!recorder.current,
    sessions: [...D.sessions.values()].map((s) => ({ id: s.id, name: s.name, browser: s.browserId, tabs: [...s.tabs], stopped: s.stopped, started: s.started })),
    gates: [...D.gates.values()].map(({ resolve: _r, ...g }) => g),
    browsers: [...D.browsers.values()].map((b) => ({ id: b.id, name: b.hello.name, version: b.hello.version })),
    log: readLog(30),
    config: loadConfig(),
  })),

  policySet: browserProc.input(z.object({ site: z.string(), rule: z.record(z.string(), z.enum(['allow', 'ask', 'deny'])) })).mutation(({ input }) => {
    const c = loadConfig();
    c.sites[input.site] = { ...(c.sites[input.site] ?? {}), ...input.rule };
    saveConfig(c);
    return c.sites[input.site];
  }),

  /** Files for an upload step: read here, sent to the page as bytes. */
  readFiles: browserProc.input(z.object({ paths: z.array(z.string()) })).query(({ input }) => {
    return input.paths.map((p) => {
      if (!p.startsWith('/')) throw new TRPCError({ code: 'BAD_REQUEST', message: `use an absolute path: ${p}` });
      const st = statSync(p);
      if (!st.isFile()) throw new TRPCError({ code: 'BAD_REQUEST', message: `not a file: ${p}` });
      if (st.size > 100 * 1024 * 1024) throw new TRPCError({ code: 'BAD_REQUEST', message: `${p} is over 100 MB` });
      return { name: basename(p), mime: MIME[extname(p).toLowerCase()] ?? 'application/octet-stream', b64: readFileSync(p).toString('base64') };
    });
  }),

  /** Is this tab's browser window the focused window right now (asked of sway)? */
  osFocused: browserProc.input(z.object({ tab: z.number() })).query(async ({ input, ctx }) => {
    if (!loadConfig().os_input.enabled) return false;
    const b = D.browsers.get(ctx.conn.browserId!)!;
    try {
      const g = await b.client.page.geometry.query({ tab: input.tab });
      if (!g.active) return false;
      const w = await os.findWindow(b.hello.kind, g.tabTitle, g.windowFocused);
      return await os.isFocused(w as never);
    } catch { return false; }
  }),

  /** Real mouse/keyboard for a page step (Firefox/Zen trusted input). */
  osInput: browserProc.input(z.object({
    tab: z.number(), action: z.enum(['click', 'move', 'drag', 'key', 'type', 'focus', 'wheel']),
    x: z.number().optional(), y: z.number().optional(), x2: z.number().optional(), y2: z.number().optional(),
    button: z.string().optional(), count: z.number().optional(), modifiers: z.array(z.string()).optional(),
    keys: z.string().optional(), text: z.string().optional(), direction: z.enum(['up', 'down']).optional(),
  })).mutation(async ({ input, ctx }) => {
    if (!loadConfig().os_input.enabled) throw new TRPCError({ code: 'FORBIDDEN', message: 'OS input is turned off in config.toml' });
    const b = D.browsers.get(ctx.conn.browserId!)!;
    return within(ctx.conn, () => osAct(b.id, input.tab, { ...input, noFocus: true }));
  }),
});

export type HubRouter = typeof hubRouter;

function handoffTitle(reason: string, step: string) {
  if (onlyTheSite(reason)) return step === 'click' ? 'Press this yourself: it’s a payment company’s site' : `Do this ${step} yourself: it’s a payment company’s site`;
  if (/password|card|one-time|otp/i.test(reason)) return 'Fill in this field yourself';
  if (/payment|bank|money|buys|order/i.test(reason)) return 'Complete the payment yourself';
  if (/captcha/i.test(reason)) return 'Solve the CAPTCHA';
  if (/account/i.test(reason)) return 'Confirm this account change yourself';
  return `Do this ${step} yourself`;
}

/** One OS-level action in a tab's window; coordinates are the page's viewport pixels. */
export async function osAct(browserId: string, tab: number, a: { /** From the os_input tool: whose, for the page's own check (a page step has passed it already). */ agent?: { session: string; why?: string }; noFocus?: boolean; action: string; x?: number; y?: number; x2?: number; y2?: number; button?: string; count?: number; keys?: string; text?: string; direction?: 'up' | 'down'; relative?: 'viewport' | 'window' | 'screen' }): Promise<string> {
  const b = D.browsers.get(browserId);
  if (!b) throw new TRPCError({ code: 'NOT_FOUND', message: `browser ${browserId} is not connected` });
  // Keys for the browser's own dialog (a file picker it opened) go to that dialog.
  if ((a.action === 'key' || a.action === 'type') && (await os.browserDialogFocused(b.hello.kind).catch(() => null))) {
    if (a.action === 'key') { await os.keys(a.keys ?? ''); return `pressed ${a.keys} in the browser's dialog`; }
    await os.typeText(a.text ?? ''); return `typed ${a.text?.length ?? 0} characters into the browser's dialog`;
  }
  const g: PageGeometry | null = await b.client.page.geometry.query({ tab }).catch(() => null);
  // Agents work in background tabs: there the mouse and keys would land in the user's tab in front. (Asked of the
  // browser, not of the page: some pages can't be read.)
  const it = await b.client.tabs.get.query({ tab }).catch(() => null);
  if (!it?.active) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'this tab is not in front, so real input would land in the tab that is; bring it forward with tab_focus first (only if the user is fine with that)' });
  // The user's own card is theirs to press.
  if ([...D.gates.values()].some((x) => x.tab === tab)) throw new TRPCError({ code: 'FORBIDDEN', message: 'sutradhar is waiting for the user in this tab' });
  const title = g?.tabTitle ?? '';
  // Page steps never take the screen: they only act if the browser already has focus.
  const w = a.noFocus ? await os.findWindow(b.hello.kind, title, g?.windowFocused) : await os.focusWindow(b.hello.kind, title);
  // Never type or click into another window: the browser must really have focus now.
  if (!(await os.isFocused(w as never))) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'the browser window is not in front; real input would land in another window' });
  const scale = await os.outputScale(w as never);
  const at = (x?: number, y?: number): { x: number; y: number } => {
    if (x === undefined || y === undefined) throw new TRPCError({ code: 'BAD_REQUEST', message: 'x and y are needed' });
    const r = (w as any).rect;
    if (a.relative === 'screen') {
      if (x < r.x || y < r.y || x >= r.x + r.width || y >= r.y + r.height) throw new TRPCError({ code: 'FORBIDDEN', message: 'that point is outside the browser window' });
      return { x, y };
    }
    if (!g) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'cannot read the page geometry; use relative="screen" or "window"' });
    const p = os.toScreen(w as never, g as never, x, y, a.relative === 'window' ? 'window' : 'viewport', scale);
    if (process.env.SUTRADHAR_DEBUG) console.error('osinput', JSON.stringify({ x, y, p, g, rect: (w as any).rect, window_rect: (w as any).window_rect, app: (w as any).app_id, name: (w as any).name }));
    return p;
  };
  // What it would press in the page is judged there, as for every other step: pay buttons and passwords are the user's.
  const clear = async (p?: { x: number; y: number }, text = a.text) => {
    if (!a.agent) return;
    let at = {};
    if (p) {
      if (!g) {   // unread: fine for the browser's own pages, where no script runs and nobody pays
        if (/^(https?|file):/.test(it.url) && !/^https:\/\/(addons\.mozilla\.org|chromewebstore\.google\.com|chrome\.google\.com\/webstore)\//.test(it.url)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: "can't read the page to see what is there: it is still loading, or the browser closes this site to extensions (then the step is the user's, see handoff)" });
        return;
      }
      const o = os.toScreen(w as never, g as never, 0, 0, 'viewport', scale), f = (g.dpr || 1) / (scale || 1);
      const v = { x: (p.x - o.x) / f, y: (p.y - o.y) / f };
      if (v.x < 0 || v.y < 0 || v.x >= g.innerWidth || v.y >= g.innerHeight) return;   // the browser's own menus and bars
      at = v;
    }
    const no = await b.client.page.clearInput.mutate({ tab, session: a.agent.session, why: a.agent.why, action: a.action, count: a.count, keys: a.keys, text, ...at })
      .catch((e: Error) => { if (/No procedure found/i.test(e.message)) return null; throw e; });   // an extension before 0.1.15
    if (no) throw new TRPCError({ code: 'FORBIDDEN', message: no });
    if (!(await os.isFocused(w as never))) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'the browser window is not in front any more' });
  };
  switch (a.action) {
    case 'focus': return 'focused';
    case 'move': { const p = at(a.x, a.y); await os.pointer(p); return `pointer at ${p.x},${p.y}`; }
    case 'click': { const p = at(a.x, a.y); await clear(p); await os.click(p, a.button ?? 'left', a.count ?? 1); return `clicked at ${p.x},${p.y}`; }
    case 'drag': { const p = at(a.x, a.y), q = at(a.x2, a.y2); await clear(p); await os.drag(p, q); return 'dragged'; }
    case 'wheel': { const p = at(a.x, a.y); await os.wheel(p, a.direction ?? 'down', a.count ?? 3); return 'scrolled'; }
    case 'key': await clear(); await os.keys(a.keys ?? ''); return `pressed ${a.keys}`;
    // Tab moves on and Enter presses: each part is looked at where it lands.
    case 'type': for (const part of (a.text ?? '').match(/[^\t\r\n]+|[\t\r\n]/g) ?? []) { if (part !== '\t') await clear(undefined, part); await os.typeText(part); } return `typed ${a.text?.length ?? 0} characters`;
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: `unknown action ${a.action}` });
}

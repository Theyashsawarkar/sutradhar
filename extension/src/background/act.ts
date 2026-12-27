// Runs an agent's list of steps in one tab: find each element, check the
// step's risk (and stop for the user when it's theirs to do), then act with
// the best input the browser offers.

import type { Step, StepResult } from '../../../packages/protocol/src/schemas.ts';
import * as cdp from './cdp.ts';
import { content, ext, frames, hub, isGecko, S, sleep, splitRef, waitLoad } from './state.ts';

type Prepared = {
  ref: string; x: number; y: number; what: string; risk: { level: string; reason?: string; what?: string };
  editable: boolean; secret: boolean; tag: string; inputType?: string; checked?: boolean; draggable: boolean;
  disabled: boolean; covered?: string; rect: { x: number; y: number; width: number; height: number };
  href?: string; newTab?: boolean;
};

interface Located { frameId: number; target: any; p: Prepared; gx: number; gy: number }

export interface ActContext { tabId: number; session: string; why?: string; signal?: AbortSignal }

/** Where frame `frameId`'s viewport starts, in the tab's top viewport. */
async function frameOrigin(tabId: number, frameId: number): Promise<{ x: number; y: number } | null> {
  if (frameId === 0) return { x: 0, y: 0 };
  const all = await frames(tabId);
  const me = all.find((f) => f.frameId === frameId);
  if (!me) return null;
  const siblings = all.filter((f) => f.parentFrameId === me.parentFrameId).sort((a, b) => a.frameId - b.frameId);
  const parent = await frameOrigin(tabId, me.parentFrameId);
  if (!parent) return null;
  const off = await content<{ x: number; y: number } | null>(tabId, me.parentFrameId, 'frameOffset', { src: me.url, index: siblings.indexOf(me) }).catch(() => null);
  if (!off) return null;
  return { x: parent.x + off.x, y: parent.y + off.y };
}

/** The element at a top-page point that falls inside a child frame of `parent` (null: that frame can't be asked). */
async function intoFrame(ctx: ActContext, parent: number, at: { x: number; y: number }, kind: string, force?: boolean): Promise<Located | null> {
  for (const f of await frames(ctx.tabId)) {
    if (f.parentFrameId !== parent) continue;
    const o = await frameOrigin(ctx.tabId, f.frameId);
    if (!o) continue;
    const target = { x: at.x - o.x, y: at.y - o.y };
    const size = await content<{ innerWidth: number; innerHeight: number }>(ctx.tabId, f.frameId, 'geometry').catch(() => null);
    if (!size || target.x < 0 || target.y < 0 || target.x > size.innerWidth || target.y > size.innerHeight) continue;
    const p = await content<Prepared>(ctx.tabId, f.frameId, 'prepare', { target, kind, force }).catch(() => null);
    if (!p) continue;
    if (/^i?frame$/.test(p.tag)) { const deeper = await intoFrame(ctx, f.frameId, at, kind, force); if (deeper) return deeper; }
    return { frameId: f.frameId, target, p, gx: at.x, gy: at.y };
  }
  return null;
}

async function locate(ctx: ActContext, target: any, kind: string, force?: boolean): Promise<Located> {
  const t = { ...target };
  let order: number[];
  if (t.ref) { const s = splitRef(t.ref); order = [s.frameId]; t.ref = s.ref; }
  else if (t.x !== undefined && t.y !== undefined) order = [0];
  else order = (await frames(ctx.tabId)).map((f) => f.frameId).sort((a, b) => a - b);
  let firstErr: unknown;
  for (const frameId of order) {
    try {
      const p = await content<Prepared>(ctx.tabId, frameId, 'prepare', { target: t, kind, force });
      if (order.length === 1 && t.ref === undefined && /^i?frame$/.test(p.tag)) {
        // A point inside an embedded page: what's under it there is what counts, not the frame around it.
        const inner = await intoFrame(ctx, frameId, t, kind, force);
        if (inner) return inner;
      }
      const o = (await frameOrigin(ctx.tabId, frameId)) ?? { x: NaN, y: NaN };
      return { frameId, target: t, p, gx: p.x + o.x, gy: p.y + o.y };
    } catch (e) { firstErr ??= e; if (t.ref) break; }
  }
  // The main page's answer is the useful one, not an ad frame's "can't script this".
  throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
}

/** Stops for the user when the step is theirs (handoff) or needs a yes (approve). */
async function gate(ctx: ActContext, step: Step, loc: Located): Promise<StepResult | null> {
  const r = loc.p.risk;
  if (r.level === 'none') return null;
  const tab = await ext.tabs.get(ctx.tabId);
  const decision = await hub().gate.mutate({
    tab: ctx.tabId, session: ctx.session, url: tab.url ?? '', kind: r.level as 'handoff' | 'approve',
    reason: r.reason ?? '', what: r.what ?? loc.p.what, step: step.do, why: ctx.why,
    frame: loc.frameId,
  });
  // The agent ended, or Stop came, while the user was deciding: a late yes is nobody's.
  if (ctx.signal?.aborted) return { do: step.do, ok: false, gate: 'stopped', note: 'stopped' };
  if (decision === 'approved') return null;
  const notes: Record<string, string> = {
    'handoff-done': `the user did this step themselves (${r.reason}); take a new snapshot to see the result`,
    'handoff-declined': `the user declined to do this step (${r.reason}); stop this task and ask them`,
    denied: `the user denied this step (${r.reason})`,
    timeout: `the user didn't respond in time (${r.reason})`,
    stopped: 'the user pressed Stop',
  };
  return { do: step.do, ok: decision === 'handoff-done', gate: decision as StepResult['gate'], note: notes[decision] ?? decision };
}

/**
 * Finds a step's element and clears it with the user. They may take minutes, and the page moves on meanwhile: after
 * their yes it is found again, and must still be what they said yes to.
 */
async function cleared(ctx: ActContext, step: Step, target: any, kind: string, force?: boolean): Promise<{ loc: Located; stop?: StepResult }> {
  const loc = await locate(ctx, target, kind, force);
  const stop = await gate(ctx, step, loc);
  if (stop || loc.p.risk.level === 'none') return { loc, stop: stop ?? undefined };
  const now = await locate(ctx, target, kind, force);
  if (now.p.what !== loc.p.what || now.p.risk.level !== loc.p.risk.level) throw new Error(`the page changed while the user was asked: ${loc.p.what} is now ${now.p.what}; take a new snapshot`);
  return { loc: now };
}

/** Clears with the user what the keyboard would act on: a key needs no target, so what has the focus is judged. */
async function clearFocused(ctx: ActContext, step: Step): Promise<StepResult | null> {
  type Active = { iframe?: boolean; what: string; risk: Prepared['risk'] } | null;
  const ask = (frameId: number) => content<Active>(ctx.tabId, frameId, 'active').catch(() => null);
  let frameId = 0, a = await ask(0);
  if (a?.iframe) {
    a = null;
    for (const f of await frames(ctx.tabId)) {
      if (!f.frameId) continue;
      const x = await ask(f.frameId);
      if (x && !x.iframe && x.risk.level !== 'none') { a = x; frameId = f.frameId; break; }
    }
  }
  return a ? gate(ctx, step, { frameId, target: {}, p: a as unknown as Prepared, gx: NaN, gy: NaN }) : null;
}
/** Keys that move around or do nothing by themselves. */
const HARMLESS_KEY = /^(esc|escape|tab|arrow\w+|up|down|left|right|home|end|page_?up|page_?down|f\d+|shift|control|ctrl|alt|meta)$/i;

async function osInput(ctx: ActContext, action: object) {
  return hub().osInput.mutate({ tab: ctx.tabId, ...action } as never);
}

/** Real mouse/keyboard only when this tab is the one in front of a focused window: never over the user's work. */
async function canUseRealInput(ctx: ActContext) {
  if (!S.osInput) return false;
  const tab = await ext.tabs.get(ctx.tabId).catch(() => null);
  if (!tab?.active) return false;
  // Whether its window really has focus is asked of the compositor (the daemon does, and never steals it).
  return hub().osFocused.query({ tab: ctx.tabId }).catch(() => false);
}

/** Shows the visible pointer gliding to the element (and a ripple if it clicks). */
async function point(ctx: ActContext, loc: Located, click: boolean, label?: string) {
  if (Number.isNaN(loc.gx)) return;
  const dx = loc.gx - loc.p.x, dy = loc.gy - loc.p.y;
  const r = loc.p.rect;
  await cursorTo(ctx, loc.gx, loc.gy, { click, label, rect: { x: r.x + dx, y: r.y + dy, width: r.width, height: r.height } });
}

/** Moves the visible pointer; remembers where it is so the next page starts it there. */
export async function cursorTo(ctx: ActContext, x: number, y: number, opts: { click?: boolean; label?: string; rect?: object } = {}) {
  if (opts.label) S.activity.set(ctx.tabId, { label: opts.label, time: Date.now() });
  const away = !(await ext.tabs.get(ctx.tabId).catch(() => null))?.active;
  const at = await content<{ x: number; y: number } | null>(ctx.tabId, 0, 'cursor', { x, y, ...opts, away, from: S.cursors.get(ctx.tabId) }).catch(() => null);
  if (at) S.cursors.set(ctx.tabId, at);
}

const short = (what: string) => what.length > 46 ? what.slice(0, 44) + '…' : what;

/** Typing speed a person can follow in a visible tab (about 4 s at most); full speed in a hidden one. */
async function typingDelay(ctx: ActContext, length: number) {
  const tab = await ext.tabs.get(ctx.tabId).catch(() => null);
  if (!tab?.active) return 0;
  return Math.max(3, Math.min(28, Math.floor(4000 / Math.max(1, length))));
}

async function clickAt(ctx: ActContext, loc: Located, step: { button?: 'left' | 'right' | 'middle'; count?: number; modifiers?: string[]; trusted?: boolean; once?: boolean }) {
  const button = step.button ?? 'left', count = step.count ?? 1, mods = step.modifiers ?? [];
  await point(ctx, loc, true, `${count === 2 ? 'Double-clicking' : button === 'right' ? 'Right-clicking' : 'Clicking'} ${short(loc.p.what)}`);
  if (!isGecko && !Number.isNaN(loc.gx)) { await cdp.click(ctx.tabId, loc.gx, loc.gy, button, count, mods); return ''; }
  // Firefox's popup blocker drops synthetic clicks on new-tab links: open it as the click would.
  if (isGecko && loc.p.href && button === 'left' && (loc.p.newTab || mods.includes('Control')) && !step.trusted) {
    await ext.tabs.create({ url: loc.p.href, openerTabId: ctx.tabId, active: false });
    return ' (opened in a new tab)';
  }
  if (isGecko && step.trusted && (await canUseRealInput(ctx))) { await osInput(ctx, { action: 'click', x: loc.gx, y: loc.gy, button, count, modifiers: mods }); return ' (real mouse)'; }
  const before = await content<number>(ctx.tabId, 0, 'changes');
  const url = (await ext.tabs.get(ctx.tabId)).url;
  await content(ctx.tabId, loc.frameId, 'click', { target: loc.target, x: loc.p.x, y: loc.p.y, button, count, modifiers: mods }, step.once);
  if (isGecko && S.autoRetry && !step.once && !Number.isNaN(loc.gx) && step.trusted !== false && button === 'left' && (await canUseRealInput(ctx))) {
    await sleep(350);
    const after = await content<number>(ctx.tabId, 0, 'changes').catch(() => before + 1);
    const tab = await ext.tabs.get(ctx.tabId);
    if (after === before && tab.url === url && tab.status === 'complete') {
      await osInput(ctx, { action: 'click', x: loc.gx, y: loc.gy, button, count, modifiers: mods });
      return ' (the page ignored a synthetic click; repeated with the real mouse)';
    }
  }
  return '';
}

async function typeInto(ctx: ActContext, loc: Located, value: string, clear?: boolean, trusted?: boolean, at?: 'start' | 'end') {
  await point(ctx, loc, true, `Typing into ${short(loc.p.what)}`);
  const delay = await typingDelay(ctx, value.length);
  if (!isGecko) {
    await content(ctx.tabId, loc.frameId, clear ? 'selectAll' : at === 'start' ? 'focusStart' : 'focusEnd', { target: loc.target });
    if (clear) await cdp.press(ctx.tabId, 'Backspace');
    await cdp.type(ctx.tabId, value, delay);
    return;
  }
  if (trusted && (await canUseRealInput(ctx))) {
    await content(ctx.tabId, loc.frameId, clear ? 'selectAll' : 'focusEnd', { target: loc.target });
    await osInput(ctx, { action: 'focus' });
    if (clear) await osInput(ctx, { action: 'key', keys: 'BackSpace' });
    await osInput(ctx, { action: 'type', text: value });
    return;
  }
  await content(ctx.tabId, loc.frameId, 'type', { target: loc.target, value, clear, delay, at });
}

async function pressKeys(ctx: ActContext, keys: string, loc?: Located, trusted?: boolean) {
  if (loc) await content(ctx.tabId, loc.frameId, 'focus', { target: loc.target });
  await content(ctx.tabId, 0, 'keys', { keys, label: `Pressing ${keys}` }).catch(() => {});
  if (!isGecko) { await cdp.press(ctx.tabId, keys); return; }
  if (trusted && (await canUseRealInput(ctx))) { await osInput(ctx, { action: 'key', keys }); return; }
  await content(ctx.tabId, loc?.frameId ?? 0, 'key', { target: loc?.target, keys });
}

async function readFiles(paths: string[]) {
  return hub().readFiles.query({ paths });
}

async function settle(ctx: ActContext) {
  // A moment for a navigation or a request to start; the rest only while the page is asking for something.
  await sleep(30);
  for (let i = 0; i < 3 && S.net.get(ctx.tabId)?.inflight.size; i++) await sleep(30);
  const tab = await ext.tabs.get(ctx.tabId).catch(() => null);
  if (tab?.status === 'loading') await waitLoad(ctx.tabId, 15000);
}

const hasTarget = (s: any) => s.ref || s.selector || s.text || (s.x !== undefined && s.y !== undefined);

export async function runStep(ctx: ActContext, step: Step): Promise<StepResult> {
  const ok = (note: string): StepResult => ({ do: step.do, ok: true, note });
  switch (step.do) {
    case 'wait': {
      if (step.ms) {
        if (step.ms >= 2000) await content(ctx.tabId, 0, 'caption', { text: 'Waiting…', ms: step.ms }).catch(() => {});
        await sleep(Math.min(step.ms, 60000)); return ok(`waited ${step.ms} ms`);
      }
      if (step.url) {
        const end = Date.now() + (step.timeout ?? 15000);
        while (Date.now() < end && !ctx.signal?.aborted) {
          const tab = await ext.tabs.get(ctx.tabId);
          if (tab.url?.includes(step.url) && tab.status === 'complete') return ok(`URL is ${tab.url}`);
          await sleep(150);
        }
        return { do: 'wait', ok: false, error: `URL never contained "${step.url}"` };
      }
      const t = { ref: step.ref, selector: step.selector, text: step.text, gone: step.gone, timeout: step.timeout };
      const frameId = step.ref ? splitRef(step.ref).frameId : 0;
      if (step.ref) t.ref = splitRef(step.ref).ref;
      const hit = await content<boolean>(ctx.tabId, frameId, 'wait', t);
      return hit ? ok(step.gone ? 'gone' : 'appeared') : { do: 'wait', ok: false, error: `timed out waiting for ${JSON.stringify({ ...t, timeout: undefined })}${step.gone ? ' to go away' : ''}` };
    }
    case 'move': {
      if (!isGecko) await cdp.mouseMove(ctx.tabId, step.x, step.y);
      else if (step.trusted && (await canUseRealInput(ctx))) await osInput(ctx, { action: 'move', x: step.x, y: step.y });
      else await content(ctx.tabId, 0, 'hover', { target: { x: step.x, y: step.y }, x: step.x, y: step.y });
      return ok(`mouse at ${step.x},${step.y}`);
    }
    case 'scroll': {
      // The pointer goes to what scrolls, as a person's hand on the wheel would.
      const where = await content<{ x: number; y: number }>(ctx.tabId, 0, 'scrollPoint', hasTarget(step) && !step.ref?.includes(':') ? { target: { ref: step.ref, selector: step.selector, text: step.text } } : {}).catch(() => null);
      if (where) await cursorTo(ctx, where.x, where.y, { label: step.direction ? `Scrolling ${step.direction}` : 'Scrolling into view' });
      const away = !(await ext.tabs.get(ctx.tabId).catch(() => null))?.active;
      if (hasTarget(step)) {
        const loc = await locate(ctx, step, 'scroll', true);
        const note = await content<string>(ctx.tabId, loc.frameId, 'scroll', { target: loc.target, direction: step.direction, amount: step.amount, away });
        return ok(note);
      }
      return ok(await content<string>(ctx.tabId, 0, 'scroll', { direction: step.direction, amount: step.amount, away }));
    }
    case 'fill': {
      const notes: string[] = [];
      for (const f of step.fields) {
        const { value, ...target } = f;
        const sub: Step = typeof value === 'boolean' ? { do: 'check', ...target, checked: value, trusted: step.trusted }
          : Array.isArray(value) ? { do: 'select', ...target, value } : { do: 'type', ...target, value, clear: true, trusted: step.trusted };
        let r: StepResult;
        try {
          const loc = await locate(ctx, target, sub.do);
          // A select's value given as a string: select it rather than type.
          if (sub.do === 'type' && loc.p.tag === 'select') r = await runStep(ctx, { do: 'select', ...target, value: value as string });
          else r = await runStep(ctx, sub);
        } catch (e) { r = { do: sub.do, ok: false, error: (e as Error).message }; }
        if (!r.ok) return { ...r, do: 'fill', note: [...notes, r.note].filter(Boolean).join('; ') };
        notes.push(r.note ?? '');
      }
      return ok(notes.join('; '));
    }
  }

  if (step.do === 'drag') {
    const { loc: a, stop } = await cleared(ctx, step, step.from, 'drag', step.force); if (stop) return stop;
    const b = await locate(ctx, step.to, 'drag', true);
    await point(ctx, a, false, `Dragging ${short(a.p.what)}`);
    await point(ctx, b, false, `Dropping on ${short(b.p.what)}`);
    if (a.p.draggable || a.frameId !== b.frameId || isGecko && !step.trusted) {
      if (a.frameId !== b.frameId) throw new Error('drag between frames is not supported');
      const note = await content<string>(ctx.tabId, a.frameId, 'drag', { from: a.target, to: b.target, fx: a.p.x, fy: a.p.y, tx: b.p.x, ty: b.p.y });
      return ok(`${note}: ${a.p.what} → ${b.p.what}`);
    }
    if (isGecko && (await canUseRealInput(ctx))) await osInput(ctx, { action: 'drag', x: a.gx, y: a.gy, x2: b.gx, y2: b.gy });
    else if (isGecko) return ok(await content<string>(ctx.tabId, a.frameId, 'drag', { from: a.target, to: b.target, fx: a.p.x, fy: a.p.y, tx: b.p.x, ty: b.p.y }));
    else await cdp.drag(ctx.tabId, a.gx, a.gy, b.gx, b.gy);
    return ok(`dragged ${a.p.what} → ${b.p.what}`);
  }

  if (!hasTarget(step) && step.do === 'press') {
    if (!HARMLESS_KEY.test(step.keys.split('+').at(-1)!)) { const g = await clearFocused(ctx, step); if (g) return g; }
    await pressKeys(ctx, step.keys, undefined, step.trusted);
    await settle(ctx);
    return ok(`pressed ${step.keys}`);
  }
  if (!hasTarget(step)) throw new Error(`${step.do} needs a target: ref, selector, text or x/y`);

  const { loc, stop } = await cleared(ctx, step, step, step.do, (step as any).force); if (stop) return stop;
  const what = loc.p.what;
  if (loc.p.covered && !(step as any).force && ['click', 'hover', 'check'].includes(step.do)) {
    throw new Error(`${what} is covered by ${loc.p.covered}; close that first, or pass force=true`);
  }
  if (loc.p.disabled && !(step as any).force && ['click', 'type', 'check', 'select'].includes(step.do)) {
    throw new Error(`${what} is disabled`);
  }
  switch (step.do) {
    case 'click': {
      const extra = await clickAt(ctx, loc, step);
      await settle(ctx);
      return ok(`${step.count === 2 ? 'double-' : ''}${step.button && step.button !== 'left' ? step.button + '-' : ''}clicked ${what}${extra}`);
    }
    case 'hover': {
      await point(ctx, loc, false, `Pointing at ${short(what)}`);
      if (!isGecko) await cdp.mouseMove(ctx.tabId, loc.gx, loc.gy);
      else if (step.trusted && (await canUseRealInput(ctx))) await osInput(ctx, { action: 'move', x: loc.gx, y: loc.gy });
      else await content(ctx.tabId, loc.frameId, 'hover', { target: loc.target, x: loc.p.x, y: loc.p.y });
      return ok(`hovering ${what}`);
    }
    case 'type': {
      if (!loc.p.editable && loc.p.tag !== 'select') {
        // Typing into a non-field: click it first (search boxes behind a button), then type where focus lands.
        await clickAt(ctx, loc, {});
        const g = await clearFocused(ctx, step); if (g) return g;
        if (!isGecko) await cdp.type(ctx.tabId, step.value);
        else await content(ctx.tabId, loc.frameId, 'type', { target: { selector: ':focus' }, value: step.value });
      } else await typeInto(ctx, loc, step.value, step.clear, step.trusted, step.at);
      if (step.submit) { await pressKeys(ctx, 'Enter', loc, step.trusted); await settle(ctx); }
      return ok(`typed ${step.value.length} characters into ${what}${step.submit ? ' and pressed Enter' : ''}`);
    }
    case 'press': {
      await pressKeys(ctx, step.keys, loc, step.trusted);
      await settle(ctx);
      return ok(`pressed ${step.keys} in ${what}`);
    }
    case 'clear': {
      if (!isGecko) { await content(ctx.tabId, loc.frameId, 'selectAll', { target: loc.target }); await cdp.press(ctx.tabId, 'Backspace'); }
      else await content(ctx.tabId, loc.frameId, 'clear', { target: loc.target });
      return ok(`cleared ${what}`);
    }
    case 'focus': {
      await content(ctx.tabId, loc.frameId, 'focus', { target: loc.target });
      return ok(`focused ${what}`);
    }
    case 'select': {
      if (loc.p.tag !== 'select') {
        // A custom dropdown: open it, then click the option by text.
        await clickAt(ctx, loc, {});
        await sleep(200);
        const values = Array.isArray(step.value) ? step.value : [step.value];
        for (const v of values) {
          const { loc: opt, stop: no } = await cleared(ctx, step, { text: v }, 'click'); if (no) return no;
          await clickAt(ctx, opt, {});
        }
        return ok(`picked ${values.join(', ')} in ${what}`);
      }
      const picked = await content<string>(ctx.tabId, loc.frameId, 'select', { target: loc.target, value: step.value });
      return ok(`selected ${picked} in ${what}`);
    }
    case 'check': {
      const want = step.checked ?? true;
      if (loc.p.checked === want) return ok(`${what} was already ${want ? 'checked' : 'unchecked'}`);
      await clickAt(ctx, loc, step);
      return ok(`${want ? 'checked' : 'unchecked'} ${what}`);
    }
    case 'upload': {
      const files = await readFiles(step.paths);
      const direct = await content<boolean>(ctx.tabId, loc.frameId, 'hasFileInput', { target: loc.target });
      if (!direct) {
        // A button that opens the file picker: arm the page so the picker gets these files and never opens.
        await content(ctx.tabId, loc.frameId, 'armFiles', { files });
        await clickAt(ctx, loc, { trusted: step.trusted });
        for (let i = 0; i < 30; i++) {
          if (await content<boolean>(ctx.tabId, loc.frameId, 'filesTaken')) {
            await settle(ctx);
            return ok(`${files.length} file(s) given to the page through ${what} (no file picker opened)`);
          }
          await sleep(100);
        }
        await content(ctx.tabId, loc.frameId, 'armFiles', { files: null });
      }
      await point(ctx, loc, true, `Attaching ${files.length} file${files.length === 1 ? '' : 's'}`);
      const note = await content<string>(ctx.tabId, loc.frameId, 'upload', { target: loc.target, files });
      return ok(note);
    }
  }
  throw new Error(`unknown step ${(step as any).do}`);
}

export async function act(ctx: ActContext, steps: Step[]) {
  const results: StepResult[] = [];
  const gen = S.stopGen;
  // Only in a tab that is this agent's: a number that came to mean another tab must never reach the user's page.
  if (S.agentTabs.get(ctx.tabId) !== ctx.session) throw new Error('this tab is not yours (any more); call tabs');
  await content(ctx.tabId, 0, 'mode', { agent: true, risk: S.risk }).catch(() => {});
  await showActing(ctx.tabId, ctx.session, true);
  try {
    for (const step of steps) {
      // The user took over: wait, between steps, until they hand back (or stop).
      while (S.paused && !ctx.signal?.aborted && S.stopGen === gen) await sleep(200);
      if (ctx.signal?.aborted || S.stopGen !== gen) { results.push({ do: step.do, ok: false, gate: 'stopped', note: 'stopped by the user' }); break; }
      let r: StepResult;
      // The card is the user's to answer: while it's up, no step runs under it.
      if (S.overlays.get(ctx.tabId)?.mode === 'waiting') { results.push({ do: step.do, ok: false, error: 'sutradhar is waiting for the user in this tab; wait for their answer' }); break; }
      try { r = await runStep(ctx, step); } catch (e) { r = { do: step.do, ok: false, error: (e as Error).message }; }
      results.push(r);
      if (!r.ok) break;
    }
  } finally {
    await showActing(ctx.tabId, ctx.session, false);
  }
  const tab = await ext.tabs.get(ctx.tabId).catch(() => null);
  const dialogs = await content<any[]>(ctx.tabId, 0, 'dialogs').catch(() => []);
  return { results, url: tab?.url ?? '', title: tab?.title ?? '', status: tab?.status ?? 'gone', dialogs: dialogs.slice(-3) };
}

const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * The "working here" glow stays on between an agent's calls (it would flicker
 * off and on otherwise) and goes out a few seconds after the last one.
 */
export async function showActing(tabId: number, session: string, on: boolean) {
  const cur = S.overlays.get(tabId);
  if (cur?.mode === 'waiting') return;
  clearTimeout(idleTimers.get(tabId));
  if (on) {
    if (cur?.mode === 'acting' || cur?.mode === 'paused') return;
    const st = S.paused ? { mode: 'paused' as const, session } : { mode: 'acting' as const, session };
    S.overlays.set(tabId, st);
    await content(tabId, 0, 'overlay', st).catch(() => {});
    return;
  }
  idleTimers.set(tabId, setTimeout(() => {
    if (S.paused || S.overlays.get(tabId)?.mode !== 'acting') return;
    S.overlays.delete(tabId);
    S.activity.delete(tabId);
    void content(tabId, 0, 'overlay', { mode: 'idle' }).catch(() => {});
  }, 4500));
}

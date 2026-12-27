// Runs an agent's list of steps in one tab: find each element, check the
// step's risk (and stop for the user when it's theirs to do), then act with
// the best input the browser offers.

import type { Step, StepResult } from '../../../packages/protocol/src/schemas.ts';
import type { KeyKind } from '../content/risk.ts';
import * as cdp from './cdp.ts';
import { parseChord } from './keys.ts';
import { begun, navs, content, ext, frames, hub, isGecko, S, sleep, splitRef, waitLoad } from './state.ts';

type Prepared = {
  ref: string; x: number; y: number; what: string; risk: { level: string; reason?: string; what?: string };
  editable: boolean; readonly?: boolean; secret: boolean; tag: string; inputType?: string; checked?: boolean; draggable: boolean;
  disabled: boolean; covered?: string; rect: { x: number; y: number; width: number; height: number };
  href?: string; newTab?: boolean;
};

interface Located { frameId: number; target: any; p: Prepared; gx: number; gy: number }

export interface ActContext {
  tabId: number; session: string; why?: string; signal?: AbortSignal;
  /** Stop's count when this began. */
  gen?: number;
  /** How many pages this tab had shown, and begun to load, when the step began, and when that was. */
  navs?: number; begun?: number; t0?: number;
  /** The step under way, and what the user said yes to in it. */
  step?: Step; yes?: string;
}

/** The step ends here with this result: it was the user's to do, or they said no. */
class Held extends Error { constructor(readonly result: StepResult) { super(result.note); } }
const failed = (step: Step['do'], e: unknown): StepResult => (e instanceof Held ? e.result : { do: step, ok: false, error: (e as Error).message });

interface Origin { x: number; y: number; sx: number; sy: number }
interface Slot { token: string; src: string; width: number; height: number; off: Origin | null }

/** Where frame `frameId`'s viewport starts in the tab's top viewport, and its scale there. */
async function frameOrigin(tabId: number, frameId: number): Promise<Origin | null> {
  if (frameId === 0) return { x: 0, y: 0, sx: 1, sy: 1 };
  const me = (await frames(tabId)).find((f) => f.frameId === frameId);
  const parent = me && (await frameOrigin(tabId, me.parentFrameId));
  if (!me || !parent) return null;
  const slots = await content<Slot[]>(tabId, me.parentFrameId, 'hosts').catch(() => [] as Slot[]);
  const off = (await holds(tabId, frameId, me.parentFrameId, slots) ?? await looksLike(tabId, me, await unclaimed(tabId, me.parentFrameId, frameId, slots)))?.off;
  if (!off) return null;
  return { x: parent.x + off.x * parent.sx, y: parent.y + off.y * parent.sy, sx: parent.sx * off.sx, sy: parent.sy * off.sy };
}

/** Asks a frame something small: none, when it can't be reached or takes long (a stuck ad must not hold up the page beside it). */
export const quick = <T>(tabId: number, frameId: number, op: string, args: object = {}): Promise<T | undefined> => Promise.race([
  ext.tabs.sendMessage(tabId, { to: 'content', op, args }, { frameId }).then((r: any) => r?.value as T, () => undefined),
  sleep(300).then(() => undefined),
]);

/** The element (of `slots`) that holds this frame: the one whose token it was handed. */
async function holds(tabId: number, frameId: number, parent: number, slots: Slot[]): Promise<Slot | undefined> {
  for (let i = 0; i < 4 && slots.length; i++) {
    const mine = (await quick<string[]>(tabId, frameId, 'token')) ?? [];
    const slot = slots.find((x) => mine.includes(x.token));
    if (slot) return slot;
    if (i === 0) await content(tabId, parent, 'handAgain', { tokens: slots.map((x) => x.token) }).catch(() => {});
    await sleep(15);   // a message to another page takes a moment
  }
  return undefined;
}
/** The elements no other frame beside this one answers for. */
async function unclaimed(tabId: number, parent: number, frameId: number, slots: Slot[]) {
  const others = (await frames(tabId)).filter((f) => f.parentFrameId === parent && f.frameId !== frameId);
  const theirs = new Set((await Promise.all(others.map((f) => quick<string[]>(tabId, f.frameId, 'token')))).flatMap((x) => x ?? []));
  return slots.filter((x) => !theirs.has(x.token));
}

/** Without a token (a page that rewrote itself lost its listener): by address, then size, and only when that leaves one. */
async function looksLike(tabId: number, f: { frameId: number; url: string }, slots: Slot[]): Promise<Slot | undefined> {
  const byUrl = slots.filter((x) => x.src === f.url);
  if (byUrl.length === 1) return byUrl[0];
  const g = await quick<{ innerWidth: number; innerHeight: number }>(tabId, f.frameId, 'geometry');
  const fits = g ? slots.filter((x) => Math.abs(g.innerWidth - x.width) <= 1 && Math.abs(g.innerHeight - x.height) <= 1) : [];
  return fits.length === 1 ? fits[0] : undefined;
}

/** The frame an `<iframe>` in `parent` holds; when nothing says for sure, all it may be. */
async function framesAt(tabId: number, parent: number, slot: Slot) {
  const kids = (await frames(tabId)).filter((f) => f.parentFrameId === parent);
  for (let i = 0; i < 4 && kids.length; i++) {
    // All at once, and the first that has it: nobody waits for the slow ones.
    const it = await Promise.any(kids.map(async (f) => { if ((await quick<string[]>(tabId, f.frameId, 'token'))?.includes(slot.token)) return f; throw new Error('not it'); })).catch(() => undefined);
    if (it) return [it];
    if (i === 0) await content(tabId, parent, 'handAgain', { tokens: [slot.token] }).catch(() => {});
    await sleep(15);
  }
  const out: typeof kids = [];
  // Not those that answer for another element here.
  const beside = (await content<Slot[]>(tabId, parent, 'hosts').catch(() => [] as Slot[])).filter((x) => x.off?.x !== slot.off?.x || x.off?.y !== slot.off?.y);
  await sleep(15);
  const like = await Promise.all(kids.map(async (f) => {
    const mine = (await quick<string[]>(tabId, f.frameId, 'token')) ?? [];
    return beside.some((x) => mine.includes(x.token)) ? undefined : looksLike(tabId, f, [slot]);
  }));
  kids.forEach((f, i) => { if (like[i]) out.push(f); });
  return out;
}
const inside = (at: { x: number; y: number }, o: Origin) => ({ x: (at.x - o.x) / o.sx, y: (at.y - o.y) / o.sy });
const unseen = () => new Error("can't see what is there in the embedded page, so it isn't pressed; take a snapshot first and use a ref from inside the frame (f3:e7), or hand the step to the user");

// ------------------------------------------------------------------ the checkpoint
// Every click and every key passes here right before it goes out, whatever step it came from: what it would really
// reach is judged, not what the step named. A step may name one thing and press another (a label, a covered button, a
// frame, a field whose Enter submits the form), and the page may have changed since it was found.
interface Judged { frameId: number; what: string; risk: Prepared['risk']; /** The rich editor it is, if one. */ editor?: string }
type Reach = { point: { x: number; y: number } } | { frameId: number; target: any; px?: number; py?: number } | { focus: true };

async function judge(ctx: ActContext, at: Reach, keys?: KeyKind[], frameId = 0): Promise<Judged> {
  const here = 'point' in at ? at.point : 'target' in at ? { target: at.target, px: at.px, py: at.py } : {};
  if ('target' in at) frameId = at.frameId;
  const r = await content<{ frame?: Slot; what: string; risk: Judged['risk']; editor?: string }>(ctx.tabId, frameId, 'judge', { ...here, keys });
  if (!r.frame) return { frameId, what: r.what, risk: r.risk, editor: r.editor };
  if ('point' in at && !r.frame.off) throw unseen();
  const found: Judged[] = [];
  for (const f of await framesAt(ctx.tabId, frameId, r.frame)) {
    const next: Reach = 'point' in at ? { point: inside(at.point, r.frame.off!) } : { focus: true };
    found.push(await judge(ctx, next, keys, f.frameId));
  }
  if (!found.length) throw unseen();
  return found.find((x) => x.risk.level === 'handoff') ?? found.find((x) => x.risk.level === 'approve') ?? found[0];
}

/** Marks the moment before something is pressed: what the tab does from here on is its answer. */
function pressing(ctx: ActContext) { ctx.navs = navs.get(ctx.tabId) ?? 0; ctx.begun = begun.get(ctx.tabId) ?? 0; ctx.t0 = Date.now(); }

/** Nothing goes out under a card that waits for the user, nor after Stop. */
function free(ctx: ActContext) {
  if (ctx.signal?.aborted || (ctx.gen !== undefined && S.stopGen !== ctx.gen)) throw new Held({ do: ctx.step!.do, ok: false, gate: 'stopped', note: 'stopped by the user' });
  if (S.overlays.get(ctx.tabId)?.mode === 'waiting') throw new Error('sutradhar is waiting for the user in this tab; wait for their answer');
}

async function checkpoint(ctx: ActContext, at: Reach, keys?: KeyKind[]): Promise<Judged> {
  for (let i = 0; i < 3; i++) {
    const j = await judge(ctx, at, keys);
    const name = j.risk.what ?? j.what;
    if (j.risk.level === 'none' || (j.risk.level === 'approve' && ctx.yes === name)) { free(ctx); pressing(ctx); return j; }
    const stop = await gate(ctx, ctx.step!, { frameId: j.frameId, target: {}, p: j as unknown as Prepared, gx: NaN, gy: NaN });
    if (stop) throw new Held(stop);
    // Said yes to: look again, minutes may have passed.
  }
  throw new Error('the page keeps changing what is there; take a new snapshot');
}

/** Keys that move around or do nothing by themselves, and those that only edit text. */
const HARMLESS_KEY = /^(esc|escape|tab|f\d+|shift|control|ctrl|alt|meta)$/i;
const MOVING_KEY = /^(arrow\w+|up|down|left|right|home|end|page_?up|page_?down)$/i;
const EDITING_KEY = /^(backspace|delete|del|insert|.)$/iu;
/** What a key may do where it lands. A name nobody here knows may be any of them. (Spaces around it are ignored when it's pressed.) */
function keyKinds(chord: string): KeyKind[] {
  const c = chord.trim(), key = !c ? ' ' : c.endsWith('+') ? '+' : c.split('+').at(-1)!.trim();
  if (HARMLESS_KEY.test(key)) return [];
  if (MOVING_KEY.test(key)) return ['move'];   // harmless too, but for a slider ("slide to pay")
  if (/^(enter|return)$/i.test(key)) return ['enter'];
  if (/^(space| )$/i.test(key)) return ['space'];
  return EDITING_KEY.test(key) ? ['text'] : ['text', 'space', 'enter'];
}
const textKinds = (text: string): KeyKind[] => ['text', ...(text.includes(' ') ? ['space' as const] : []), ...(/[\n\r]/.test(text) ? ['enter' as const] : [])];

/** The same checkpoint for the real mouse and keyboard (the os_input tool). null: go ahead. */
export async function clearInput(ctx: ActContext, a: { action: string; x?: number; y?: number; count?: number; keys?: string; text?: string }): Promise<string | null> {
  ctx.step = { do: a.action === 'click' || a.action === 'drag' ? 'click' : 'press' } as Step;
  try {
    if (a.x !== undefined && a.y !== undefined) {
      const j = await checkpoint(ctx, { point: { x: a.x, y: a.y } });
      if ((a.count ?? 1) > 1) await content(ctx.tabId, j.frameId, 'guardClicks', { count: a.count });
    }
    else if (a.action === 'type') await checkpoint(ctx, { focus: true }, textKinds(a.text ?? ''));
    else if (a.action === 'key' && keyKinds(a.keys ?? '').length) await checkpoint(ctx, { focus: true }, keyKinds(a.keys!));
    else free(ctx);
    return null;
  } catch (e) {
    // The browser's own pages, where no page script runs and nobody pays: what os_input is there for.
    if (/^can't script this tab/.test((e as Error).message)) return null;
    return (e as Error).message;
  }
}

/** The element at a point (in `parent`'s pixels) that falls on an `<iframe>` there: the one inside it. */
async function intoFrame(ctx: ActContext, parent: number, slot: Slot, at: { x: number; y: number }, kind: string, force?: boolean): Promise<Omit<Located, 'gx' | 'gy'>> {
  if (!slot.off) throw unseen();
  const target = inside(at, slot.off);
  for (const f of await framesAt(ctx.tabId, parent, slot)) {
    const p = await content<Prepared>(ctx.tabId, f.frameId, 'prepare', { target, kind, force });
    if (!HOLDS_PAGE.test(p.tag)) return { frameId: f.frameId, target, p };
    return intoFrame(ctx, f.frameId, await content<Slot>(ctx.tabId, f.frameId, 'slot', { target }), target, kind, force);
  }
  throw unseen();
}
const HOLDS_PAGE = /^(i?frame|object|embed)$/;
/** Steps that press nothing. */
const PASSIVE = /^(scroll|wait|hover|move|focus)$/;

async function locate(ctx: ActContext, target: any, kind: string, force?: boolean): Promise<Located> {
  const t = { ...target };
  if (t.text !== undefined && !t.text.trim() && !t.ref && !t.selector) throw new Error('text to look for is empty');
  let order: number[];
  if (t.ref) { const s = splitRef(t.ref); order = [s.frameId]; t.ref = s.ref; }
  else if (t.x !== undefined && t.y !== undefined) order = [0];
  else order = (await frames(ctx.tabId)).map((f) => f.frameId).sort((a, b) => a - b);
  let firstErr: unknown;
  for (const frameId of order) {
    try {
      const p = await content<Prepared>(ctx.tabId, frameId, 'prepare', { target: t, kind, force });
      const o = (await frameOrigin(ctx.tabId, frameId)) ?? { x: NaN, y: NaN, sx: 1, sy: 1 };
      const gx = p.x * o.sx + o.x, gy = p.y * o.sy + o.y;
      if (HOLDS_PAGE.test(p.tag) && !PASSIVE.test(kind)) {
        // Pressing an embedded page presses what is under that point in it.
        return { ...(await intoFrame(ctx, frameId, await content<Slot>(ctx.tabId, frameId, 'slot', { target: t }), { x: p.x, y: p.y }, kind, force)), gx, gy };
      }
      // From here on it is that element: looked for once, not again at each look.
      return { frameId, target: (t.selector || t.text) && kind !== 'upload' ? { ref: p.ref, else: { selector: t.selector, text: t.text } } : t, p, gx, gy };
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
  }, { signal: ctx.signal }).catch((e: Error) => { if (ctx.signal?.aborted) return 'stopped' as const; throw e; });
  // The agent ended, or Stop came, while the user was deciding: a late yes is nobody's.
  if (ctx.signal?.aborted) return { do: step.do, ok: false, gate: 'stopped', note: 'stopped' };
  if (decision === 'approved') { ctx.yes = r.what ?? loc.p.what; return null; }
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
  const there = { point: { x: loc.gx, y: loc.gy } };
  if (!isGecko && !Number.isNaN(loc.gx)) {
    // Each press by itself: the first of a double click may put something else there.
    for (let i = 1; i <= count; i++) { await checkpoint(ctx, there); await cdp.click(ctx.tabId, loc.gx, loc.gy, button, i, mods); }
    return '';
  }
  await checkpoint(ctx, { frameId: loc.frameId, target: loc.target, px: loc.p.x, py: loc.p.y });
  const realClick = async () => {
    const j = await checkpoint(ctx, there);
    if (count > 1) await content(ctx.tabId, j.frameId, 'guardClicks', { count });
    await osInput(ctx, { action: 'click', x: loc.gx, y: loc.gy, button, count, modifiers: mods });
  };
  // Firefox's popup blocker drops synthetic clicks on new-tab links: open it as the click would.
  if (isGecko && loc.p.href && button === 'left' && (loc.p.newTab || mods.includes('Control')) && !step.trusted) {
    await ext.tabs.create({ url: loc.p.href, openerTabId: ctx.tabId, active: false });
    return ' (opened in a new tab)';
  }
  if (isGecko && step.trusted && (await canUseRealInput(ctx))) { await realClick(); return ' (real mouse)'; }
  const before = await content<number>(ctx.tabId, 0, 'changes');
  const url = (await ext.tabs.get(ctx.tabId)).url;
  // Sent one time only, always: a page that goes on the click can't answer, and the next one may have the same words.
  await content(ctx.tabId, loc.frameId, 'click', { target: loc.target, x: loc.p.x, y: loc.p.y, button, count, modifiers: mods }, true)
    .catch((e: Error) => { if (step.once || !/went before it answered/.test(e.message)) throw e; });
  if (isGecko && S.autoRetry && !step.once && !Number.isNaN(loc.gx) && step.trusted !== false && button === 'left' && (await canUseRealInput(ctx))) {
    await sleep(350);
    const after = await content<number>(ctx.tabId, 0, 'changes').catch(() => before + 1);
    const tab = await ext.tabs.get(ctx.tabId);
    if (after === before && tab.url === url && tab.status === 'complete') {
      await realClick();
      return ' (the page ignored a synthetic click; repeated with the real mouse)';
    }
  }
  return '';
}

const BY_VALUE = /^(date|time|datetime-local|month|week|range|color)$/;

async function typeInto(ctx: ActContext, loc: Located, value: string, clear?: boolean, trusted?: boolean, at?: 'start' | 'end') {
  await point(ctx, loc, true, `Typing into ${short(loc.p.what)}`);
  if (BY_VALUE.test(loc.p.inputType ?? '')) {
    // Typed key by key these take another order of the parts, or nothing: the value is put in as it is.
    await checkpoint(ctx, { frameId: loc.frameId, target: loc.target }, loc.p.inputType === 'range' ? ['move'] : ['text']);
    await content(ctx.tabId, loc.frameId, 'setValue', { target: loc.target, value });
    return;
  }
  const delay = await typingDelay(ctx, value.length);
  if (!isGecko) {
    await content(ctx.tabId, loc.frameId, clear ? 'selectAll' : at === 'start' ? 'focusStart' : 'focusEnd', { target: loc.target });
    // The keyboard goes to what has the focus, also when the field named couldn't take it.
    const first = await checkpoint(ctx, { focus: true }, textKinds(value));
    if (clear) await cdp.press(ctx.tabId, 'Backspace');
    const again = async () => {
      const now = await checkpoint(ctx, { focus: true }, textKinds(value));
      if (first.editor && now.editor !== first.editor) throw new Error('the page moved the focus out of the editor while it was typed into: look at what went where before you type the rest');
    };
    await cdp.type(ctx.tabId, value, delay, again);
    if (first.editor) await again();
    return;
  }
  if (trusted && (await canUseRealInput(ctx))) {
    await content(ctx.tabId, loc.frameId, clear ? 'selectAll' : 'focusEnd', { target: loc.target });
    await checkpoint(ctx, { focus: true }, textKinds(value));
    await osInput(ctx, { action: 'focus' });
    if (clear) await osInput(ctx, { action: 'key', keys: 'BackSpace' });
    // The real keyboard's Tab moves on, and Enter presses: each is looked at where it lands.
    for (const part of value.match(/[^\t\r\n]+|[\t\r\n]/g) ?? []) {
      if (part !== '\t') await checkpoint(ctx, { focus: true }, textKinds(part));
      await osInput(ctx, { action: 'type', text: part });
    }
    return;
  }
  await checkpoint(ctx, { frameId: loc.frameId, target: loc.target }, textKinds(value));
  await content(ctx.tabId, loc.frameId, 'type', { target: loc.target, value, clear, delay, at });
}

async function pressKeys(ctx: ActContext, keys: string, loc?: Located, trusted?: boolean) {
  if (loc) await content(ctx.tabId, loc.frameId, 'focus', { target: loc.target });
  await content(ctx.tabId, 0, 'keys', { keys, label: `Pressing ${keys}` }).catch(() => {});
  const kinds = keyKinds(keys);
  const pass = async (at: Reach) => (kinds.length ? checkpoint(ctx, at, kinds) : (free(ctx), undefined));
  if (!isGecko) { await pass({ focus: true }); await cdp.press(ctx.tabId, keys); return; }
  if (trusted && (await canUseRealInput(ctx))) { await pass({ focus: true }); await osInput(ctx, { action: 'key', keys }); return; }
  const seen = await pass(loc ? { frameId: loc.frameId, target: loc.target } : { focus: true });
  const { mods, key } = parseChord(keys.trim() || 'Space');   // read as it was judged: without the spaces around it
  await content(ctx.tabId, loc?.frameId ?? seen?.frameId ?? 0, 'key', { target: loc?.target, keys: [...mods, key].join('+'), kinds });
}

async function readFiles(paths: string[]) {
  return hub().readFiles.query({ paths });
}

/**
 * After a click or a key: if it took the page elsewhere, waits for the new one, else hardly at all. A form or a link is
 * followed only some time after the press (30 ms was too early in Chrome, and the next step then went to the old page), so
 * the page is asked whether it's leaving; one that changed nothing and asks for nothing gets a little longer.
 */
async function settle(ctx: ActContext) {
  // (The time is the press's, not the step's: what was typed before it changed the page too.)
  for (let i = 0; i < 4; i++) {
    await sleep(30);
    const page = await quick<{ fresh: boolean; leaving: boolean; changed: boolean }>(ctx.tabId, 0, 'since', { ms: Date.now() - ctx.t0! });
    const tab = await ext.tabs.get(ctx.tabId).catch(() => null);
    const gone = !page || page.fresh || page.leaving || tab?.status === 'loading' || (begun.get(ctx.tabId) ?? 0) > ctx.begun! || (navs.get(ctx.tabId) ?? 0) > ctx.navs!;
    if (gone) { await waitLoad(ctx.tabId, 15000, ctx.navs).catch(() => {}); return; }
    if (page.changed && !S.net.get(ctx.tabId)?.inflight.size) return;
  }
}

const hasTarget = (s: any) => s.ref || s.selector || s.text || (s.x !== undefined && s.y !== undefined);

export async function runStep(ctx: ActContext, step: Step): Promise<StepResult> {
  const ok = (note: string): StepResult => ({ do: step.do, ok: true, note });
  ctx.step = step; ctx.yes = undefined;
  pressing(ctx);
  free(ctx);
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
          const box = loc.p.tag === 'input' && /^(checkbox|radio)$/.test(loc.p.inputType ?? '');
          if (sub.do === 'type' && box) {
            const on = /^(true|yes|on|checked)$/i.test(value as string), off = /^(false|no|off|unchecked)$/i.test(value as string);
            if (!on && !off) throw new Error(`${loc.p.what} is a ${loc.p.inputType}: give true or false`);
            r = await runStep(ctx, { do: 'check', ...target, checked: on, trusted: step.trusted });
          } else if (sub.do === 'type' && loc.p.tag === 'select') r = await runStep(ctx, { do: 'select', ...target, value: value as string });
          else r = await runStep(ctx, sub);
        } catch (e) { r = failed(sub.do, e); }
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
    if (!isGecko || step.trusted) await checkpoint(ctx, { point: { x: a.gx, y: a.gy } });   // a drag that ends where it began is a click
    if (isGecko && (await canUseRealInput(ctx))) await osInput(ctx, { action: 'drag', x: a.gx, y: a.gy, x2: b.gx, y2: b.gy });
    else if (isGecko) return ok(await content<string>(ctx.tabId, a.frameId, 'drag', { from: a.target, to: b.target, fx: a.p.x, fy: a.p.y, tx: b.p.x, ty: b.p.y }));
    else await cdp.drag(ctx.tabId, a.gx, a.gy, b.gx, b.gy);
    return ok(`dragged ${a.p.what} → ${b.p.what}`);
  }

  if (!hasTarget(step) && step.do === 'press') {
    await pressKeys(ctx, step.keys, undefined, step.trusted);
    await settle(ctx);
    return ok(`pressed ${step.keys}`);
  }
  if (!hasTarget(step)) throw new Error(`${step.do} needs a target: ref, selector, text or x/y`);

  const { loc, stop } = await cleared(ctx, step, step, step.do === 'press' ? 'focus' : step.do, (step as any).force); if (stop) return stop;
  const what = loc.p.what;
  if (loc.p.covered && !(step as any).force && ['click', 'hover', 'check'].includes(step.do)) {
    throw new Error(`${what} is covered by ${loc.p.covered}; close that first, or pass force=true`);
  }
  if (loc.p.readonly && !(step as any).force && ['type', 'clear'].includes(step.do)) throw new Error(`${what} is read-only`);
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
      if (!loc.p.editable && loc.p.tag !== 'select' && !BY_VALUE.test(loc.p.inputType ?? '')) {
        // Typing into a non-field: click it first (search boxes behind a button), then type where focus lands.
        await clickAt(ctx, loc, {});
        const at = await checkpoint(ctx, { focus: true }, textKinds(step.value));
        if (!isGecko) await cdp.type(ctx.tabId, step.value, 0, async () => { await checkpoint(ctx, { focus: true }, textKinds(step.value)); });
        else await content(ctx.tabId, at.frameId, 'type', { target: { focused: true }, value: step.value });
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
      if (!isGecko) { await content(ctx.tabId, loc.frameId, 'selectAll', { target: loc.target }); await checkpoint(ctx, { focus: true }, ['text']); await cdp.press(ctx.tabId, 'Backspace'); }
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
      if (loc.p.editable && !/^(checkbox|radio)$/.test(loc.p.inputType ?? '')) throw new Error(`${what} can't be checked: it's a text field`);
      if (loc.p.checked === want) return ok(`${what} was already ${want ? 'checked' : 'unchecked'}`);
      // This very box, not the next that fits its words: a list may drop a ticked item, and then it did work.
      const now = (watch = false) => content<{ native: boolean; reached: boolean; on: boolean }>(ctx.tabId, loc.frameId, 'checked', { target: { ...loc.target, else: undefined }, watch }).catch(() => null);
      await now(true);
      await clickAt(ctx, loc, step);
      let is = await now();
      // Pressed again only if the click never got there: some switches turn only once their server has answered.
      if (is?.native && is.on !== want && !is.reached) { await checkpoint(ctx, { frameId: loc.frameId, target: loc.target }); await content(ctx.tabId, loc.frameId, 'pressControl', { target: loc.target }); is = await now(); }
      for (let i = 0; i < 20 && is?.native && is.on !== want; i++) { await sleep(50); is = await now(); }
      if (is?.native && is.on !== want) throw new Error(`${what} was clicked, but it is still ${is.on ? 'checked' : 'unchecked'} (the page may take longer, or refuse): look before you click it again`);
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
  const gen = ctx.gen = S.stopGen;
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
      try { r = await runStep(ctx, step); } catch (e) { r = failed(step.do, e); }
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

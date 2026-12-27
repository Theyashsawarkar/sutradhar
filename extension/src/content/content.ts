// The content script: one per frame, at document_start. Answers the
// background's requests ({op, args}) about this frame.

import { find, locate, snapshot } from './snapshot.ts';
import { pageMarkdown } from './markdown.ts';
import {
  armFiles, scrollPoint, fileInputFor, filesTaken, focusEnd, focusStart, prepare, pressedBy, scroll, selectAllIn, selectOption, setValue, synthClear, synthClick, synthDrag, synthHover, synthKey,
  synthType, target, upload, waitFor,
} from './actions.ts';
import { DEFAULT_RISK, keyRisk, stepRisk, type KeyKind, type Risk, type RiskConfig } from './risk.ts';
import { caption, cursorPos, keyChip, makeWay, moveCursor, noteStepTarget, restCursor, setOverlay } from './overlay.ts';
import { hookFirefoxPage, listenForErrors, listenToMainWorld, state } from './hooks.ts';
import { allElements, deepActive, describe, holdsPage, ours, refFor } from './dom.ts';

declare const chrome: any;
const ext: any = (globalThis as any).browser ?? chrome;

/** Tokens the page around this one handed it, newest last (see hosts). */
const tokens: string[] = [];
function onToken(e: MessageEvent) {
  const t = (e.data as { sutradharFrame?: unknown } | null)?.sutradharFrame;
  if (typeof t !== 'string') return;
  e.stopImmediatePropagation();
  tokens.push(t); if (tokens.length > 50) tokens.shift();
}
/** Again whenever asked: a page that rewrites itself (document.open, as old editors do) loses its listeners. */
const listen = () => addEventListener('message', onToken, true);
/** Which element a token went to, to send it once more. */
const handed = new Map<string, WeakRef<HTMLIFrameElement>>();
const hand = (token: string) => { try { handed.get(token)?.deref()?.contentWindow?.postMessage({ sutradharFrame: token }, '*'); } catch { /* holds none */ } };

function start() {
  listen();
  let risk: RiskConfig = DEFAULT_RISK;
  let stopFlag = 0;
  let mutations = 0, changedAt = -Infinity;
  if (!hookFirefoxPage()) listenToMainWorld();
  listenForErrors();
  state.onDialog = (d) => { try { ext.runtime.sendMessage({ type: 'event', kind: 'dialog', data: d }); } catch { /* */ } };

  const watch = () => {
    new MutationObserver((list) => { 
      // Not our own pointer and glow.
      const theirs = list.filter((m) => !(m.target instanceof Element && ours(m.target)) && ![...m.addedNodes, ...m.removedNodes].some((x) => x instanceof Element && ours(x))).length;
      if (theirs) { mutations += theirs; changedAt = performance.now(); }
    }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  };
  if (document.documentElement) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });

  // Ask whether this tab belongs to an agent (to arm the dialog guard early).
  ext.runtime.sendMessage({ type: 'hello-frame' }).then((r: any) => {
    if (r?.agent) state.agent = true;
    if (r?.risk) risk = r.risk;
    if (r?.overlay && window.top === window) setOverlay(r.overlay);
  }).catch(() => {});

  // The last look, in the same breath as the press: the background has judged this and asked the user already, so
  // this only stops what changed in between.
  const refuse = (r: Risk) => { if (r.level === 'handoff') throw new Error(`the page changed: this would now press ${r.what ?? 'something'}, which only the user does`); };
  const mine = (el: Element) => refuse(stepRisk('click', el, risk));

  // Left by an extension that has been updated since: their buttons answer nobody.
  for (const old of Array.from(document.querySelectorAll('sutradhar-overlay, sutradhar-pointer'))) old.remove();
  let reached = false, unwatch = () => {};
  const ops: Record<string, (a: any) => unknown> = {
    ping: () => ({ url: location.href, top: window.top === window }),
    mode: (a) => { state.agent = !!a.agent; if (a.risk) risk = a.risk; return true; },
    snapshot: (a) => snapshot(a ?? {}),
    text: (a) => pageMarkdown(a?.maxChars, a?.all),
    find: (a) => find(a.query, a),
    prepare: (a) => prepare(a.target, a.kind, risk, a.force),
    /**
     * What a click or a key would really reach here, right now, and its risk: at a point, on an element, or whatever
     * has the focus. An embedded page is answered with where it is (`frame`), for the caller to ask inside it.
     */
    judge: (a: { x?: number; y?: number; target?: any; px?: number; py?: number; keys?: KeyKind[] }) => {
      if (a.x !== undefined) makeWay(a.x, a.y!);
      const el = a.x !== undefined ? locate({ x: a.x, y: a.y }) : a.target ? target(a.target) : deepActive();
      if (el && holdsPage(el)) return { frame: hosts(el)[0] };
      if (el) noteStepTarget(el);
      // A synthetic click on an element presses what is under the point in it.
      const all = el && a.px !== undefined ? [...new Set([el, pressedBy(el, a.px, a.py!)])] : [el];
      const risks = all.flatMap((e) => (a.keys ? a.keys.map((k) => keyRisk(k, e, risk)) : [stepRisk('click', e, risk)]));
      const r = risks.find((x) => x.level === 'handoff') ?? risks.find((x) => x.level === 'approve') ?? risks[0];
      return { what: r.what ?? (el ? describe(el) : 'the page'), risk: r, editor: el && (el as HTMLElement).isContentEditable ? refFor(el) : undefined };
    },
    /** Is this checkbox, radio or switch on? (A label answers for its control.) native: a real input. */
    checked: (a) => {
      const el = target(a.target), c = ((el as HTMLLabelElement).control ?? el) as HTMLInputElement;
      const native = c.localName === 'input' && /^(checkbox|radio)$/.test(c.type);
      // `watch`: note whether a click reaches it from here on.
      unwatch();
      if (a.watch) { reached = false; const saw = () => { reached = true; }; c.addEventListener('click', saw, true); unwatch = () => c.removeEventListener('click', saw, true); }
      return { native, reached, on: native ? c.checked : c.getAttribute('aria-checked') === 'true' };
    },
    /** For a real double click, which can't wait for a check in between: a later press that became the user's is swallowed here. */
    guardClicks: (a) => {
      let first = true, left = a.count ?? 2;
      const guard = (e: Event) => {
        if (!e.isTrusted) return;
        const el = e.composedPath()[0];
        if (!first && el instanceof Element && stepRisk('click', el, risk).level === 'handoff') { e.preventDefault(); e.stopImmediatePropagation(); }
        if (e.type === 'click') { first = false; if (--left <= 0) setTimeout(off, 0); }   // the user's own next click is theirs
      };
      const kinds = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'];
      for (const k of kinds) addEventListener(k, guard, true);
      const off = () => { for (const k of kinds) removeEventListener(k, guard, true); };
      setTimeout(off, 3000);
      return true;
    },
    pressControl: (a) => { const el = target(a.target), c = ((el as HTMLLabelElement).control ?? el) as HTMLElement; mine(c); c.click(); return true; },
    slot: (a) => hosts(target(a.target))[0],
    risk: (a) => prepare(a.target, a.kind, risk, true).then((p) => p.risk).catch(() => ({ level: 'none' })),
    click: (a) => { const p = locate(a.target)!; synthClick(p ?? target(a.target), a.x, a.y, a.button, a.count, a.modifiers, mine); return true; },
    hover: (a) => { synthHover(target(a.target), a.x, a.y); return true; },
    type: async (a) => { const el = target(a.target); if (a.clear) synthClear(el); await synthType(el, a.value, a.delay, a.at, (e) => refuse(keyRisk('enter', e, risk))); return true; },
    clear: (a) => { synthClear(target(a.target)); return true; },
    selectAll: (a) => { selectAllIn(target(a.target)); return true; },
    focusEnd: (a) => { focusEnd(target(a.target)); return true; },
    focusStart: (a) => { focusStart(target(a.target)); return true; },
    focus: (a) => { (target(a.target) as HTMLElement).focus(); return true; },
    key: (a) => {
      const el = a.target ? target(a.target) : deepActive();
      for (const k of (a.kinds ?? []) as KeyKind[]) refuse(keyRisk(k, el, risk));
      synthKey(el ?? null, a.keys); return true;
    },
    select: (a) => selectOption(target(a.target), Array.isArray(a.value) ? a.value : [a.value]),
    scroll: (a) => scroll(a.target && Object.keys(a.target).length ? target(a.target) : undefined, a.direction, a.amount, a.away),
    scrollPoint: (a) => scrollPoint(a.target && Object.keys(a.target).length ? target(a.target) : undefined),
    drag: async (a) => synthDrag(target(a.from), target(a.to), a.fx, a.fy, a.tx, a.ty),
    upload: (a) => upload(target(a.target), a.files),
    hasFileInput: (a) => !!fileInputFor(target(a.target)),
    armFiles: (a) => { armFiles(a.files); return true; },
    filesTaken: () => filesTaken(),
    wait: async (a) => { const mine = stopFlag; return waitFor(a, () => stopFlag !== mine); },
    stop: () => { stopFlag++; return true; },
    changes: () => mutations,
    /** Within the last `ms`: is this page on its way out, did it change, or is it a new one altogether? */
    since: (a) => ({ fresh: performance.now() < a.ms, leaving: performance.now() - state.leftAt < a.ms, changed: performance.now() - changedAt < a.ms }),
    /** Fields the browser fills by value, not by keys. null: not one of them. */
    setValue: (a) => setValue(target(a.target), a.value),
    hosts: () => hosts(),
    token: () => { listen(); return tokens; },
    handAgain: (a) => { for (const t of a.tokens) hand(t); return true; },
    iframes: () => Array.from(document.querySelectorAll('iframe,frame')).map((f) => (f as HTMLIFrameElement).src),
    geometry: () => ({ innerScreenX: (window as any).mozInnerScreenX, innerScreenY: (window as any).mozInnerScreenY, screenX, screenY, innerWidth, innerHeight, outerWidth, outerHeight, dpr: devicePixelRatio, title: document.title,
      scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, scrollX, scrollY }),
    overlay: (a) => { setOverlay(a); if (a?.mode === 'idle') restCursor(); return true; },
    cursor: async (a) => { await moveCursor(a.x, a.y, a); return cursorPos(); },
    keys: (a) => { keyChip(a.keys); if (a.label) caption(a.label); return true; },
    caption: (a) => { caption(a.text, a.ms); return true; },
    dialogAnswer: (a) => { state.answers.push({ accept: a.accept, text: a.text }); return state.answers.length; },
    dialogs: () => state.dialogs,
    console: (a) => {
      let list = state.console;
      if (a?.pattern) { const re = new RegExp(a.pattern, 'i'); list = list.filter((c) => re.test(c.text) || re.test(c.level)); }
      if (a?.onlyErrors) list = list.filter((c) => c.level === 'error' || c.level === 'warn');
      const out = list.slice(-(a?.limit ?? 100));
      if (a?.clear) state.console.length = 0;
      return out;
    },
    selection: () => getSelection()?.toString() ?? '',
    describe: (a) => describe(target(a.target)),
  };

  ext.runtime.onMessage.addListener((msg: any, _sender: unknown, reply: (r: unknown) => void) => {
    if (!msg || msg.to !== 'content') return false;
    const fn = ops[msg.op];
    if (!fn) { reply({ error: `unknown op ${msg.op}` }); return false; }
    Promise.resolve().then(() => fn(msg.args ?? {})).then(
      (value) => reply({ value }),
      (e) => reply({ error: e instanceof Error ? e.message : String(e) }),
    );
    return true;
  });
}

/**
 * Every element here that may hold a page, with its place. The browser names frames but not which element holds
 * which, so each is handed a token of its own, that the page in it can give back (`token`). Only sutradhar's own
 * listener ever sees it.
 */
function hosts(only?: Element) {
  const all = only ? [only] : [...allElements(document)].filter(holdsPage);
  return all.map((el) => {
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    handed.set(token, new WeakRef(el as HTMLIFrameElement));
    if (handed.size > 500) handed.delete(handed.keys().next().value!);
    hand(token);
    return { ...frameSlot(el), token };
  });
}

/** An embedded page's place: its size, and how its viewport's pixels become this one's (null: turned or skewed, no saying). */
function frameSlot(el: Element) {
  const f = el as HTMLIFrameElement;
  const r = f.getBoundingClientRect(), cs = getComputedStyle(f), px = parseFloat;
  let plain = true;
  for (let e: Element | null = f; e; e = e.parentElement ?? (e.getRootNode() as ShadowRoot).host ?? null) {
    const c = getComputedStyle(e);
    if (c.rotate && c.rotate !== 'none') plain = false;
    if (c.transform !== 'none') { const m = new DOMMatrixReadOnly(c.transform); if (!m.is2D || Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6 || m.a <= 0 || m.d <= 0) plain = false; }
  }
  const sx = f.offsetWidth ? r.width / f.offsetWidth : 1, sy = f.offsetHeight ? r.height / f.offsetHeight : 1;
  return {
    src: f.src || (f as any).data || '', width: f.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight), height: f.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom),
    off: plain ? { x: r.left + (f.clientLeft + px(cs.paddingLeft)) * sx, y: r.top + (f.clientTop + px(cs.paddingTop)) * sy, sx, sy } : null,
  };
}

// Last: everything above is defined by now.
if (!(window as any).__sutradharContent) {
  (window as any).__sutradharContent = true;
  start();
}

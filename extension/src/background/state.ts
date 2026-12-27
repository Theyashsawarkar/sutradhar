// Shared background state and the helpers every part uses.

import type { TRPCClient } from '@trpc/client';
import type { HubRouter } from '../../../packages/daemon/src/hub-router.ts';
import type { Hello } from '../../../packages/protocol/src/schemas.ts';
import { DEFAULT_RISK, type RiskConfig } from '../content/risk.ts';
import type { OverlayState } from '../content/overlay.ts';

declare const chrome: any;
export const ext: any = (globalThis as any).browser ?? chrome;
export const isGecko = !!(globalThis as any).browser?.runtime?.getBrowserInfo;

export interface BgState {
  hub: TRPCClient<HubRouter> | null;
  hello: Hello | null;
  risk: RiskConfig;
  osInput: boolean;
  autoRetry: boolean;
  agentTabs: Map<number, string>;
  /** The user's own tabs lent to an agent (tab_attach): handed back when it ends, never closed. */
  lentTabs: Set<number>;
  overlays: Map<number, OverlayState>;
  net: Map<number, { list: NetEntry[]; inflight: Set<string> }>;
  stopGen: number;
  /** Where sutradhar's pointer last was in each tab, to carry it across page loads. */
  cursors: Map<number, { x: number; y: number }>;
  /** What sutradhar is doing in each tab right now (for the panel). */
  activity: Map<number, { label: string; time: number }>;
  /** The user took over: steps wait until they hand back. */
  paused: boolean;
}

/** Saved after every change, so an extension update or restart knows which tabs were whose (see background.ts adoptTabs). */
let saveTimer: ReturnType<typeof setTimeout> | undefined;
export const SAVED_TABS = 'sutradhar-tabs';
function saveTabs() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void Promise.resolve(ext.storage?.local?.set({ [SAVED_TABS]: { owners: [...S.agentTabs], lent: [...S.lentTabs] } })).catch(() => {});
  }, 200);
}
class SavedMap<K, V> extends Map<K, V> {
  override set(k: K, v: V) { super.set(k, v); saveTabs(); return this; }
  override delete(k: K) { const had = super.delete(k); if (had) saveTabs(); return had; }
}
class SavedSet<V> extends Set<V> {
  override add(v: V) { super.add(v); saveTabs(); return this; }
  override delete(v: V) { const had = super.delete(v); if (had) saveTabs(); return had; }
}

export const S: BgState = {
  hub: null as TRPCClient<HubRouter> | null,
  hello: null as Hello | null,
  risk: DEFAULT_RISK as RiskConfig,
  osInput: false,
  autoRetry: true,
  /** Tabs an agent is using → session name. */
  agentTabs: new SavedMap<number, string>(),
  lentTabs: new SavedSet<number>(),
  overlays: new Map<number, OverlayState>(),
  /** Per-tab network log and in-flight count. */
  net: new Map<number, { list: NetEntry[]; inflight: Set<string> }>(),
  stopGen: 0,
  cursors: new Map(),
  activity: new Map(),
  paused: false,
};

export interface NetEntry { id: string; method: string; url: string; type: string; status?: number; error?: string; start: number; ms?: number }

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function hub() {
  if (!S.hub) throw new Error('not connected to the sutradhar daemon');
  return S.hub;
}

/** Ask a frame's content script; injects it if the tab predates the extension. */
export async function content<T = any>(tabId: number, frameId: number, op: string, args: object = {}, once = false): Promise<T> {
  if (S.agentTabs.has(tabId) && op !== 'overlay') lastStep.set(tabId, Date.now());
  const ask = () => ext.tabs.sendMessage(tabId, { to: 'content', op, args }, { frameId });
  let r: any;
  if (once) {
    // Make sure the page can hear first, then send it one single time. A click that takes the page elsewhere
    // ends in the same "no receiver" error as a page that never heard it, so no error is a reason to ask again.
    const hears = () => ext.tabs.sendMessage(tabId, { to: 'content', op: 'ping' }, { frameId }).catch(() => undefined);
    if (!(await hears())) await inject(tabId);
    r = await ask().catch(() => undefined);
    if (r === undefined) throw new Error('the page went before it answered: it may or may not have happened, so look before you repeat it');
    if (r?.error) throw new Error(r.error);
    return r?.value as T;
  }
  try {
    r = await ask();
  } catch (e) {
    if (!/Receiving end|Could not establish|No matching message handler|back\/forward cache|message (channel|port) closed/i.test(String(e))) throw e;
    if (/cache|closed/.test(String(e))) await waitLoad(tabId, 5000);   // the page went while it was asked: the next one answers
    await inject(tabId);
    r = await ask();
  }
  if (r === undefined) { await inject(tabId); r = await ask(); }
  if (!r) throw new Error(`frame ${frameId} of tab ${tabId} did not answer (a browser page that extensions can't touch?)`);
  if (r.error) throw new Error(r.error);
  return r.value as T;
}

export async function inject(tabId: number) {
  try {
    if (!isGecko) await ext.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['main-world.js'], world: 'MAIN' }).catch(() => {});
    await ext.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  } catch (e) {
    throw new Error(`can't script this tab (${String(e).replace(/^Error: /, '')}); browser pages like settings, the extension store or other extensions' pages need os_input`);
  }
}

export async function frames(tabId: number): Promise<{ frameId: number; parentFrameId: number; url: string }[]> {
  return (await ext.webNavigation.getAllFrames({ tabId })) ?? [{ frameId: 0, parentFrameId: -1, url: '' }];
}

/** "f3:e7" → frame 3, ref "e7"; "e7" → frame 0. */
export function splitRef(ref: string): { frameId: number; ref: string } {
  const m = /^f(\d+):(e\d+)$/.exec(ref);
  if (m) return { frameId: +m[1], ref: m[2] };
  return { frameId: 0, ref };
}

/** When an agent last did something in a tab: what opens from it right after is the agent's. */
export const lastStep = new Map<number, number>();

/** How often each tab's own page changed: a navigation is known to have arrived when this goes up (background.ts). */
export const navs = new Map<number, number>();
/** How often a navigation began in each tab. */
export const begun = new Map<number, number>();
/** What went wrong the last time a tab's page didn't load. */
export const failures = new Map<number, string>();
/** The same as navs, counting moves within a page too (its own history): only back and forward end in those. */
export const moves = new Map<number, number>();

/** `since`: what navs said before a navigation was asked for; the old page, still "complete", is then never taken for the new one. */
export async function waitLoad(tabId: number, timeout = 20000, since?: number, count = navs) {
  const end = Date.now() + timeout;
  // Give a navigation a moment to start, then wait for it to finish.
  const t0 = Date.now();
  // One that ends without a new page (a download, an empty answer): it loaded and stopped, or never began.
  let loaded = false, quiet = t0;
  while (Date.now() < end) {
    const tab = await ext.tabs.get(tabId);
    const settled = since === undefined ? Date.now() - t0 > 150 : (count.get(tabId) ?? 0) > since || Date.now() - quiet > (loaded ? 150 : 600);
    if (tab.status !== 'complete') { loaded = true; quiet = Date.now(); }
    if (tab.status === 'complete' && settled) return tab;
    await sleep(25);
  }
  return ext.tabs.get(tabId);
}

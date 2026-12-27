// Page-level hooks, in the isolated world: alert/confirm/prompt and the
// console. While an agent works in a tab a dialog must never freeze the page
// (an extension can't press a native dialog's buttons), so they are answered
// here and reported; outside agent tabs they pass through untouched.

import { logText } from './format.ts';

export interface DialogRecord { kind: string; message: string; answer: string; time: number; url: string }
export interface ConsoleRecord { level: string; text: string; time: number; url: string }

export const state = {
  agent: false,
  /** Answers queued by the `dialog` tool, used first-in first-out. */
  answers: [] as { accept: boolean; text?: string }[],
  dialogs: [] as DialogRecord[],
  console: [] as ConsoleRecord[],
  onDialog: (_d: DialogRecord) => {},
  /** Files an upload step is waiting to hand to the page's next file picker. */
  pendingFiles: null as { name: string; mime: string; b64: string }[] | null,
  filesTaken: false,
  /** When the page last began to leave (a form sent, a link followed). */
  leftAt: -Infinity,
  /** Set by actions.ts: put the pending files on this file input. */
  giveFiles: (_input: Element) => {},
};

/** A page asked for a file picker: if an upload is armed, answer it with the files instead. */
export function takeFilePick(input: Element): boolean {
  if (!state.pendingFiles) return false;
  state.giveFiles(input);
  state.pendingFiles = null;
  state.filesTaken = true;
  return true;
}

export function answerDialog(kind: string, message: string, def?: string): { handled: boolean; value?: unknown } {
  if (!state.agent) return { handled: false };
  const queued = state.answers.shift();
  let value: unknown; let answer: string;
  if (kind === 'alert') { value = undefined; answer = 'OK'; }
  else if (kind === 'confirm') { const ok = queued ? queued.accept : false; value = ok; answer = ok ? 'OK' : 'Cancel (default; call dialog accept=true and repeat the step to say OK)'; }
  else { const ok = queued ? queued.accept : false; value = ok ? (queued?.text ?? def ?? '') : null; answer = ok ? `OK with "${value}"` : 'Cancel (default)'; }
  const rec = { kind, message: String(message ?? ''), answer, time: Date.now(), url: location.href };
  state.dialogs.push(rec);
  if (state.dialogs.length > 50) state.dialogs.shift();
  state.onDialog(rec);
  return { handled: true, value };
}

export function recordConsole(level: string, text: string) {
  state.console.push({ level, text: text.slice(0, 2000), time: Date.now(), url: location.href });
  if (state.console.length > 500) state.console.shift();
}

/** Chrome: talk to main-world.ts through synchronous DOM events. */
export function listenToMainWorld() {
  document.addEventListener('__sutradhar_q', (e) => {
    let q: any;
    try { q = JSON.parse((e as CustomEvent).detail); } catch { return; }
    if (q.type === 'console') { recordConsole(q.level, q.text); return; }
    if (q.type === 'filepick') {
      const files = state.pendingFiles;
      if (files) { state.pendingFiles = null; state.filesTaken = true; }
      document.dispatchEvent(new CustomEvent('__sutradhar_a', { detail: JSON.stringify({ files }) }));
      return;
    }
    if (q.type === 'dialog') {
      const a = answerDialog(q.kind, q.message, q.def);
      document.dispatchEvent(new CustomEvent('__sutradhar_a', { detail: JSON.stringify(a) }));
    }
  });
}

/** Firefox/Zen: replace the page's functions directly with exportFunction. */
export function hookFirefoxPage() {
  const w: any = (window as any).wrappedJSObject;
  const exportFunction: any = (globalThis as any).exportFunction;
  if (!w || !exportFunction) return false;
  for (const kind of ['alert', 'confirm', 'prompt']) {
    const original = w[kind];
    exportFunction(function (message?: string, def?: string) {
      const a = answerDialog(kind, message ?? '', def);
      if (!a.handled) return original.call(w, message, def);
      return a.value;
    }, w, { defineAs: kind });
  }
  // A page's "add photo" button calls input.click() (or showPicker()) on a file input:
  // while an upload is armed, give it the files and open no picker.
  const proto = w.HTMLInputElement.prototype;
  for (const name of ['click', 'showPicker']) {
    const original = proto[name];
    if (typeof original !== 'function') continue;
    exportFunction(function (this: any) {
      if (this && this.type === 'file' && takeFilePick(this)) return undefined;
      return original.call(this);
    }, proto, { defineAs: name });
  }
  const c = w.console;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = c[level];
    exportFunction(function (...args: unknown[]) {
      try { recordConsole(level, logText(args)); } catch { /* */ }
      // The page's console must get a page-owned array, or it can't read it; what's in it is the page's own already
      // (cloning it froze pages that log big objects).
      const list = new w.Array();
      for (const x of args) list.push(x);
      return original.apply(c, list);
    }, c, { defineAs: level });
  }
  return true;
}

export function listenForErrors() {
  addEventListener('error', (e) => recordConsole('error', `${e.message} (${e.filename}:${e.lineno})`));
  addEventListener('unhandledrejection', (e) => recordConsole('error', `Unhandled rejection: ${String((e as PromiseRejectionEvent).reason)}`));
  // "Leave site?" prompts would block an agent's navigation: silence them in agent tabs.
  addEventListener('beforeunload', (e) => { state.leftAt = performance.now(); if (state.agent) e.stopImmediatePropagation(); }, { capture: true });
  // A form that is being sent: the browser starts on it only later.
  addEventListener('submit', (e) => { const f = e.target as HTMLFormElement; if (!e.defaultPrevented && /^(_self|_top|_parent)?$/.test(f.target ?? '')) state.leftAt = performance.now(); });
}

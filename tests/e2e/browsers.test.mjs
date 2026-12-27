// Several browsers under one daemon: which browser, which tab. The browsers
// here are stand-ins that speak the extension's protocol over the daemon's
// real socket, so every case (the same tab number twice, a restart in the
// middle of a call) can be made to happen on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { initTRPC } from '@trpc/server';
import { z } from 'zod';
import { createPeer } from '../../packages/protocol/src/rpc.ts';
import { createLineReader } from '../../packages/protocol/src/framing.ts';
import { sandbox, startDaemon, until } from './harness.mjs';

// a 2x2 picture
const JPEG = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=2x2', '-frames:v', '1', '-f', 'mjpeg', '-']).toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const open = (sb) => new Promise((ok, no) => { const s = createConnection(sb.env.SUTRADHAR_SOCKET); s.once('connect', () => ok(s)); s.once('error', no); });
const wire = (sock, peer) => { sock.setEncoding('utf8'); sock.on('data', createLineReader((l) => peer.handle(JSON.parse(l)))); sock.on('close', () => peer.close('gone')); sock.on('error', () => {}); };

/** A stand-in browser: its own tab numbers, and a record of every step it was asked to do. */
async function browser(sb, { kind = 'zen', pid = 100, start = '1', tabs = [[12, 'https://mail.example/']], firstTab = 13, state, profile = `${kind}-p`, extension = '0.1.15' } = {}) {
  const st = state ?? { tabs: new Map(tabs.map(([id, url]) => [id, { url }])), next: firstTab, acts: [], steps: [], hang: false };
  const t = initTRPC.create(), p = t.procedure, any = z.any();
  const info = (id) => { const x = st.tabs.get(id); if (!x) throw new Error(`No tab with id: ${id}`); return { id, windowId: 1, title: x.url, url: x.url, active: st.front === id, status: 'complete', agent: x.agent }; };
  const router = t.router({
    tabs: t.router({
      list: p.query(() => [...st.tabs.keys()].map(info)),
      get: p.input(any).query(({ input }) => info(input.tab)),
      open: p.input(any).mutation(({ input }) => { const id = st.next++; st.tabs.set(id, { url: input.url, agent: input.session }); return info(id); }),
      close: p.input(any).mutation(async ({ input }) => { info(input.tab); st.tabs.delete(input.tab); await st.onClose?.(input.tab); return 'closed'; }),
      navigate: p.input(any).mutation(async ({ input }) => { while (st.hang && !st.gone) await sleep(20); info(input.tab); st.tabs.get(input.tab).url = input.url; return info(input.tab); }),
      claim: p.input(any).mutation(() => true),
      focus: p.input(any).mutation(({ input }) => { st.focused = input.tab; return info(input.tab); }),
      sweep: p.input(any).mutation(() => ({ closed: 0, returned: 0 })),
    }),
    page: t.router({
      act: p.input(any).mutation(async ({ input, signal }) => { st.acts.push(input.tab); st.steps.push(...input.steps); while (st.hang === true && !signal?.aborted && !st.gone) await sleep(20); if (signal?.aborted) st.cancelled = true; return { results: input.steps.map((s) => (s.text === 'missing' ? { do: s.do, ok: false, error: 'nothing matched' } : { do: s.do, ok: true })), url: info(input.tab).url, title: 't', status: 'complete', dialogs: [] }; }),
      dialogs: p.input(any).query(() => []),
      eval: p.input(any).mutation(async () => { while (st.hang && !st.gone) await sleep(20); return { value: 1 }; }),
      geometry: p.input(any).query(async () => { while (st.hang && !st.gone) await sleep(20); return { innerWidth: 800, innerHeight: 600, outerWidth: 800, outerHeight: 600, dpr: 1, screenX: 0, screenY: 0, tabTitle: 't', title: 't', active: true, windowFocused: true }; }),
      clearInput: p.input(any).mutation(() => null),
      console: p.input(any).query(async () => { while (st.hang && !st.gone) await sleep(20); return []; }),
      snapshot: p.input(any).query(async () => { while (st.hang && !st.gone) await sleep(20); return { text: '' }; }),
      find: p.input(any).query(() => [{ ref: 'e7', what: 'button' }]),
      screenshot: p.input(any).query(({ input }) => { info(input.tab); return { data: JPEG, mime: 'image/jpeg' }; }),
    }),
    ui: t.router({ clearCards: p.input(any).mutation(({ input }) => { st.openCards = input.open; return true; }), show: p.input(any).mutation(() => true), stop: p.mutation(() => true), paused: p.input(any).mutation(({ input }) => { st.paused = input.paused; return true; }), acting: p.input(any).mutation(({ input }) => { st.glow = input.on; return true; }) }),
    data: t.router({ history: p.input(any).query(async () => { while (st.hang && !st.gone) await sleep(20); return []; }), cookies: p.input(any).query(() => [{ name: 'sid', value: 'secret' }]) }),
  });
  const sock = await open(sb);
  st.gone = false; sock.on('close', () => { st.gone = true; });   // nothing here outlives its test
  const peer = createPeer({ router, send: (f) => { if (!sock.destroyed) sock.write(JSON.stringify(f) + '\n'); }, idPrefix: 'x', pathPrefix: 'hub.' });
  sock.write(JSON.stringify({ t: 'meta', exe: `/opt/${kind}/${kind}`, ...(pid ? { pid, start } : {}) }) + '\n');
  wire(sock, peer);
  await peer.client.hello.mutate({ kind, name: kind[0].toUpperCase() + kind.slice(1), version: '1', extension, engine: kind === 'zen' ? 'gecko' : 'chromium', profile });
  return { st, hub: peer.client, quit: async () => { sock.destroy(); await sleep(60); } };
}

async function agent(sb, name = 'claude', key) {
  const sock = await open(sb);
  const peer = createPeer({ send: (f) => { if (!sock.destroyed) sock.write(JSON.stringify(f) + '\n'); }, idPrefix: 'a', pathPrefix: 'agent.' });
  wire(sock, peer);
  const id = await peer.client.session_start.mutate({ name, key });
  const c = peer.client;
  return { id, c, quit: () => sock.destroy(), open: async (url) => +/^(\d+)/.exec(await c.tab_open.mutate({ url }))[1], click: (tab, more = {}) => c.act.mutate({ tab, steps: [{ do: 'click', ref: 'e1', ...more }] }) };
}
async function admin(sb) {
  const sock = await open(sb);
  const peer = createPeer({ send: (f) => sock.write(JSON.stringify(f) + '\n'), idPrefix: 'm', pathPrefix: 'admin.' });
  wire(sock, peer); return peer.client;
}
async function setup(t, env = {}, prepare) {
  const sb = sandbox(); Object.assign(sb.env, { SUTRADHAR_BROWSER: 'zen', SUTRADHAR_BACK_MS: '1500', SUTRADHAR_BAR_FILE: `${sb.dir}/bar.json`, ...env }); delete sb.env.XDG_RUNTIME_DIR; prepare?.(sb);
  let d = startDaemon(sb); const up = () => until(() => open(sb).then((s) => { s.destroy(); return true; }, () => false), 8000, 'daemon');
  await up();
  t.after(() => { d.proc.kill('SIGKILL'); sb.cleanup(); });
  return { sb, restart: async () => { const gone = new Promise((r) => d.proc.once('exit', r)); d.proc.kill('SIGTERM'); await gone; d = startDaemon(sb); await up(); } };
}

test('the same tab number in two browsers is two tabs, and each step lands in its own', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), chrome = await browser(sb, { kind: 'chrome', pid: 200, tabs: [[12, 'https://bank.example/']] });
  const a = await agent(sb);
  const inZen = await a.open('https://a.example/');
  await a.c.browsers.mutate({ use: 'chrome' });
  const inChrome = await a.open('https://b.example/');
  assert.notEqual(inZen, inChrome);
  await a.click(inZen); await a.click(inChrome); await a.click(inChrome); await a.click(inZen);
  assert.deepEqual([zen.st.acts, chrome.st.acts], [[13, 13], [13, 13]]);   // both browsers call it 13
  await a.c.tab_close.mutate({ tab: inChrome });
  assert.deepEqual([zen.st.tabs.has(13), chrome.st.tabs.has(13)], [true, false]);
});

test("the user's tabs and other agents' tabs are refused, whatever browser they are in", async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), chrome = await browser(sb, { kind: 'chrome', pid: 200 });
  const a = await agent(sb), b = await agent(sb, 'codex');
  const mine = await a.open('https://a.example/');
  const ids = [...(await a.c.tabs.query({})).matchAll(/^(\d+)/gm)].map((m) => +m[1]);
  const users = ids.find((x) => x !== mine);
  await assert.rejects(a.click(users), /is the user's, not yours/);
  await assert.rejects(b.click(mine), /belongs to another agent/);
  await assert.rejects(a.click(12), /tab 12 is gone.*call tabs/);        // a browser's own number means nothing here
  await assert.rejects(a.click(mine + 5000), /call tabs/);
  assert.deepEqual([zen.st.acts, chrome.st.acts], [[], []]);
});

test('home is asked for by name, never the browser that connected last', async (t) => {
  const { sb } = await setup(t);
  const m = await admin(sb);
  await browser(sb, { kind: 'chrome', pid: 200 });
  const a = await agent(sb);
  await assert.rejects(a.open('https://a.example/'), /user's own \(zen\).*connected: chrome/);
  assert.equal((await m.status.query()).home, undefined);
  const zen = await browser(sb); await browser(sb, { kind: 'firefox', pid: 300 });
  await a.open('https://a.example/');
  assert.equal(zen.st.tabs.size, 2);
  assert.equal((await m.status.query()).home, 'zen');
});

test('a browser restarted while a call waits: the step never reaches the tab that now has the number', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  await zen.quit();
  const waiting = a.click(tab).then(() => 'ran', (e) => e.message);
  await sleep(200);
  const again = await browser(sb, { start: '2', tabs: [[13, 'https://mail.example/']], firstTab: 14 });   // the user's mail is 13 now
  assert.match(await waiting, /may or may not have happened|gone/);
  await assert.rejects(a.click(tab), /call tabs|restarted/);
  assert.deepEqual(again.st.acts, []);
  const fresh = await a.open('https://b.example/').catch(() => a.open('https://b.example/'));
  await a.click(fresh); assert.deepEqual(again.st.acts, [14]);
});

test('an old host that names no process: every connection counts as another run', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb, { pid: 0 }), a = await agent(sb), tab = await a.open('https://a.example/');
  await zen.quit(); const again = await browser(sb, { pid: 0, state: zen.st });
  await assert.rejects(a.click(tab)); assert.deepEqual(again.st.acts, []);
});

test('an extension update (the same browser process) keeps the tabs, and the call goes on', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  await zen.quit();
  const waiting = a.click(tab); await sleep(200);
  await browser(sb, { state: zen.st });
  assert.match(await waiting, /1\. click: ok/); assert.deepEqual(zen.st.acts, [13]);
});

test('a browser that stays away is an error, never another browser', async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_BACK_MS: '400' });
  const zen = await browser(sb), chrome = await browser(sb, { kind: 'chrome', pid: 200 });
  const a = await agent(sb); await a.c.browsers.mutate({ use: 'chrome' }); const tab = await a.open('https://a.example/');
  await chrome.quit();
  await assert.rejects(a.click(tab), /gone/);
  await assert.rejects(a.c.tab_open.mutate({ url: 'https://b.example/' }), /went away.*may or may not have happened/s);
  assert.equal(zen.st.tabs.size, 1);
  await a.open('https://b.example/'); assert.equal(zen.st.tabs.size, 2);
});

test('after a daemon restart no old id means anything, and no name is used twice', async (t) => {
  const { sb, restart } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  await sleep(1100); await restart();
  const back = await browser(sb, { state: zen.st }), b = await agent(sb);
  assert.notEqual(a.id, b.id);
  await assert.rejects(b.click(tab), /call tabs/);
  const now = await b.open('https://b.example/');
  assert.ok(now > tab); assert.deepEqual(back.st.acts, []);
});

test('nothing hangs for good; waits the caller asked for, and the user, get their time', async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_CALL_LIMIT_MS: '600' });
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/'), m = await admin(sb);
  zen.st.hang = true;
  const t0 = Date.now();
  await assert.rejects(a.c.eval_js.mutate({ tab, code: '1', why: 'test' }), /no answer after 1 s.*may or may not/);
  assert.ok(Date.now() - t0 < 2000);
  // act: the limit, 5 s a step, and the waits asked for
  const slow = a.c.act.mutate({ tab, steps: [{ do: 'wait', ms: 1000 }] }).then(() => 'ok', (e) => e.message);
  await sleep(1500); zen.st.hang = false; assert.match(await slow, /ok/);
  // Pause stops the clock
  zen.st.hang = true; const held = a.c.eval_js.mutate({ tab, code: '1', why: 'test' }).then(() => 'ok', (e) => e.message);
  await sleep(200); await m.pause.mutate(); await sleep(1200); zen.st.hang = false;
  assert.equal(await held, 'ok'); await m.handback.mutate();
});

test('watch goes to the browser the work is in', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), chrome = await browser(sb, { kind: 'chrome', pid: 200 }), a = await agent(sb), m = await admin(sb);
  await a.open('https://a.example/'); await a.c.browsers.mutate({ use: 'chrome' }); await a.open('https://b.example/');
  await m.watch.mutate();
  assert.deepEqual([zen.st.focused, chrome.st.focused], [undefined, 13]);
});

// ------------------------------------------------------------------ found by the 0.1.15 review
const bar = (sb) => JSON.parse(readFileSync(`${sb.dir}/bar.json`, 'utf8')).class;

test('two profiles of one Chrome process are two browsers, and keep their names', async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_BROWSER: 'chrome' });
  const work = await browser(sb, { kind: 'chrome', pid: 200, profile: 'work' }), home = await browser(sb, { kind: 'chrome', pid: 200, profile: 'home' });
  const a = await agent(sb); await a.c.browsers.mutate({ use: 'chrome-2' });
  await a.click(await a.open('https://a.example/'));
  assert.deepEqual([work.st.acts, home.st.acts], [[], [13]]);
  // both extensions reload, the second profile first: it doesn't become the first one
  await work.quit(); await home.quit();
  await browser(sb, { kind: 'chrome', pid: 200, profile: 'home', state: home.st });
  const b = await agent(sb, 'codex');
  await browser(sb, { kind: 'chrome', pid: 200, profile: 'work', state: work.st });
  await b.open('https://b.example/');
  assert.deepEqual([work.st.tabs.size, home.st.tabs.size], [2, 2]);
});

test('a browser that goes in the middle of a step: it may or may not have happened', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  zen.st.hang = true;
  const step = a.click(tab).then(() => 'ok', (e) => e.message);
  await sleep(200); await zen.quit(); zen.st.hang = false;
  assert.match(await step, /may or may not have happened/);
});

test('every kind of call has a limit, and Stop frees them all', async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_CALL_LIMIT_MS: '600' });
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/'), m = await admin(sb);
  zen.st.hang = true;
  for (const [name, call] of Object.entries({ console: () => a.c.console_read.query({ tab }), history: () => a.c.history.query({}), snapshot: () => a.c.snapshot.query({ tab }) })) {
    const t0 = Date.now(); await assert.rejects(call(), /no answer after/, name); assert.ok(Date.now() - t0 < 1500, name);
  }
  zen.st.hang = 'reads';   // the act answers, the snapshot after it doesn't
  await assert.rejects(a.c.act.mutate({ tab, steps: [{ do: 'click', ref: 'e1' }], snapshot: true }), /no answer after/);
  const { sb: sb2 } = await setup(t); const z2 = await browser(sb2), b = await agent(sb2), tab2 = await b.open('https://a.example/'), m2 = await admin(sb2);
  z2.st.hang = true; const stuck = b.c.console_read.query({ tab: tab2 }).then(() => 'ok', (e) => e.message);
  await sleep(200); await m2.stop.mutate({}); assert.match(await stuck, /stopped by the user/);
  // a new session is no way around Stop
  const again = await agent(sb2, 'claude').catch((e) => e); if (again.c) await assert.rejects(again.c.tabs.query({}), /pressed Stop/); else assert.match(again.message, /pressed Stop/);
  await m2.resume.mutate(); await (await agent(sb2)).c.tabs.query({});
});

test('after a browser restart, a newly opened tab works at the first try', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb); await a.open('https://a.example/');
  await zen.quit(); const back = await browser(sb, { start: '2', tabs: [], firstTab: 20 });
  await a.click(await a.open('https://b.example/'));
  assert.deepEqual(back.st.acts, [20]);
});

test("a card goes away with its agent, and with its tab", async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  void a.c.handoff.mutate({ tab, task: 'Log in' }).catch(() => {});
  await until(() => bar(sb) === 'waiting', 3000, 'the card');
  a.quit(); await until(() => bar(sb) === 'none', 3000, 'the card to go with its agent');
  const b = await agent(sb, 'codex'), tab2 = await b.open('https://b.example/');
  const asked = b.c.handoff.mutate({ tab: tab2, task: 'Log in' });
  await until(() => bar(sb) === 'waiting', 3000, 'the second card');
  await zen.hub.event.mutate({ kind: 'tab-removed', tab: 14, data: {} });
  assert.match(await asked, /declined/);
});

test("another agent's tab can't be attached, and one's own needs no asking", async (t) => {
  const { sb } = await setup(t);
  await browser(sb); const a = await agent(sb), b = await agent(sb, 'codex'), tab = await a.open('https://a.example/');
  await b.open('https://b.example/');
  await assert.rejects(b.c.tab_attach.mutate({ tab, why: 'x' }), /belongs to another agent/);
  assert.match(await a.c.tab_attach.mutate({ tab, why: 'x' }), /already yours/);
});

test('an extension before 0.1.15 clicks once by ref only, never with the real mouse', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb, { extension: '0.1.14' }), a = await agent(sb), tab = await a.open('https://a.example/');
  await a.click(tab, { once: true });
  await a.c.act.mutate({ tab, steps: [{ do: 'click', selector: '#post', once: true }] });
  assert.deepEqual(zen.st.steps, [{ do: 'click', ref: 'e1', once: true, trusted: false }, { do: 'click', ref: 'e7', once: true, trusted: false }]);
  await assert.rejects(a.c.act.mutate({ tab, steps: [{ do: 'click', x: 1, y: 2, once: true }] }), /too old/);
});

test("the rule for cookies is the site's they belong to", async (t) => {
  const { sb } = await setup(t);
  mkdirSync(`${sb.home}/.config/sutradhar`, { recursive: true });
  writeFileSync(`${sb.home}/.config/sutradhar/config.toml`, '[sites."bank.example"]\ncookies = "deny"\n');
  await browser(sb); const a = await agent(sb); await a.open('https://a.example/');
  await assert.rejects(a.c.cookies.mutate({ url: 'https://bank.example/', why: 'x' }), /turned this off/);
});

test('a paused extension is told when the daemon it comes back to is not paused', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb); await until(() => zen.st.paused !== undefined, 2000, 'the state of Pause');
  assert.equal(zen.st.paused, false);
});

test('Stop also stops what was still waiting: for a hand-back, or for its browser', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/'), m = await admin(sb);
  await m.pause.mutate();
  const waiting = [a.click(tab), a.c.tab_open.mutate({ url: 'https://b.example/' })].map((x) => x.then(() => 'ran', (e) => e.message));
  await sleep(200); await m.stop.mutate({});
  for (const x of await Promise.all(waiting)) assert.match(x, /stopped by the user/);
  await m.resume.mutate(); await zen.quit();
  const late = a.click(tab).then(() => 'ran', (e) => e.message); await sleep(200); await m.stop.mutate({});
  await browser(sb, { state: zen.st });
  assert.match(await late, /stopped by the user/);
  assert.deepEqual([zen.st.acts, zen.st.tabs.size], [[], 2]);
});

test("home's own profile is away: not its other profile instead", async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_BROWSER: 'chrome' });
  const work = await browser(sb, { kind: 'chrome', profile: 'work' }), home = await browser(sb, { kind: 'chrome', profile: 'home' });
  await work.quit(); const a = await agent(sb);
  await assert.rejects(a.open('https://a.example/'), /user's own \(chrome\)/);
  assert.equal(home.st.tabs.size, 1);
});

test('a command-line call that is killed takes its card along, and keeps its tabs', async (t) => {
  const { sb } = await setup(t);
  await browser(sb); const a = await agent(sb, 'cli', 'k1'), tab = await a.open('https://a.example/');
  void a.c.handoff.mutate({ tab, task: 'Log in' }).catch(() => {});
  await until(() => bar(sb) === 'waiting', 3000, 'the card'); a.quit();
  await until(() => bar(sb) !== 'waiting', 3000, 'the card to go');
  const again = await agent(sb, 'cli', 'k1'); assert.equal(again.id, a.id); await again.click(tab);
});

test('names stay with their profiles over a daemon restart, whichever connects first', async (t) => {
  const { sb, restart } = await setup(t, { SUTRADHAR_BROWSER: 'chrome' });
  const chrome = (profile, state) => browser(sb, { kind: 'chrome', pid: 200, profile, state });
  const work = await chrome('work'), home = await chrome('home');
  await restart(); await chrome('home', home.st);
  const a = await agent(sb); await assert.rejects(a.open('https://a.example/'), /user's own \(chrome\)/);
  await chrome('work', work.st); await a.open('https://a.example/');
  assert.deepEqual([work.st.tabs.size, home.st.tabs.size], [2, 1]);
  // a reinstalled extension is a new profile that never was open beside the old one: still home
  const { sb: sb2, restart: again } = await setup(t); const one = await browser(sb2, { profile: 'old' }); await one.quit(); await again();
  const two = await browser(sb2, { profile: 'new' }); await (await agent(sb2)).open('https://a.example/'); assert.equal(two.st.tabs.size, 2);
});

/** A sway with one browser window in front, and a keyboard that writes down what it is asked to type. */
function fakeDesktop(sb) {
  const bin = `${sb.dir}/bin`; mkdirSync(bin, { recursive: true });
  const win = { id: 2, app_id: 'zen', name: 't', focused: true, visible: true, rect: { x: 0, y: 0, width: 800, height: 600 }, window_rect: { x: 0, y: 0, width: 800, height: 600 }, nodes: [], floating_nodes: [] };
  writeFileSync(`${sb.dir}/tree`, JSON.stringify({ id: 1, focused: false, rect: win.rect, window_rect: win.rect, nodes: [win], floating_nodes: [] }));
  writeFileSync(`${bin}/swaymsg`, `#!/bin/sh\ncase "$*" in *get_tree*) cat "${sb.dir}/tree";; *) echo '[]';; esac\n`, { mode: 0o755 });
  writeFileSync(`${bin}/wtype`, `#!/bin/sh\necho "$*" >> "${sb.dir}/typed"\n`, { mode: 0o755 });
  Object.assign(sb.env, { PATH: `${bin}:${sb.env.PATH}`, SWAYSOCK: `${sb.dir}/none` }); delete sb.env.SUTRADHAR_NO_OS_INPUT; delete sb.env.WAYLAND_DISPLAY; sb.env.XDG_RUNTIME_DIR = sb.dir;   // no display here: a pointer step fails, and never finds the real one
  return () => { try { return readFileSync(`${sb.dir}/typed`, 'utf8'); } catch { return ''; } };
}

test('the real keyboard stays still after Stop, after its time, and for a caller that is gone', async (t) => {
  let typed; const { sb } = await setup(t, { SUTRADHAR_CALL_LIMIT_MS: '700' }, (x) => { typed = fakeDesktop(x); });
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/'), m = await admin(sb);
  zen.st.front = 13;
  const type = (x = a) => x.c.os_input.mutate({ tab, why: 'test', steps: [{ do: 'key', keys: 'Return' }] }).then(() => 'ok', (e) => e.message);
  assert.equal(await type(), 'ok'); assert.match(typed(), /Return/); const once = typed();
  zen.st.hang = true; const stopped = type(); await sleep(200); await m.stop.mutate({}); zen.st.hang = false;
  assert.match(await stopped, /stopped by the user/); await sleep(400); assert.equal(typed(), once);
  await m.resume.mutate(); zen.st.hang = true;
  assert.match(await type(), /no answer after/); zen.st.hang = false; await sleep(400); assert.equal(typed(), once);
  const k = await agent(sb, 'cli', 'k'); const mine = await k.open('https://b.example/'); await zen.quit();
  void k.click(mine).catch(() => {}); await sleep(200); k.quit(); await sleep(100);
  const acts = zen.st.acts.length; await browser(sb, { state: zen.st }); await sleep(500); assert.equal(zen.st.acts.length, acts);
});

test('the "working here" glow goes also when a navigation is cut short', async (t) => {
  const { sb } = await setup(t, { SUTRADHAR_CALL_LIMIT_MS: '500' });
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  zen.st.hang = true; await assert.rejects(a.c.navigate.mutate({ tab, url: 'https://b.example/' }), /no answer/);
  await until(() => zen.st.glow === false, 2000, 'the glow to go');
});

test('a call its agent takes back (Esc) ends, and its card with it', async (t) => {
  const { sb } = await setup(t);
  await browser(sb); const a = await agent(sb), tab = await a.open('https://a.example/'), stop = new AbortController();
  const asked = a.c.handoff.mutate({ tab, task: 'Log in' }, { signal: stop.signal }).then(() => 'answered', (e) => e.message);
  await until(() => bar(sb) === 'waiting', 3000, 'the card');
  stop.abort(); assert.match(await asked, /cancel/i);
  await until(() => bar(sb) !== 'waiting', 2000, 'the card to go');
  await a.click(tab);   // the session goes on
});

test('a clipboard that cannot be set says so, and takes nobody down', async (t) => {
  const { sb } = await setup(t, {}, (x) => { const bin = `${x.dir}/bin`; mkdirSync(bin, { recursive: true }); writeFileSync(`${bin}/wl-copy`, '#!/bin/sh\nexit 1\n', { mode: 0o755 }); x.env.PATH = `${bin}:${x.env.PATH}`; });
  await browser(sb); const a = await agent(sb);
  await assert.rejects(a.c.clipboard.mutate({ action: 'set', text: 'x'.repeat(1_000_000) }), /wasn't set/);
  await a.c.tabs.query({});   // the daemon is still there
});

test('a recording outlives its tab: Stop still saves it', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), tab = await a.open('https://a.example/');
  await a.c.record.mutate({ action: 'start', tab, format: 'gif' }); await sleep(1300);
  await a.c.tab_close.mutate({ tab }); await zen.hub.event.mutate({ kind: 'tab-removed', tab: 13, data: {} });
  await sleep(700); await a.open('https://b.example/');
  const said = await a.c.record.mutate({ action: 'stop', path: `${sb.dir}/out.gif` });
  assert.match(said, /saved/); assert.equal(readFileSync(`${sb.dir}/out.gif`).subarray(0, 3).toString(), 'GIF');
});

test('the log keeps what an answer cost, and an act that failed though it answered', async (t) => {
  const { sb } = await setup(t);
  await browser(sb); const a = await agent(sb), tab = await a.open('https://a.example/');
  const said = await a.c.act.mutate({ tab, steps: [{ do: 'click', ref: 'e1' }, { do: 'click', text: 'missing' }] });
  const shot = await a.c.screenshot.query({ tab }); assert.ok(shot.image);
  const log = () => readFileSync(sb.env.XDG_STATE_HOME + '/sutradhar/log.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  await until(async () => log().some((e) => e.tool === 'screenshot'), 3000, 'the log line');
  const act = log().filter((e) => e.tool === 'act'); assert.equal(act.length, 1);
  assert.deepEqual([act[0].ok, act[0].failed, act[0].why, act[0].chars], [true, 1, 'click: nothing matched', said.length]);
  assert.equal(log().find((e) => e.tool === 'screenshot').chars, 0);
});

test('closing the current tab goes back to the one before', async (t) => {
  const { sb } = await setup(t);
  const zen = await browser(sb), a = await agent(sb), first = await a.open('https://a.example/'), second = await a.open('https://b.example/');
  zen.st.onClose = (id) => zen.hub.event.mutate({ kind: 'tab-removed', tab: id, data: {} });   // as a browser does, before it answers
  await a.c.tab_close.mutate({ tab: second });
  assert.match(await a.c.tabs.query({}), new RegExp(`current tab: ${first}`));
  // closed while a new one opens: the new one is where the work goes on
  const third = await a.open('https://c.example/'), [, fourth] = await Promise.all([a.c.tab_close.mutate({ tab: third }), a.open('https://d.example/')]);
  assert.match(await a.c.tabs.query({}), new RegExp(`current tab: ${fourth}`));
  // closing one it doesn't work in moves it nowhere, and the next step without a tab lands where it was
  const fifth = await a.open('https://e.example/'), sixth = await a.open('https://f.example/'); await a.click(fourth);
  await a.c.tab_close.mutate({ tab: fifth });
  assert.match(await a.c.tabs.query({}), new RegExp(`current tab: ${fourth}`));
  const clicked = zen.st.acts.at(-1); await a.c.act.mutate({ steps: [{ do: 'click', ref: 'e1' }] });
  assert.equal(zen.st.acts.at(-1), clicked);
  // nor do two at once
  const seventh = await a.open('https://g.example/'); await a.click(fourth);
  await Promise.all([a.c.tab_close.mutate({ tab: sixth }), a.c.tab_close.mutate({ tab: seventh })]);
  assert.match(await a.c.tabs.query({}), new RegExp(`current tab: ${fourth}`));
});

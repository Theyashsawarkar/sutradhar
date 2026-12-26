// Several browsers under one daemon: which browser, which tab. The browsers
// here are stand-ins that speak the extension's protocol over the daemon's
// real socket, so every case (the same tab number twice, a restart in the
// middle of a call) can be made to happen on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { initTRPC } from '@trpc/server';
import { z } from 'zod';
import { createPeer } from '../../packages/protocol/src/rpc.ts';
import { createLineReader } from '../../packages/protocol/src/framing.ts';
import { sandbox, startDaemon, until } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const open = (sb) => new Promise((ok, no) => { const s = createConnection(sb.env.SUTRADHAR_SOCKET); s.once('connect', () => ok(s)); s.once('error', no); });
const wire = (sock, peer) => { sock.setEncoding('utf8'); sock.on('data', createLineReader((l) => peer.handle(JSON.parse(l)))); sock.on('close', () => peer.close('gone')); sock.on('error', () => {}); };

/** A stand-in browser: its own tab numbers, and a record of every step it was asked to do. */
async function browser(sb, { kind = 'zen', pid = 100, start = '1', tabs = [[12, 'https://mail.example/']], firstTab = 13, state } = {}) {
  const st = state ?? { tabs: new Map(tabs.map(([id, url]) => [id, { url }])), next: firstTab, acts: [], hang: false };
  const t = initTRPC.create(), p = t.procedure, any = z.any();
  const info = (id) => { const x = st.tabs.get(id); if (!x) throw new Error(`No tab with id: ${id}`); return { id, windowId: 1, title: x.url, url: x.url, active: false, status: 'complete', agent: x.agent }; };
  const router = t.router({
    tabs: t.router({
      list: p.query(() => [...st.tabs.keys()].map(info)),
      get: p.input(any).query(({ input }) => info(input.tab)),
      open: p.input(any).mutation(({ input }) => { const id = st.next++; st.tabs.set(id, { url: input.url, agent: input.session }); return info(id); }),
      close: p.input(any).mutation(({ input }) => { info(input.tab); st.tabs.delete(input.tab); return 'closed'; }),
      navigate: p.input(any).mutation(({ input }) => { info(input.tab); st.tabs.get(input.tab).url = input.url; return info(input.tab); }),
      claim: p.input(any).mutation(() => true),
      focus: p.input(any).mutation(({ input }) => { st.focused = input.tab; return info(input.tab); }),
      sweep: p.input(any).mutation(() => ({ closed: 0, returned: 0 })),
    }),
    page: t.router({
      act: p.input(any).mutation(async ({ input, signal }) => { st.acts.push(input.tab); while (st.hang && !signal?.aborted) await sleep(20); if (signal?.aborted) st.cancelled = true; return { results: input.steps.map((s) => ({ do: s.do, ok: true })), url: info(input.tab).url, title: 't', status: 'complete', dialogs: [] }; }),
      dialogs: p.input(any).query(() => []),
      eval: p.input(any).mutation(async () => { while (st.hang) await sleep(20); return { value: 1 }; }),
      screenshot: p.input(any).query(() => ({ data: '', mime: 'image/png' })),
    }),
    ui: t.router({ show: p.input(any).mutation(() => true), stop: p.mutation(() => true), paused: p.input(any).mutation(() => true) }),
  });
  const sock = await open(sb);
  const peer = createPeer({ router, send: (f) => { if (!sock.destroyed) sock.write(JSON.stringify(f) + '\n'); }, idPrefix: 'x', pathPrefix: 'hub.' });
  sock.write(JSON.stringify({ t: 'meta', exe: `/opt/${kind}/${kind}`, ...(pid ? { pid, start } : {}) }) + '\n');
  wire(sock, peer);
  await peer.client.hello.mutate({ kind, name: kind[0].toUpperCase() + kind.slice(1), version: '1', extension: '0', engine: kind === 'zen' ? 'gecko' : 'chromium', profile: `${kind}-p` });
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
async function setup(t, env = {}) {
  const sb = sandbox(); Object.assign(sb.env, { SUTRADHAR_BROWSER: 'zen', SUTRADHAR_BACK_MS: '1500', SUTRADHAR_BAR_FILE: `${sb.dir}/bar.json`, ...env }); delete sb.env.XDG_RUNTIME_DIR;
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

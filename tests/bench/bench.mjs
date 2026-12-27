// Benchmarks for the release gate (nikasha.toml). Prints notes, then one number.
//   node tests/bench/bench.mjs start|stop|act|screenshot|soak|idle
// A throwaway home, daemon and headless Chromium: never the user's.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { agent, fixtures, launchChromium, sandbox, startDaemon, until } from '../e2e/harness.mjs';

const what = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];
const rss = (pid) => +/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1] / 1024;
const fds = (pid) => readdirSync(`/proc/${pid}/fd`).length;
const cpu = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' '); return (+f[11] + +f[12]) * 10; };

const sb = sandbox();
delete sb.env.XDG_RUNTIME_DIR;
const site = await fixtures();
const t0 = performance.now();
const daemon = startDaemon(sb);
const pid = daemon.proc.pid;
let browser;
const answers = () => new Promise((ok) => { const s = createConnection(sb.env.SUTRADHAR_SOCKET); s.once('connect', () => { s.destroy(); ok(true); }); s.once('error', () => ok(false)); });
while (!existsSync(sb.env.SUTRADHAR_SOCKET) || !(await answers())) await sleep(5);
const started = performance.now() - t0;

async function withBrowser() {
  browser = launchChromium(sb);
  const a = await agent(sb, 'bench');
  await until(async () => (await a.client.browsers.mutate({})).includes('*'), 40000, 'the browser');
  await a.client.navigate.mutate({ url: site.url + '/' });
  return a;
}

let result;
try {
  if (what === 'start') result = started;
  else if (what === 'stop') {
    // What Claude Code sends: a request that stays open for the whole session.
    const s = createConnection(join(dirname(sb.env.SUTRADHAR_SOCKET), 'mcp.sock'));
    await new Promise((ok, no) => { s.once('connect', ok); s.once('error', no); });
    s.on('error', () => {});
    s.resume();   // read, so its goodbye is answered, as pranali does
    s.write(JSON.stringify({ pranali: 1, tool: 'sutradhar', agent: 'bench', pid: process.pid, cwd: '/', env: {} }) + '\n');
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    s.write(JSON.stringify({ jsonrpc: '2.0', id: 'listen:0', method: 'subscriptions/listen', params: { _meta: meta, notifications: { toolsListChanged: true } } }) + '\n');
    await sleep(500);
    const t = performance.now();
    const gone = new Promise((r) => daemon.proc.once('exit', r));
    daemon.kill();
    await gone;
    result = performance.now() - t;
    s.destroy();
  } else if (what === 'act') {
    const { client: c } = await withBrowser();
    const times = [];
    for (let i = 0; i < 60; i++) {
      const t = performance.now();
      await c.act.mutate({ steps: [{ do: 'click', text: 'Add one' }] });
      await c.snapshot.query({});
      times.push(performance.now() - t);
    }
    console.log(`slowest ${Math.max(...times).toFixed(0)} ms, daemon ${rss(pid).toFixed(0)} MB`);
    // Once (2026-12-27) most clicks took 5 s, with an idle processor, and never again in 100 runs: say where the time goes.
    if (Math.max(...times) > 2000) {
      const T = async (f) => { const t = performance.now(); await f(); return Math.round(performance.now() - t); };
      const step = (s) => T(() => c.act.mutate({ steps: [s] }).catch(() => {}));
      console.log('each', times.map(Math.round).join(' '));
      for (let i = 0; i < 4; i++) console.log('snapshot', await T(() => c.snapshot.query({})), 'eval', await T(() => c.eval_js.mutate({ why: 'bench', code: 'document.hidden' }).catch(() => {})), 'hover', await step({ do: 'hover', text: 'Add one' }), 'scroll', await step({ do: 'scroll', dy: 10 }), 'click', await step({ do: 'click', text: 'Add one' }));
    }
    result = median(times.slice(10));
  } else if (what === 'screenshot') {
    const { client: c } = await withBrowser();
    const times = [];
    for (let i = 0; i < 30; i++) { const t = performance.now(); await c.screenshot.query({}); times.push(performance.now() - t); }
    console.log(`median ${median([...times]).toFixed(0)} ms`);
    result = Math.max(...times);
  } else if (what === 'soak') {
    const { client: c } = await withBrowser();
    const round = async (n) => {
      for (let i = 0; i < n; i++) await c.snapshot.query({});
      for (let i = 0; i < n / 20; i++) { const a = await agent(sb, 'visitor'); await a.client.tabs.query({}); a.socket.destroy(); }
      await sleep(500);
      return { mb: rss(pid), fds: fds(pid) };
    };
    const warm = await round(1000);   // the heap finds its size
    const end = await round(4000);
    console.log(`after 1000 calls ${warm.mb.toFixed(0)} MB, ${warm.fds} files; after 5000 ${end.mb.toFixed(0)} MB, ${end.fds} files`);
    if (end.fds > warm.fds + 5) throw new Error('open files keep growing');
    result = end.mb - warm.mb;
  } else if (what === 'idle') {
    await withBrowser();
    await sleep(5000);
    const c0 = cpu(pid);
    await sleep(30000);
    result = (cpu(pid) - c0) * 2;   // ms of CPU in a minute
  } else throw new Error('start, stop, act, screenshot, soak or idle');
} finally {
  browser?.kill(); daemon.proc.kill('SIGKILL'); site.close();
  await sleep(300); sb.cleanup();
}
console.log(result.toFixed(1));
process.exit(0);

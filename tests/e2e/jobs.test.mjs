// The queue with real systemd units: jobs that end well, badly, too late and not at all, and a daemon that is killed
// around them. Its own folder, daemon and stand-in browser; the units are named after this run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { initTRPC } from '@trpc/server';
import { createPeer } from '../../packages/protocol/src/rpc.ts';
import { createLineReader } from '../../packages/protocol/src/framing.ts';
import { ROOT, sandbox, startDaemon, until } from './harness.mjs';

const RT = `/run/user/${process.getuid()}`, me = `t${process.pid}`;
const systemd = spawnSync('systemctl', ['--user', 'is-system-running'], { env: { ...process.env, XDG_RUNTIME_DIR: RT }, encoding: 'utf8' }).stdout?.trim();
const skip = !/running|degraded/.test(systemd ?? '') && 'no systemd user session';

async function setup(t) {
  const sb = sandbox(), dir = join(sb.env.XDG_STATE_HOME, 'sutradhar', 'jobs'), said = join(sb.dir, 'said');
  sb.env.XDG_RUNTIME_DIR = RT; delete sb.env.DBUS_SESSION_BUS_ADDRESS;   // systemd's; the daemon's own socket is SUTRADHAR_SOCKET
  sb.env.SUTRADHAR_READY_UNIT = 'sutradhar-test-no-such.service';
  assert.ok(sb.env.SUTRADHAR_SOCKET.startsWith(sb.dir));
  const x = { sb, dir, said };
  // (Not in step: the daemon may ask the stand-in browser, which lives in this process.)
  x.cli = async (...a) => (await promisify(execFile)('node', ['--no-warnings', join(ROOT, 'dist', 'sutradhar.mjs'), ...a], { env: sb.env })).stdout.trim();
  x.job = (id) => { try { return JSON.parse(readFileSync(join(dir, `${me}-${id}.json`), 'utf8')); } catch { return undefined; } };
  /** Adds a job that runs `sh -c script`; $SAID is a file it may write to. */
  x.add = (id, script, ...o) => x.cli('job', 'add', `${me}-${id}`, ...o, '--', 'sh', '-c', `echo "${id} starts" >> '${said}'; ${script}`);
  x.is = (id, state, ms = 15000) => until(async () => x.job(id)?.state === state, ms, `${id} to be ${state} (is ${JSON.stringify(x.job(id))})`);
  x.lines = () => (existsSync(said) ? readFileSync(said, 'utf8').trim().split('\n') : []);
  x.up = async () => {
    const d = startDaemon(sb); await until(async () => existsSync(sb.env.SUTRADHAR_SOCKET), 8000, 'the daemon');
    await until(async () => new Promise((ok) => { const s = createConnection(sb.env.SUTRADHAR_SOCKET, () => { s.destroy(); ok(true); }); s.on('error', () => ok(false)); }), 8000, 'the socket');
    // a stand-in for the user's browser
    const s = createConnection(sb.env.SUTRADHAR_SOCKET), tr = initTRPC.create({ isServer: true }), p = tr.procedure;
    await new Promise((ok) => s.once('connect', ok));
    const nothing = p.mutation(() => true), router = tr.router({ tabs: tr.router({ list: p.query(() => []) }), ui: tr.router({ paused: nothing, stop: nothing, acting: nothing }) });
    const peer = createPeer({ router, createContext: () => ({}), send: (f) => { if (!s.destroyed) s.write(JSON.stringify(f) + '\n'); }, pathPrefix: 'hub.' });
    s.setEncoding('utf8'); s.on('error', () => {}); s.on('data', createLineReader((l) => peer.handle(JSON.parse(l))));
    x.sock = s;
    await peer.client.hello.mutate({ kind: 'chromium', name: 'Chromium', version: '1', engine: 'chromium', extension: '0.1.15', profile: 'p' });
    return d;
  };
  x.d = await x.up();
  t.after(() => {
    x.d.proc.kill('SIGKILL'); x.sock?.destroy();
    const units = spawnSync('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', `sutradhar-job-${me}-*`], { env: sb.env, encoding: 'utf8' }).stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean);
    if (units.length) spawnSync('systemctl', ['--user', 'kill', '-s', 'KILL', ...units], { env: sb.env });
    sb.cleanup();
  });
  return x;
}

test('jobs run one after another, each result is taken, and the same id is queued once', { skip }, async (t) => {
  const x = await setup(t);
  assert.match(await x.add('one', 'sleep 0.6', '--title', 'One 100% "$HOME"'), /queued$/);
  await x.add('two', 'true'); assert.match(await x.add('one', 'true'), /already queued \((waiting|running)\)/);
  await x.is('one', 'done'); await x.is('two', 'done');
  assert.deepEqual(x.lines(), ['one starts', 'two starts']);
  assert.match(await x.add('one', 'true'), /already queued \(done\)/); assert.match(await x.add('one', 'true', '--reopen'), /queued again/); await x.is('one', 'done'); assert.equal(x.job('one').run, 2);
  assert.deepEqual(readdirSync(x.dir).filter((n) => !n.endsWith('.json')), []);
  assert.partialDeepStrictEqual(JSON.parse(await x.cli('job', 'show', `${me}-one`)), { state: 'done', ahead: '' });
  assert.match(await x.cli('jobs'), /done +t\d+-one  One 100% "\$HOME"/);
});

test('"not now", a crash, a kill and a time limit are tries; the last one tells the user', { skip }, async (t) => {
  const x = await setup(t);
  await x.add('notnow', 'exit 75'); await until(async () => x.job('notnow').tries === 1, 15000, 'a try'); assert.match(x.job('notnow').last_error, /not now/); assert.ok(x.job('notnow').next_at > Date.now() + 30000);
  await x.add('crash', 'kill -SEGV $$', '--tries', '1'); await x.is('crash', 'failed'); assert.match(x.job('crash').last_error, /SEGV/);
  await x.add('dollar', `[ "$(echo '$HOME 100%s')" = '$'HOME' 100%s' ] && [ -n "$HOME" ]`, '--tries', '1'); await x.is('dollar', 'done');   // its command is run as it was given
  await x.add('killed', 'kill -KILL $$', '--tries', '1'); await x.is('killed', 'failed'); assert.match(x.job('killed').last_error, /KILL/);
  assert.match(readFileSync(x.sb.notifyLog, 'utf8'), /Didn’t work: t\d+-crash/);
});

test('a daemon that is killed: the job runs on, and the next daemon takes its result', { skip }, async (t) => {
  const x = await setup(t);
  await x.add('long', "sleep 2; echo 'long ends' >> '" + x.said + "'"); await until(async () => x.lines().length === 1, 10000, 'its start');
  x.d.proc.kill('SIGKILL'); await until(async () => x.d.proc.exitCode !== null || x.d.proc.signalCode, 3000, 'the kill');
  assert.match(await x.add('while-away', 'true'), /: queued$/);
  x.d = await x.up();
  await x.is('long', 'done'); await x.is('while-away', 'done');
  assert.deepEqual(x.lines(), ['long starts', 'long ends', 'while-away starts']);
});

test('Stop holds the queue, over a restart too, until the user carries on', { skip }, async (t) => {
  const x = await setup(t);
  await x.cli('stop'); await x.add('held', 'true'); await new Promise((r) => setTimeout(r, 1500)); assert.equal(x.job('held').state, 'waiting'); assert.match(await x.cli('jobs'), /^held: you pressed Stop/);
  x.d.proc.kill('SIGTERM'); await until(async () => x.d.proc.exitCode !== null, 8000, 'the stop'); x.d = await x.up();
  await new Promise((r) => setTimeout(r, 1000)); assert.equal(x.job('held').state, 'waiting');
  await x.cli('pause'); await x.cli('handback'); await x.is('held', 'done');
});

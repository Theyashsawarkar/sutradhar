import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sutradhar-open-'));
process.env.XDG_STATE_HOME = dir; process.env.XDG_CONFIG_HOME = dir; process.env.XDG_RUNTIME_DIR = dir;
const opened = join(dir, 'opened'), script = join(dir, 'open.sh');
writeFileSync(script, `#!/bin/sh\necho x >> "${opened}"\n`, { mode: 0o755 });
process.env.SUTRADHAR_BROWSER_LAUNCH = script;   // never the real browser
process.env.SUTRADHAR_BROWSER = 'zen';
const { ensureBrowser, isRunning } = await import('../../packages/daemon/src/browser.ts');
const { browserKind } = await import('../../packages/daemon/src/home.ts');
const { D } = await import('../../packages/daemon/src/state.ts');
const times = () => (existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n').length : 0);
const connect = (id = 'zen') => D.browsers.set(id, { id, hello: { kind: id }, connectedAt: Date.now() } as any);

beforeEach(() => { rmSync(opened, { force: true }); D.browsers.clear(); process.env.SUTRADHAR_BROWSER_RUNNING = '0'; process.env.SUTRADHAR_BROWSER_WAIT_MS = '1500'; });
afterEach(() => { D.browsers.clear(); });

describe('one browser, however many ask', () => {
  it('opens one for agents that ask at the same moment, and all get it', async () => {
    const asks = [ensureBrowser(), ensureBrowser(), ensureBrowser()];
    setTimeout(() => connect(), 300);
    expect(await Promise.all(asks)).toEqual(['zen', 'zen', 'zen']);
    expect(times()).toBe(1);
  });
  it("uses the user's own when it's connected; another browser doesn't count as it", async () => {
    connect('chrome'); connect('zen'); expect(await ensureBrowser()).toBe('zen'); expect(times()).toBe(0);
    D.browsers.delete('zen'); setTimeout(() => connect(), 300);
    expect(await ensureBrowser()).toBe('zen'); expect(times()).toBe(1);
  });
  it('waits for a browser that is open and still connecting, and never opens a second', async () => {
    process.env.SUTRADHAR_BROWSER_RUNNING = '1';
    setTimeout(() => connect(), 300); expect(await ensureBrowser()).toBe('zen'); expect(times()).toBe(0);
    D.browsers.clear(); process.env.SUTRADHAR_BROWSER_WAIT_MS = '200';
    await expect(ensureBrowser()).rejects.toThrow(/open, but its sutradhar extension/); expect(times()).toBe(0);
  });
  it('says so when it never connects, and a later ask tries again', async () => {
    process.env.SUTRADHAR_BROWSER_WAIT_MS = '200';
    await expect(ensureBrowser()).rejects.toThrow(/didn't connect/);
    process.env.SUTRADHAR_BROWSER_WAIT_MS = '1500'; setTimeout(() => connect(), 300);
    expect(await ensureBrowser()).toBe('zen'); expect(times()).toBe(2);
  });
  it('a command that cannot start is an error, not a hang', async () => {
    process.env.SUTRADHAR_BROWSER_LAUNCH = join(dir, 'missing');
    await expect(ensureBrowser()).rejects.toThrow(); process.env.SUTRADHAR_BROWSER_LAUNCH = script;
  });
  it('tells a real window from a headless one and from other programs', () => {
    delete process.env.SUTRADHAR_BROWSER_RUNNING;
    const proc = join(dir, 'proc'); mkdirSync(proc, { recursive: true });
    const put = (pid: string, ...argv: string[]) => { mkdirSync(join(proc, pid), { recursive: true }); writeFileSync(join(proc, pid, 'cmdline'), argv.join('\0') + '\0'); };
    put('10', '/usr/bin/vim', 'zen.txt'); put('11', '/opt/zen/zen-bin', '--headless');
    expect(isRunning('zen', proc)).toBe(false);
    // helpers and neighbours that only look like it
    put('13', '/usr/bin/zenity', '--info'); put('14', '/opt/zen/zen-bin', '-contentproc', '-childID', '1');
    put('15', '/opt/code/chrome_crashpad_handler', '--no-rate-limit'); put('16', '/opt/google/chrome/chrome', '--type=renderer');
    expect([isRunning('zen', proc), isRunning('chrome', proc)]).toEqual([false, false]);
    put('18', '/usr/lib/chromium/chromium --type=zygote'); expect(isRunning('chromium', proc)).toBe(false);
    put('19', '/usr/lib/chromium/chromium --ozone-platform=wayland https://a.example/'); expect(isRunning('chromium', proc)).toBe(true);
    put('17', '/opt/microsoft/msedge/msedge'); expect(isRunning('edge', proc)).toBe(true);
    put('12', '/opt/zen/zen-bin'); expect(isRunning('zen', proc)).toBe(true); expect(isRunning('chrome', proc)).toBe(false);
    expect(browserKind('zen-browser.desktop')).toBe('zen'); expect(browserKind('google-chrome.desktop')).toBe('chrome'); expect(browserKind('')).toBe('');
  });
});

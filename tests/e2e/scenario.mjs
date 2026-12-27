// The same end-to-end checks for every browser engine.

import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { agent, fixtures, ROOT, sandbox, startDaemon, until } from './harness.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const pngSize = (b64) => { const b = Buffer.from(b64, 'base64'); return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }; };
/** The middle of what is pure red in a PNG. */
function findRed(b64, { width }) {
  const px = execFileSync('ffmpeg', ['-v', 'error', '-i', '-', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { input: Buffer.from(b64, 'base64'), maxBuffer: 1e8 });
  let n = 0, x = 0, y = 0;
  for (let i = 0; i < px.length; i += 3) if (px[i] > 240 && px[i + 1] < 20 && px[i + 2] < 20) { n++; x += (i / 3) % width; y += Math.floor(i / 3 / width); }
  if (!n) throw new Error('nothing red in the picture');
  return { x: x / n, y: y / n };
}

const ONLY = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY, 'i') : null;
const only = (t, name, fn) => t.test(name, { skip: !!(ONLY && !ONLY.test(name) && name !== 'connects and navigates') }, fn);

export async function scenario(t, { launch, engine, home = 'chromium' }) {
  const sb = sandbox();
  sb.env.SUTRADHAR_BROWSER = home;
  const site = await fixtures();
  mkdirSync(join(sb.env.XDG_CONFIG_HOME, 'sutradhar'), { recursive: true });
  writeFileSync(join(sb.env.XDG_CONFIG_HOME, 'sutradhar/config.toml'), '[sites."localhost"]\neval = "deny"\n');
  const daemon = startDaemon(sb);
  await until(() => existsSync(sb.env.SUTRADHAR_SOCKET), 5000, 'daemon socket');
  const browser = launch(sb);
  let a;
  t.after(() => { try { a?.socket.destroy(); } catch {} browser.kill(); daemon.kill(); site.close(); sb.cleanup(); });

  a = await agent(sb);
  const c = a.client;
  const listed = await until(async () => { const r = await c.browsers.mutate({}); return r.includes('*') ? r : null; }, 40000, `browser to connect\n${browser.stderr().slice(-2000)}\n${daemon.stderr()}`);
  await t.test('the host names the browser\'s own process, so a restart can be told from an update', async () => {
    const run = /"event":"connected".*"run":"(\d+):(\d+)\//.exec(readFileSync(join(sb.env.XDG_STATE_HOME, 'sutradhar/log.jsonl'), 'utf8'));
    assert.ok(run, 'process and start time are known');
    const args = readFileSync(`/proc/${run[1]}/cmdline`, 'utf8');
    assert.ok(/profile/.test(args) && !/--type=|-contentproc/.test(args), `the main process, not a helper: ${args.replaceAll('\0', ' ').slice(0, 160)}`);
  });
  const snap = async (o = {}) => c.snapshot.query(o);
  const act = async (steps, o = {}) => c.act.mutate({ steps, ...o });
  const text = async (sel) => (await c.find.query({ query: sel, limit: 1 }));
  const page = async () => c.page_text.query({ all: true });

  await only(t, 'connects and navigates', async () => {
    assert.match(listed, engine === 'gecko' ? /(zen|firefox)/ : /(chromium|chrome|brave)/);
    const r = await c.navigate.mutate({ url: site.url + '/' });
    assert.match(r, /loaded: Fixture home/);
    const tabs = await c.tabs.query({});
    assert.match(tabs, /\[yours · sutra\] Fixture home/, 'its tabs live in the sutra group');
    // Side by side: sutradhar's tab opened in the background, the user's tab stays in front.
    assert.doesNotMatch(tabs, /^\d+\*\s+\[yours/m, tabs);
  });

  await only(t, 'snapshot shows roles, refs, frames and shadow DOM', async () => {
    await until(async () => (await snap()).includes('frame clicked') || (await snap()).includes('Frame button'), 10000, 'iframe content');
    const s = await snap();
    assert.match(s, /heading "Fixture home"/);
    assert.match(s, /button "Add one" \[ref=e\d+\]/);
    assert.match(s, /textbox "Full name" \[ref=e\d+\]/);
    assert.match(s, /combobox "Country"/);
    assert.match(s, /button "Open shadow button"/);
    assert.match(s, /button "Closed shadow button"/);
    assert.match(s, /button "Frame button" \[ref=f\d+:e\d+\]/);
    assert.match(s, /clickable "Fancy div button"|button "Fancy div button"/);
  });

  await only(t, 'click, type into a controlled input, select, check, fill, submit', async () => {
    const r = await act([
      { do: 'click', text: 'Add one' }, { do: 'click', text: 'Add one' },
      { do: 'type', selector: '#name', value: 'Asha Rao' },
      { do: 'fill', fields: [{ selector: '#email', value: 'asha@example.com' }, { selector: '#country', value: 'Nepal' }, { selector: '#agree', value: true }, { selector: '#hidden-check', value: true }] },
      { do: 'type', selector: '#bio', value: 'line one' },
      { do: 'type', selector: '#editor', value: 'rich text' },
      { do: 'click', text: 'Save profile' },
    ]);
    assert.doesNotMatch(r, /FAILED/, r);
    const p = await page();
    assert.match(p, /\b2\b/);
    assert.match(p, /state:Asha Rao/);
    assert.match(p, /saved Asha Rao asha@example.com np true true line one rich text/);
  });

  await only(t, 'rich editors keep every line (ProseMirror-like model)', async () => {
    const r = await act([{ do: 'type', selector: '#model-editor', value: 'first line\nsecond line\nthird' }]);
    assert.doesNotMatch(r, /FAILED/, r);
    await until(async () => /model:first line\|second line\|third/.test(await page()), 5000, 'all three lines in the model');
  });

  await only(t, 'div buttons, shadow DOM and cross-origin frame clicks', async () => {
    let r = await act([{ do: 'click', text: 'Fancy div button' }, { do: 'click', text: 'Closed shadow button' }]);
    assert.doesNotMatch(r, /FAILED/, r);
    assert.match(await page(), /closed clicked/);
    const s = await snap();
    const ref = /button "Frame button" \[ref=(f\d+:e\d+)\]/.exec(s)[1];
    r = await act([{ do: 'click', ref }]);
    assert.doesNotMatch(r, /FAILED/, r);
    const after = await snap();
    assert.match(after, /frame clicked/);
  });

  await only(t, 'dialogs never block, and can be accepted', async () => {
    let r = await act([{ do: 'click', text: 'Show alert' }]);
    assert.match(r, /dialog: alert "Hello"/);
    r = await act([{ do: 'click', text: 'Ask yes or no' }]);
    assert.match(await page(), /confirm:false/);
    await c.dialog.mutate({ accept: true });
    await act([{ do: 'click', text: 'Ask yes or no' }]);
    assert.match(await page(), /confirm:true/);
    await c.dialog.mutate({ accept: true, text: 'Meera' });
    await act([{ do: 'click', text: 'Ask prompt' }]);
    assert.match(await page(), /prompt:Meera/);
  });

  await only(t, 'covered elements are reported, not clicked blindly', async () => {
    const r = await act([{ do: 'click', selector: '#covered' }]);
    assert.match(r, /covered by/);
  });

  await only(t, 'hover, scroll to the bottom, keys', async () => {
    let r = await act([{ do: 'hover', selector: '#hoverme' }]);
    assert.doesNotMatch(r, /FAILED/, r);
    assert.match(await page(), /hovered/);
    r = await act([{ do: 'scroll', direction: 'down', amount: 'end' }, { do: 'click', text: 'At the bottom' }]);
    assert.doesNotMatch(r, /FAILED/, r);
    assert.match(await page(), /bottom clicked/);
    r = await act([{ do: 'press', selector: '#name', keys: 'Control+a' }, { do: 'press', keys: 'Backspace' }]);
    assert.doesNotMatch(r, /FAILED/, r);
  });

  await only(t, 'upload a file and drag and drop', async () => {
    let r = await act([{ do: 'upload', selector: '#file', paths: [join(ROOT, 'tests/fixtures/upload.txt')] }]);
    assert.doesNotMatch(r, /FAILED/, r);
    await until(async () => /upload\.txt 13 hello upload/.test(await page()), 5000, 'file result');
    r = await act([{ do: 'upload', text: 'Attach photo', paths: [join(ROOT, 'tests/fixtures/upload.txt')] }]);
    assert.match(r, /no file picker opened/, r);
    await until(async () => /photo upload\.txt/.test(await page()), 5000, 'picker interception');
    r = await act([{ do: 'drag', from: { selector: '#dragme' }, to: { selector: '#dropzone' } }]);
    assert.doesNotMatch(r, /FAILED/, r);
    assert.match(await page(), /dropped payload/);
  });

  await only(t, 'console and network', async () => {
    const con = await c.console_read.query({});
    assert.match(con, /fixture loaded/);
    assert.match(con, /\[error\] fixture error line/);
    const net = await c.network_read.query({ pattern: 'data.json' });
    assert.match(net, /GET 200 .*data\.json/);
  });

  await only(t, 'network rules: block, mock, clear (testing tools)', async () => {
    await c.navigate.mutate({ url: site.url + '/' });
    await c.network_rules.mutate({ action: 'add', rule: { match: '/data.json', type: 'block' } });
    await act([{ do: 'click', text: 'Load data' }]);
    await until(async () => /load failed/.test(await page()), 5000, 'blocked request');
    await c.network_rules.mutate({ action: 'clear' });
    await c.network_rules.mutate({ action: 'add', rule: { match: '/data.json', type: 'mock', body: '{"items":[7,8,9]}' } });
    await act([{ do: 'click', text: 'Load data' }]);
    await until(async () => /items 7,8,9/.test(await page()), 5000, 'mocked response');
    assert.match(await c.network_rules.mutate({ action: 'list' }), /mock \/data\.json .*1 hit/);
    await c.network_rules.mutate({ action: 'clear' });
    await act([{ do: 'click', text: 'Load data' }]);
    await until(async () => /items 1,2,3/.test(await page()), 5000, 'real response again');
  });

  await only(t, 'where scripts are off, a made-up answer is too', async () => {
    const off = site.url.replace('127.0.0.1', 'localhost'), rule = { match: 'data.json', type: 'mock', body: '{"items":["made up"]}' };
    const answer = async () => { await c.act.mutate({ steps: [{ do: 'click', selector: '#load' }] }); await new Promise((r) => setTimeout(r, 400)); return c.page_text.query({ all: true }); };
    await c.navigate.mutate({ url: off + '/' });
    await assert.rejects(c.eval_js.mutate({ why: 'test', code: '1' }), /turned this off/);
    await assert.rejects(c.network_rules.mutate({ action: 'add', rule }), /turned this off/);
    await c.network_rules.mutate({ action: 'add', rule: { match: 'nothing-here', type: 'block' } });   // blocking runs nothing
    // allowed on one site, it doesn't follow the tab to the other
    try {
      await c.navigate.mutate({ url: site.url + '/' });
      await c.network_rules.mutate({ action: 'add', rule });
      assert.match(await answer(), /made/);
      await c.navigate.mutate({ url: off + '/' });
      assert.doesNotMatch(await answer(), /made/);
    } finally { await c.network_rules.mutate({ action: 'clear' }); }
  });

  await only(t, 'site notes travel with the site', async () => {
    assert.match(await c.site_notes.mutate({ site: '127.0.0.1', add: 'Fixture: "Load data" fetches /data.json' }), /Load data/);
    const r = await c.navigate.mutate({ url: site.url + '/page2.html' });
    assert.match(r, /Notes for 127\.0\.0\.1/);
    await c.navigate.mutate({ action: 'back' });
  });

  await only(t, 'pause: steps wait while the user has control', async () => {
    const { connectRaw } = await import('../../packages/daemon/src/client.ts');
    const { createPeer } = await import('../../packages/protocol/src/rpc.ts');
    const sock = await connectRaw();
    const admin = createPeer({ send: (f) => sock.write(JSON.stringify(f) + '\n'), pathPrefix: 'admin.' });
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { admin.handle(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    await admin.client.pause.mutate();
    let done = false;
    const p = c.act.mutate({ steps: [{ do: 'click', text: 'Add one' }] }).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(done, false, 'the step waited while paused');
    await admin.client.handback.mutate();
    const r = await p;
    assert.doesNotMatch(r, /FAILED/, r);
    sock.destroy();
  });

  await only(t, 'screenshots', async () => {
    const shot = await c.screenshot.query({});
    assert.ok(shot.image.data.length > 1000);
    const full = await c.screenshot.query({ full: true, format: 'png' });
    assert.equal(full.image.mime, 'image/png');
    // A picture is about 1,000 wide on any display, shows where the page is scrolled to, and its scale hits the point it shows.
    await c.navigate.mutate({ url: site.url + '/point.html' });
    const view = JSON.parse(await c.eval_js.mutate({ why: 'test', code: '({ w: innerWidth, h: innerHeight })' }));
    for (const [detail, most] of [['normal', 1024], ['high', 1600]]) {
      const p = await c.screenshot.query({ format: 'png', detail }), size = pngSize(p.image.data), wide = Math.min(most, view.w);
      assert.ok(Math.abs(size.width - wide) <= 1, `${detail}: ${size.width} wide, not ${wide}`);
      assert.ok(Math.abs(p.image.width - size.width) <= 1); assert.ok(Math.abs(p.image.height - size.height) <= 1);
      if (view.w <= most) { assert.equal(p.note, undefined); continue; }
      const k = +/by ([\d.]+)$/.exec(p.note)[1], red = findRed(p.image.data, size);
      await act([{ do: 'click', x: Math.round(red.x * k), y: Math.round(red.y * k) }]);
      assert.match(await page(), /hit 1/);
    }
    const el = await c.screenshot.query({ format: 'png', ref: /button "Point".*?\[ref=(e\d+)\]/.exec(await snap())[1] });
    assert.deepEqual([pngSize(el.image.data).width, el.note], [40, undefined]);
  });

  await only(t, 'payment fields and pay buttons are handed to the user', async () => {
    await c.navigate.mutate({ url: site.url + '/pay.html' });
    // The user "does it" and presses Done in the notification.
    sb.setAnswer('done');
    const r = await act([{ do: 'type', selector: '#cc', value: '4111111111111111' }], { why: 'buy the test item' });
    assert.match(r, /handoff-done/);
    const notes = readFileSync(sb.notifyLog, 'utf8');
    assert.match(notes, /sutradhar needs you/);
    assert.doesNotMatch(notes, /tester/, 'the agent is never named to the user');
    const s = await snap();
    assert.doesNotMatch(s, /4111111111111111/, 'the agent never typed the card number');   // (the page's address holds a random port)
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#cc').value" }), '""');
    sb.setAnswer('declined');
    const r2 = await act([{ do: 'click', text: 'Pay now' }]);
    assert.match(r2, /handoff-declined/);
    assert.match(await page(), /not paid/);
    // An ordinary field on the same page is fine.
    sb.setAnswer(null);
    const r3 = await act([{ do: 'type', selector: '#coupon', value: 'SAVE10' }]);
    assert.doesNotMatch(r3, /FAILED|handoff/, r3);
  });

  await only(t, 'no way around the handoff: keyboard, labels, options, points in a frame, our own card', async () => {
    await c.navigate.mutate({ url: site.url + '/pay.html' });
    sb.setAnswer('declined');
    const refused = async (steps, name) => { const r = await act(steps); assert.match(r, /handoff-declined/, `${name}: ${r}`); };
    await refused([{ do: 'focus', selector: '#paybtn' }, { do: 'press', keys: 'Enter' }], 'Enter on a focused pay button');
    await refused([{ do: 'focus', selector: '#pw' }, { do: 'press', keys: 'h' }], 'a key into a focused password field');
    await refused([{ do: 'type', selector: 'label:nth-of-type(2)', value: 'hunter2' }], "typing on a password field's label");
    await refused([{ do: 'select', selector: '#coupon', value: 'Pay now' }], 'a pay button picked as an "option"');
    await refused([{ do: 'type', selector: '#paybtn', value: 'x' }], 'typing on the pay button');
    await refused([{ do: 'upload', selector: '#paybtn', paths: [join(ROOT, 'tests/fixtures/upload.txt')] }], 'uploading through the pay button');
    await refused([{ do: 'press', selector: '#coupon', keys: 'Enter' }], "Enter in a field of the pay button's form");
    await refused([{ do: 'type', selector: '#coupon', value: 'A', submit: true }], 'typing with submit');
    await refused([{ do: 'type', selector: '#coupon', value: 'A\n' }], 'a newline typed into it');
    await refused([{ do: 'fill', fields: [{ selector: '#coupon', value: 'B\n' }] }], 'a newline in a fill');
    const held = await act([{ do: 'focus', selector: '#paybtn' }, { do: 'press', selector: 'h1', keys: 'Enter' }]);
    assert.ok(/handoff-declined/.test(held) || engine === 'gecko', `a key aimed at what can't take it: ${held}`);
    await act([{ do: 'focus', selector: '#pw' }, { do: 'press', selector: 'h1', keys: 'h' }]).catch(() => {});
    await act([{ do: 'focus', selector: '#pw' }, { do: 'type', selector: '#coupon', value: 'x', clear: true }]);
    await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#coupon').disabled = true" });
    await act([{ do: 'focus', selector: '#pw' }, { do: 'type', selector: '#coupon', value: 'hunter2', force: true }]);
    await act([{ do: 'focus', selector: '#pw' }, { do: 'press', selector: '#coupon', keys: 'h' }]);
    await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#coupon').disabled = false" });
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#pw').value.length" }), '0');
    assert.match(await page(), /not paid/);
    // Moving around needs nobody.
    assert.doesNotMatch(await act([{ do: 'focus', selector: '#paybtn' }, { do: 'press', keys: 'Tab' }]), /handoff|FAILED/);
    await c.navigate.mutate({ url: site.url + '/pay-embedded.html' });
    const at = JSON.parse(await c.eval_js.mutate({ why: 'test', code: "(()=>{const f=document.querySelector('#gateway');const r=f.getBoundingClientRect();const b=f.contentDocument.querySelector('#paybtn').getBoundingClientRect();return {x:Math.round(r.left+7+b.left+b.width/2),y:Math.round(r.top+7+b.top+b.height/2)}})()" }));
    await refused([{ do: 'click', ...at }], 'a point on the pay button in an embedded page');
    await c.navigate.mutate({ url: site.url + '/pay-framed.html' });
    await refused([{ do: 'click', selector: '#button' }], 'a frame that is one pay button, by selector');
    await refused([{ do: 'click', x: 200, y: 260 }], 'the same, drawn twice as big');
    assert.match(await act([{ do: 'click', selector: '#turned' }]), /can't see what is there/);
    assert.doesNotMatch(await c.eval_js.mutate({ why: 'test', code: "[...document.querySelectorAll('iframe')].map((f)=>f.contentDocument.title).join()" }), /paid/);
    await c.navigate.mutate({ url: site.url + '/pay-embedded.html' });
    // While a card is up, the agent can't answer it.
    sb.setAnswer(null);
    const waiting = c.handoff.mutate({ task: 'Log in', timeoutMinutes: 0.1 });
    await new Promise((r) => setTimeout(r, 1500));
    for (const query of ['Done', 'I Won’t', 'Allow']) assert.equal(await c.find.query({ query }), 'nothing matched');
    assert.match(await act([{ do: 'click', text: 'Shop' }]), /waiting for the user/);
    assert.match(await waiting, /^timeout/);
    // Nor in the middle of a long step that began before it: its last clicks land where the card's buttons are.
    await c.navigate.mutate({ url: site.url + '/' });
    const spots = []; for (let y = 560; y < 900; y += 24) for (let x = 900; x < 1270; x += 40) spots.push({ x, y, value: true });
    const long = act([{ do: 'fill', fields: [...Array.from({ length: 80 }, () => ({ selector: '#name', value: 'some words' })), ...spots] }]);
    await new Promise((r) => setTimeout(r, 200));
    const card = c.handoff.mutate({ task: 'Log in', timeoutMinutes: 0.1 });
    assert.match(await long, /waiting for the user/);
    assert.match(await card, /^timeout/);
  });

  await only(t, 'what a step really presses is what counts: wrappers, labels, odd key names, second clicks, objects', async () => {
    const said = async () => (await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#said').textContent" }));
    sb.setAnswer('declined');
    const never = async (steps, name) => {
      await c.navigate.mutate({ url: site.url + '/pay-tricks.html' });
      const r = await act(steps);
      assert.doesNotMatch(await said(), /PAID/, `${name}: ${r}`);
      return r;
    };
    assert.match(await never([{ do: 'click', selector: '#wrap' }], 'a box around the button'), /handoff-declined/);
    await never([{ do: 'type', selector: '#wrap', value: 'x' }], 'typing on that box');
    assert.match(await never([{ do: 'click', selector: '#lab' }], "the button's label"), /handoff-declined/);
    for (const keys of ['Enter ', ' Enter', 'Shift + Enter', 'Space ', ' ', 'Return', 'KP_Enter']) await never([{ do: 'focus', selector: '.pay' }, { do: 'press', keys }], `the key ${JSON.stringify(keys)}`);
    await never([{ do: 'focus', selector: '.pay' }, { do: 'type', selector: '#off', value: ' ', force: true }], 'a space typed at a field that is off');
    await never([{ do: 'click', selector: '#twice', count: 2 }], 'a button that turns into Pay between two clicks');
    await never([{ do: 'press', selector: '#note', keys: 'Enter' }], 'a card form whose card field only its label names');
    for (const id of ['d1', 'd2', 's3', 'd4', 'd5', 'i6', 'd7', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'm1', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'deep', 'm12', 'm13', 'm14', 'm15', 'n1', 'n2', 'n3', 'p1', 'p1t', 'p2t', 'p3', 'p4t', 'p7', 'p8', 'p9', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11']) assert.match(await never([{ do: 'click', selector: `#${id}` }], `a button that isn't a <button> (${id})`), /handoff-declined/);
    await never([{ do: 'focus', selector: '#d2' }, { do: 'press', keys: 'Enter' }], 'Enter on one');
    assert.match(await never([{ do: 'type', selector: '#m7', value: '9' }], 'a pay slider set by value'), /handoff-declined/);
    assert.match(await never([{ do: 'focus', selector: '#m7' }, { do: 'press', keys: 'End' }], 'or by key'), /handoff-declined/);
    await c.navigate.mutate({ url: site.url + '/pay-tricks.html' });
    const inner = await c.snapshot.query({}), at = inner.indexOf('Pay now', inner.indexOf('Continue')); assert.ok(at > 0);
    for (const ref of [...inner.matchAll(/button \[ref=(e\d+)\]/g)].map((m) => m[1])) assert.match(await act([{ do: 'click', ref }]), /handoff-declined/, `a component's nameless button by its ref (${ref})`);
    for (const id of ['m1', 'm2']) {   // by point, as an agent that works from a picture does
      await c.navigate.mutate({ url: site.url + '/pay-tricks.html' }); await act([{ do: 'scroll', selector: `#${id}` }]);
      const p = JSON.parse(await c.eval_js.mutate({ why: 'test', code: `(()=>{const r=document.querySelector('#${id}').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()` }));
      assert.match(await act([{ do: 'click', ...p }]), /handoff-declined/, `a drawn component at a point (${id})`); assert.doesNotMatch(await said(), /PAID/);
    }
    assert.doesNotMatch(await act([{ do: 'select', selector: '#month', value: 'June' }]), /FAILED/, 'a drop-down pays nothing');
    await act([{ do: 'click', selector: '#milkt' }]); assert.match(await said(), /milk/, 'a thing on a list');
    await act([{ do: 'click', selector: '#srct' }]); assert.match(await said(), /folder/, 'a folder is not what is in it');
    const next = /^(\S+)/.exec(await c.find.query({ query: 'Next picture' }))[1];
    await act([{ do: 'click', ref: next }]); assert.match(await said(), /next/, "a component's label isn't each of its buttons'");
    for (const [id, name] of [['shoes', 'a product card with a Buy button on it'], ['news', "a news link whose teaser says pay"], ['slip', 'a mail about a pay slip'], ['wire', 'a link whose title mentions a transfer'], ['row1', 'a row of a statement'], ['row2', 'another'], ['p5', 'a link without an address'], ['p6', 'an element named a button'], ['p10', 'one of a group with Buy in it'], ['p12', 'a link on a card that mentions buying'], ['p13', 'a button on it'], ['back', 'a button in a component called Checkout']]) {
      await act([{ do: 'click', selector: `#${id}` }]); assert.match(await said(), new RegExp(id), name);
    }
    assert.doesNotMatch(await act([{ do: 'click', selector: '#p11' }]), /handoff/, 'plain text in such a group');
    await act([{ do: 'click', selector: '#row2c' }]); assert.match(await said(), /row2/, 'the very cell that says Transfer');
    assert.match(await act([{ do: 'click', selector: '#shoesbuy' }]), /handoff-declined/, 'but the button on the card');
    assert.doesNotMatch(await act([{ do: 'check', selector: '.todo' }]), /FAILED/, 'an item that goes away when ticked');
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelectorAll('.todo').length + ',' + document.querySelectorAll('.todo:checked').length" }), '"1,0"');
    await act([{ do: 'click', selector: '#prose' }]); assert.match(await said(), /read/);
    await act([{ do: 'click', selector: '#card' }]); assert.match(await said(), /card/);
    await act([{ do: 'click', selector: '#next' }]); assert.match(await said(), /signed in/, 'a login code is not a card');
    await never([{ do: 'click', selector: '#obj' }], 'a page in an <object>');
    assert.notEqual(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#obj').contentDocument.title" }), '"paid"');
    // and what is nobody's to stop, works
    assert.doesNotMatch(await act([{ do: 'check', selector: '#cb' }]), /FAILED/);
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#cb').checked" }), 'true');
    assert.doesNotMatch(await act([{ do: 'check', selector: '#slow' }]), /FAILED/);
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#slow').checked + ',' + document.querySelector('#sent').textContent" }), '"true,1"');
    await act([{ do: 'click', selector: '#own' }]);
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#owncb').checked" }), 'true', 'a label the page handles itself, once');
    assert.doesNotMatch(await act([{ do: 'click', selector: '#corner' }]), /FAILED/, 'a button under the pill');
    assert.match(await said(), /corner/);
    const wrote = () => c.eval_js.mutate({ why: 'test', code: "document.querySelector('#ed').contentDocument.body.textContent" });
    assert.doesNotMatch(await act([{ do: 'click', selector: '#ed' }, { do: 'press', keys: 'h' }]), /FAILED/); assert.match(await wrote(), /h/);
    assert.doesNotMatch(await act([{ do: 'type', selector: '#ed', value: 'ello there' }]), /FAILED/); assert.match(await wrote(), /ello there/);
    // frames that look the same are told apart
    await c.navigate.mutate({ url: site.url + '/frames-alike.html' });
    for (const name of ['Beta', 'Gamma', 'Alpha']) {
      const ref = /^(\S+)/.exec(await c.find.query({ query: name }))[1];
      assert.doesNotMatch(await act([{ do: 'click', ref }]), /FAILED/); assert.match(await c.tabs.query({}), new RegExp(`pressed ${name}`));
    }
    sb.setAnswer(null);
  });

  await only(t, 'a search box swapped while typed into, and an editor that loses the focus', async () => {
    await c.navigate.mutate({ url: site.url + '/moving.html' });
    assert.doesNotMatch(await act([{ do: 'type', selector: '#q', value: 'blue shoes', submit: true }]), /FAILED/);
    assert.match(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#found').textContent" }), /found blue shoes/);
    sb.setAnswer('declined');   // swapped into a form that pays: Enter there is the user's
    await act([{ do: 'type', selector: '#coup', value: 'AB\n' }]).catch(() => {});
    assert.doesNotMatch(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#found').textContent" }), /PAID/);
    sb.setAnswer(null);
    assert.match(await act([{ do: 'type', selector: '#draft', value: 'xyz' }]), /FAILED.*moved the focus/, 'and the agent is told');
    assert.match(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#draft').innerHTML" }), /<b>bold<\/b>/, 'the draft keeps its formatting');
  });

  await only(t, 'a form that is sent: the next step is on the next page, however slow the server', async () => {
    for (const wait of [0, 40, 150, 700]) for (const how of ['click', 'enter']) {
      await c.navigate.mutate({ url: `${site.url}/wizard.html?wait=${wait}` });
      const next = how === 'click' ? { do: 'click', selector: '#next' } : { do: 'press', selector: '#v', keys: 'Enter' };
      const r = await act([{ do: 'type', selector: '#v', value: 'one' }, next, { do: 'type', selector: '#v', value: 'two' }, next]);
      assert.match(r, /now: Wizard step 3/, `${how}, ${wait} ms: ${r}`);
      assert.match(await page(), /got: one\\?\|two/, `${how}, ${wait} ms`);
    }
    // and a page that leaves on its own a moment after the click (Firefox slows a background page's timers to one a second)
    await c.navigate.mutate({ url: site.url + '/once.html?late=60' });
    if (engine !== 'gecko') assert.match(await act([{ do: 'click', selector: '#go' }]), /now: Publish — .*n=1/);
  });

  await only(t, 'dates, colours, sliders; pages laid out the modern way; honest answers', async () => {
    const at = await c.navigate.mutate({ url: site.url + '/values.html' }); assert.match(at, /^loaded/);
    const value = (id) => c.eval_js.mutate({ why: 'test', code: `document.querySelector('#${id}').value` });
    for (const [id, v] of [['date', '2027-01-15'], ['time', '14:30'], ['dt', '2027-01-15T14:30'], ['month', '2027-02'], ['range', '8'], ['color', '#ff8800']]) {
      assert.doesNotMatch(await act([{ do: 'type', selector: `#${id}`, value: v }]), /FAILED/); assert.equal(await value(id), JSON.stringify(v));
    }
    assert.match(await act([{ do: 'type', selector: '#date', value: '15/01/2027' }]), /FAILED.*takes a value like 2027-01-31/); assert.equal(await value('date'), '"2027-01-15"');
    assert.match(await act([{ do: 'type', selector: '#range', value: '80' }]), /FAILED.*nearest it takes is 10/);
    assert.match(await act([{ do: 'type', selector: '#ro', value: 'x' }]), /FAILED.*read-only/); assert.equal(await value('ro'), '"fixed"');
    await act([{ do: 'fill', fields: [{ selector: '#box', value: 'true' }] }]); await act([{ do: 'fill', fields: [{ selector: '#box', value: 'false' }] }]);
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#box').checked" }), 'false');
    const text = await c.page_text.query({ all: true });
    for (const words of ['first part', 'last part', 'The menu']) assert.match(text, new RegExp(words));
    assert.match(await snap(), /Last part/); assert.match(await c.find.query({ query: 'Far away' }), /Far away/);
    assert.doesNotMatch(await act([{ do: 'click', text: 'Far away' }]), /FAILED/);
    assert.match(await act([{ do: 'click', selector: '#wrapped' }]), /#wrapped/, 'a link over two lines');
    assert.match(await c.navigate.mutate({ url: 'http://127.0.0.1:39999/' }), /^couldn't load/);
    await assert.rejects(c.wait_for.query({}), /say what to wait for/);
    await c.navigate.mutate({ url: site.url + '/' });
  });

  await only(t, 'two steps at once in one tab take turns', async () => {
    await c.navigate.mutate({ url: site.url + '/pay.html' });
    const long = 'a coupon of many words '.repeat(12);
    const [typed] = await Promise.all([act([{ do: 'type', selector: '#coupon', value: long }]), new Promise((r) => setTimeout(r, 30)).then(() => act([{ do: 'focus', selector: '#pw' }]))]);
    assert.doesNotMatch(typed, /FAILED/);
    assert.equal(await c.eval_js.mutate({ why: 'test', code: "document.querySelector('#coupon').value.length + ',' + document.querySelector('#pw').value.length" }), JSON.stringify(`${long.length},0`));
  });

  await only(t, 'a click that must happen once does, also when it leaves the page', async () => {
    await c.navigate.mutate({ url: site.url + '/once.html' });
    await act([{ do: 'click', selector: '#go', once: true }]).catch((e) => assert.match(e.message, /may or may not/));
    await new Promise((r) => setTimeout(r, 1500));
    assert.match(await page(), /count \**n1/);
  });

  await only(t, 'a big page: quick steps, short snapshots, and its own logging stays quick', async () => {
    const loaded = await c.navigate.mutate({ url: site.url + '/big.html' });
    const ms = +/logged in (\d+)/.exec(loaded)[1];
    assert.ok(ms < 300, `console.log of 20,000 rows took the page ${ms} ms`);
    assert.match(await c.console_read.query({ pattern: 'rows' }), /rows \[\{"id":0,"name":"row 0"/);
    const timed = async (steps, limit, o) => { const t0 = Date.now(); const r = await act(steps, o); assert.doesNotMatch(r, /FAILED/, r); assert.ok(Date.now() - t0 < limit, `${JSON.stringify(steps)} took ${Date.now() - t0} ms`); return r; };
    await timed([{ do: 'hover', selector: '#hover' }], 900);
    await timed([{ do: 'scroll', direction: 'down' }, { do: 'scroll', direction: 'up' }], 1200);
    const r = await timed([{ do: 'click', selector: '#go' }], 1500, { snapshot: true });
    assert.match(r, /top of the page/); assert.ok(r.length < 12000, `${r.length} characters`);
    await timed([{ do: 'click', text: 'Far button' }], 3000);
    assert.match((await c.find.query({ query: 'Pressed far' })), /Pressed far/);
  });

  await only(t, 'send goes ahead without asking (only risky steps wait)', async () => {
    await c.navigate.mutate({ url: site.url + '/send.html' });
    const before = existsSync(sb.notifyLog) ? readFileSync(sb.notifyLog, 'utf8') : '';
    const r = await act([{ do: 'click', text: 'Send' }]);
    assert.doesNotMatch(r, /FAILED|denied|approved/, r);
    assert.match(await page(), /\bsent\b/);
    assert.equal(existsSync(sb.notifyLog) ? readFileSync(sb.notifyLog, 'utf8') : '', before, 'no notification for an ordinary step');
  });

  await only(t, 'tabs opened from an agent tab belong to it; others are off limits', async () => {
    await c.navigate.mutate({ url: site.url + '/' });
    const before = await c.tabs.query({});
    await act([{ do: 'click', text: 'New tab' }]);
    const after = await until(async () => { const x = await c.tabs.query({}); return /\[yours[^\]]*\] Opened tab/.test(x) ? x : null; }, 10000, 'popup tab');
    assert.ok(after.split('\n').length > before.split('\n').length);
    const foreign = /^(\d+)\*?\s+(?![\s[])/m.exec(after);
    if (foreign) await assert.rejects(c.snapshot.query({ tab: +foreign[1] }), /user's, not yours/);
  });

  await only(t, 'second page: markdown, waits, back', async () => {
    await c.navigate.mutate({ url: site.url + '/page2.html' });
    const md = await page();
    assert.match(md, /# Second page/);
    assert.match(md, /\| Asha \| 9 \|/);
    assert.match(await c.wait_for.query({ text: 'You made it' }), /there/);
    const back = await c.navigate.mutate({ action: 'back' });
    assert.match(back, /Fixture home|Opened tab|Compose/);
  });

  await only(t, 'the user sees a pointer and sutradhar, never the agent', async () => {
    await c.navigate.mutate({ url: site.url + '/' });
    // The pointer shows in a tab you can see (a hidden tab works without it).
    const cur = /current tab: (\d+)/.exec(await c.tabs.query({}))[1];
    await c.tab_focus.mutate({ tab: +cur });
    await act([{ do: 'click', text: 'Add one' }]);
    let r = await c.eval_js.mutate({ code: '!!document.querySelector("sutradhar-pointer")', why: 'test' });
    assert.match(r, /true/);
    // Over a modal dialog (the browser's top layer) the pointer must still be on top.
    await act([{ do: 'click', text: 'Open modal' }, { do: 'click', text: 'Inside modal' }]);
    assert.match(await page(), /modal clicked/);
    r = await c.eval_js.mutate({ code: 'document.querySelector("sutradhar-pointer").matches(":popover-open")', why: 'test' });
    assert.match(r, /true/);
  });

  await only(t, 'eval_js runs', async () => {
    const r = await c.eval_js.mutate({ code: 'document.title', why: 'test' });
    assert.match(r, /Fixture home|Second page|Compose/);
  });

  await only(t, 'downloads, PDF, recording, bookmarks, history, windows', async () => {
    await c.navigate.mutate({ url: site.url + '/page2.html' });
    await c.record.mutate({ action: 'start', format: 'gif' });
    await act([{ do: 'click', text: 'Download data' }]);
    const dl = await c.wait_for.query({ download: true, timeout: 20000 });
    assert.match(dl, /complete/);
    const read = await c.downloads.mutate({ action: 'read' });
    assert.match(read, /"items":\[1,2,3\]/);
    await new Promise((r) => setTimeout(r, 1600));
    const rec = await c.record.mutate({ action: 'stop', path: join(sb.dir, 'rec.gif') });
    assert.match(rec, /saved .*rec\.gif/);
    assert.ok(existsSync(join(sb.dir, 'rec.gif')));
    if (engine === 'chromium') {
      const pdf = await c.page_pdf.mutate({ path: join(sb.dir, 'page.pdf') });
      assert.match(pdf, /saved/);
      assert.equal(readFileSync(join(sb.dir, 'page.pdf')).subarray(0, 4).toString(), '%PDF');
    }
    await c.bookmarks.mutate({ add: { title: 'Sutradhar test mark', url: site.url + '/page2.html' } });
    assert.match(await c.bookmarks.mutate({ query: 'Sutradhar test' }), /Sutradhar test mark/);
    assert.match(await c.history.query({ query: 'Second' }), /Second page/);
    assert.match(await c.window.mutate({ action: 'list' }), /\d+x\d+/);
  });

  await only(t, 'handoff tool waits for the user', async () => {
    sb.setAnswer('done');
    const r = await c.handoff.mutate({ task: 'Log in to the test site', why: 'testing' });
    assert.match(r, /^done/);
    sb.setAnswer(null);
    assert.match(readFileSync(sb.notifyLog, 'utf8'), /Log in to the test site/);
  });

  await only(t, 'tabs close for real, and a finished session leaves none behind', async () => {
    const cur = +/current tab: (\d+)/.exec(await c.tabs.query({}))[1];
    for (const line of (await c.tabs.query({})).split('\n')) {
      const m = /^(\d+)\*?\s+\[yours/.exec(line);
      if (m && +m[1] !== cur) await c.tab_close.mutate({ tab: +m[1] });
    }
    assert.match(await c.tab_close.mutate({ tab: cur }), /closed tab/);
    assert.doesNotMatch(await c.tabs.query({}), /\[yours|sutradhar · idle/, 'no tab of ours left, no idle page');
    await c.tab_open.mutate({ url: site.url + '/' });
    // Another agent opens two tabs (one by navigate, one by tab_open) and goes away without closing them.
    const other = await agent(sb);
    await other.client.navigate.mutate({ url: site.url + '/page2.html' });
    await other.client.tab_open.mutate({ url: site.url + '/page2.html' });
    const theirs = (await c.tabs.query({})).split('\n').filter((l) => /Second page/.test(l) && !/\[yours/.test(l));
    assert.equal(theirs.length, 2, await c.tabs.query({}));
    other.socket.destroy();
    await until(async () => !/Second page/.test(await c.tabs.query({})), 10000, "the ended session's tabs to close");
    assert.match(await c.tabs.query({}), /\[yours( · sutra)?\] Fixture home/, 'a live session keeps its tab');
  });

  await only(t, 'stop ends everything until resumed', async () => {
    const { connectRaw } = await import('../../packages/daemon/src/client.ts');
    const { createPeer } = await import('../../packages/protocol/src/rpc.ts');
    const sock = await connectRaw();
    const peer = createPeer({ send: (f) => sock.write(JSON.stringify(f) + '\n'), pathPrefix: 'admin.' });
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { peer.handle(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    await peer.client.stop.mutate();
    await assert.rejects(c.tabs.query({}), /pressed Stop/);
    await peer.client.resume.mutate();
    assert.match(await c.tabs.query({}), /yours/);
    sock.destroy();
  });
}

# Changelog

## Unreleased

- **What agents cost you, measured.** The log now keeps how big each answer was and which `act`s had a failed step (they counted as fine), and `sutradhar log --sum` adds it up by tool.
- **Screenshots cost less than half**: they are about 1,000 pixels wide now (`detail: "high"` for the 1,600 of before), and say by how much to multiply a point to click it. In Chrome the size limit had never worked for a normal screenshot: a big window came whole, twice as large again on a sharp display.
- Notes about a site are shown once per session, then one line says where they are.
- **A queue for work nobody watches** (`sutradhar job add … -- COMMAND`, `sutradhar jobs`, `sutradhar job show ID` for programs): one job after another in your browser, each kept on disk until it is done or you were told. It survives a restart of sutradhar, a crash of the job and a full disk; Stop holds it until you carry on (ADR 5). Nothing uses it yet.

## 0.1.15 (2026-12-27)

- **Clicks in background tabs take 0.18 s, not a second** (Chromium, measured on the same machine: a click and a read, 1,017 → 180 ms). A browser fires the timers of a tab that isn't in front once a second, and agents nearly always work in one. The pointer's glide, the wait for a page to settle and Chrome's mouse move all waited on such a timer; in a tab nobody sees, the pointer now jumps.
- **Your own pages no longer stall when they log big objects** (Firefox and Zen most, in every tab, agent or not): sutradhar copied and read every object a page logged. One `console.log` of 20,000 rows held the page for 2 to 3 seconds; now it takes milliseconds.
- **The rest of the waiting is gone too.** In a background tab of Chromium, hover, scroll and drag took 1 to 12 s. A click by text on a page of 5,000 elements took up to 8.9 s in Zen, because the name of every container was read in full. Navigation ends when the browser says the new page is there, not after fixed pauses. `wait_for` wakes when the page changes.
- **Fewer tokens**: a snapshot of what's on screen (also `act` with `snapshot`) no longer carries the text of the whole page (54,765 → about 1,600 characters on a long one), and `act`'s description says once what it said in each of its 14 steps.
- **Screenshots of a background tab no longer hang** in Chrome (they waited for a frame it never drew, for 20 s or more, then failed with "Detached"): 0.1 s, the slowest of 30 0.44 s.
- The debugger is never detached under a command that is still running.
- **No way around "yours to do".** Four reviewers took the release apart before it went out, and found ways to a pay button that asked nobody: Enter in a coupon field, a key aimed at a heading while the button had the focus, typing "on" the button, a frame that is one big button, "Allow" on sutradhar's own card. Every click and key now passes one checkpoint right before it goes out, the real mouse and keyboard too: what it would really reach is judged, in embedded pages as well, and what can't be seen into isn't pressed ([ADR 4](docs/adr/0004-one-checkpoint-before-input.md)). After your yes the page is looked at again. The card shows the page's own words for the button.
- **A pay button needn't be a `<button>`.** A "Pay now" made from a div, a span, an image or a link without address was pressed like any text, in every version so far. Now a real control counts when its name or what it shows says so, something built to be clicked when it's short or begins so, and mere text when it says nothing else ("Buy milk" on a list stays a thing on a list). Buttons of web components, whose text sits in a slot, have their names back, for agents too.
- **Embedded pages are told apart for sure** (each is handed a token), also when they look the same, have no address, or are scaled.
- Real mouse and keyboard only ever use the display sway itself runs on, never the first one found.
- **Taking a call back works**: Esc in the agent now ends the call and takes its card away. Before, a cancelled hand-over kept asking for 15 minutes.
- **A tab you open yourself from an agent's tab is yours** (Ctrl+T, a link in a new tab): in Chrome it could count as the agent's and close with it.
- **Where you turned scripts off (`eval = "deny"`), a made-up answer is off too**: `network_rules` could hand a page a script of the agent's. Long code in an approval is shown whole, or says how much isn't.
- A page can no longer restyle sutradhar's card.
- **What a tester found by using it**: date, time, month, colour and slider fields take their value as given ("2027-01-15" had become 70115-02-02 in Chrome, and nothing in Zen), and say so when they can't. Pages laid out with `display: contents` (MDN) or `content-visibility: auto` can be read. A site that can't be reached is no longer "loaded". A clipboard that couldn't be set took the daemon down. A page can't write itself out of the `<untrusted>` block. `example.com` works in `tab_open` too; read-only fields stay as they are; a duplicated tab opens behind yours. A link that wraps over two lines is hit where it is, not between its lines. A recording can still be saved after its tab closed. Closing the tab an agent works in puts it back in the one before.
- **Small things**: the "working here" pill steps aside for a button an agent has to press; `check` in Zen says "checked" only when it is; Zen types into about:blank editor frames; two acts sent at once to one tab take turns.
- **Stop also stops what was still waiting.** A step held by Pause, or waiting for its browser, went ahead after you pressed Stop. The panel's Resume shows as long as Stop holds. Ctrl+C on `sutradhar call` ends what it was doing.
- **`once` means once**, also when the click takes the page away: Firefox and Zen report that like a page that never heard the click, and it was sent again.
- **Two Chrome profiles are two browsers** (they share a process, so steps could reach the other profile's tabs, or the other accounts after an update), and each keeps its name, over restarts too.
- **Every call has a limit, and Stop frees every call.** Before, only some had one. A browser that goes away in the middle of a step says that it may or may not have happened. An agent that reconnects after Stop is still stopped.
- A card goes away with its agent or its tab; the bar no longer says "needs you" for nobody. The "working here" glow leaves a page that is handed back.
- `cookies = "deny"` holds whichever tab an agent asks from. An agent can't attach another agent's tab. Real mouse and keyboard are refused for a tab that isn't in front.
- **A release gate**: `nikasha.toml` lists what a release must pass, with benchmarks (`tests/bench`) for start, stop, a click, screenshots, memory gained over 4,000 calls and an idle minute.
- **A clearer "Your turn" card.** It now lists the steps, numbered, each with a small picture (press, type, log in, pay, CAPTCHA, done), with the one to do now in near-white and the rest dimmed; the button or field to use gets a peach ring and a "Press this" tag on the page, with an arrow from the card, redrawn on scroll, resize and drag (never on a timer). If the card would cover that element, it moves to a free corner first. The card wears Vayu's Spatial look (graphite; yellow waits, peach says look here, green is done). Gated clicks get their steps from the daemon ("Press “Buy Now”", then Done); agents can pass `steps` and a `ref` to ring with the `handoff` tool. Only an element in the top frame is ringed.
- On a payment company's site the card names the click it needs from you. It used to ask for a CAPTCHA that wasn't there.
- **Drag the pill and the card out of the way.** The "sutradhar is working here" pill and the "Your turn" card sat fixed at the bottom right, right over the buttons many shops put there (a cart's Buy Now), so the user couldn't press the very button a handoff asked for. Both now move with a real mouse or touch drag (their buttons still click), stay inside the window, and keep the spot the user chose on every tab and page, saved in the extension's storage. No new permission.
- **Several browsers, never mixed up.** Tab ids are sutradhar's own now, unique over every browser and every restart; each step goes to the browser its tab is in. Before, a browser's own number could come to mean the user's tab in another browser, or in the same one after it restarted. Session names are never used twice either. After a daemon restart an agent's tabs are closed and it opens new ones.
- **Home is asked for by name**: `$SUTRADHAR_BROWSER`, `[browsers] home` in config.toml, else the system's default browser. The browser that connected last used to win. If only another browser is connected, calls say so instead of using it; `sutradhar status` lists it under "other browsers".
- **A browser that goes away is an error, never another browser in its place.** A call waits up to 10 s for it (an extension update), then says the last step may or may not have happened.
- **One browser for everyone who asks**: `sutradhar browser` opens the default browser when it isn't connected, once, in a systemd scope of its own, so it doesn't end with the job that asked.
- **No call hangs for good**: 60 s, plus the waits an `act` or `wait_for` asked for. Time spent on a card or in Pause doesn't count. (Two `eval_js` calls once sat there for three days.)
- `once` on a click that publishes or sends: sutradhar never repeats it by itself.
- Real mouse and keyboard only go to a window that surely shows the tab.
- **For a status bar**: `sutradhar bar` prints what it's doing as JSON, `$SUTRADHAR_BAR_SIGNAL=N` signals waybar when that changes; `sutradhar pause --toggle`; `sutradhar watch` goes to the tab that waits for the user first.
- The daemon's process is called `sutradhar`, so earlyoom's `node` rule no longer picks it first.

## 0.1.14 (2026-12-15)

- **Leftover tabs go after an update or a browser restart too.** The extension kept which agent owned which tab only in memory, so an update (or a restart) forgot them and the sweep took leftover sutra tabs for the user's. Owners are now saved in the extension's storage and taken back when it starts, for tabs still in the sutra group; a sutra tab with no saved owner counts as a leftover. The sweep on connect then closes what no live session owns. The user's own tabs are never in that group, so they're never touched. No new permission.

## 0.1.13 (2026-12-15)

- **No tabs left behind.** A session that ended (finished, crashed, timed out or lost its connection) used to leave its tabs open in the sutra group, half-done composers and all; now every tab it opened closes with it, popups included, and a tab the user lent it (`tab_attach`) is handed back, never closed. A session idle for an hour with no call running loses its tabs (`SUTRADHAR_TAB_IDLE_MS`); its next call opens a fresh one. Leftovers from before (a daemon restart, a browser that was away) are swept when the browser connects. The minute check only reaches the browser when there is something to close.
- `tab_close` closes the tab: the last one is no longer parked on an idle page (an idle page left from an older version is swept).
- Website: pranali joins the family list in the footer; the site builder passes ruff.
- **The real-input e2e test can't leave processes behind**: `tests/e2e/nested-sway.sh` runs its private bus and headless sway in a systemd user scope of its own (`sutradhar-e2e-<pid>`), stopped when it ends, so whatever they started (a document portal, a stray child) goes with it; these once sat for days. The private `XDG_RUNTIME_DIR` is still set before the bus starts, and a FUSE mount left in it is unmounted (lazily) before it's removed. Without a user systemd it runs as before.

## 0.1.12 (2026-11-27)

- `sutradhar.service` lists both sockets in `Sockets=`, so a daemon started at login also takes them from systemd (and after them) instead of binding the paths itself.

- **`sutradhar mcp` is pranali, a 2 MB pipe, not a 78 MB Node process per
  agent.** The daemon serves MCP sessions itself on `mcp.sock` (beside its
  socket, 0600) and speaks [pranali](https://github.com/Theyashsawarkar/pranali)'s
  protocol there: a hello with the agent's name and directory, then MCP.
  `sutradhar mcp` execs `pranali sutradhar --agent <name>` when pranali is on
  PATH, falling back to the Node server (`sutradhar mcp --in-process`) when no
  daemon can be reached; without pranali it is the Node server. Same tools,
  names, gates and sessions. When the daemon restarts, pranali answers the
  calls it had ("restarted while this call was running: it may or may not
  have happened"), reconnects and replays the agent's handshake. For one
  release the daemon also accepts the `{"name"}` preamble of the short-lived
  `sutradhar-mcp` pipe, for sessions still running it; `crates/sutradhar-mcp`
  is gone.
- **systemd owns the daemon (socket activation).** `sutradhar install` adds
  `sutradhar.socket` (the main socket: browsers' hosts, the CLI) and
  `sutradhar-mcp.socket` (MCP sessions) to `sutradhar.service`, both part of
  the graphical session like the service (so no connection starts the daemon
  before DISPLAY / WAYLAND_DISPLAY exist); the daemon
  takes their listeners and starts on the first connection, and connections
  made while it restarts wait instead of failing. No pipe or host starts a
  daemon any more, so `systemctl --user stop` really stops it (stop the
  sockets too), and a crash no longer brings back one daemon per open agent.
  Without the units (a dev checkout), the CLI and the Node MCP server still
  start one.
- **One daemon, and it never removes a live socket.** A lock file in the
  runtime directory (`daemon.lock`, taken before either socket is touched)
  keeps a second daemon from starting; a leftover socket is removed only when
  connecting to it is refused (a crashed daemon's), never one systemd passed.
- **Stopping drains.** On `SIGTERM` the daemon stops accepting, refuses new
  calls with JSON-RPC error -32002 ("sutradhar is restarting; this call was
  not run, retry it"), lets running calls finish for up to 20 s, then exits
  (the unit allows 30). Connections are half-open: when an agent closes its
  side, the answers it is owed still arrive (up to 10 s), in the Node server
  too, which also now exits when the agent closes stdin.
- **Never `/tmp`.** Without `XDG_RUNTIME_DIR`, the sockets live in
  `$XDG_STATE_HOME/sutradhar/run`; the daemon, the CLI and the host refuse a
  socket directory that isn't yours alone (owner, no group/other bits).
- **The native-messaging host is Rust:** `crates/sutradhar-host` (std only,
  about 400 KB on disk, 2.4 MB resident against 68 MB for the Node host),
  built by `pnpm build` when `cargo` is there; `bin/sutradhar-host` runs it,
  else the Node host. It relays byte for byte what the Node host does
  (`JSON.stringify(JSON.parse(…))` toward the daemon, the same `part` frames
  toward the browser), and an e2e test compares the two.
- **Big frames to the browser always fit its 1 MB limit.** Parts were cut at
  512 Ki UTF-16 units, so a part of CJK text (3 bytes a character) or of
  escape-heavy text could reach 1.5 MB or more and be refused. Both hosts now
  cut parts by encoded size: each `part` message, envelope and JSON escapes
  included, is at most 1 MB of UTF-8, cut between characters (the extension
  joins them as before).
- Relative paths an agent passes (`screenshot` `save`, `page_pdf`, `record`,
  `downloads` `read`) are relative to the agent's directory (pranali's hello,
  or the CLI's); `sutradhar status` shows the MCP client's name beside each
  session.
- The website, closer to Vayu's own: the tool's screenshot blurred behind the page, a centred hero with the logo and the verse, the page you're on as the white pill, glass "On this page" and footer panels, releases as cards. No glow behind the logo, no coloured line beside the verse.
- **Spatial look** in the browser panel: graphite, rounder cards, near-white where you act, no all-caps headings.
- The website has Vayu's Spatial look: graphite glass, a floating navigation bar, near-white for links and the main button, and the tool's own colour only as its signature (the logo's glow, the shloka's line, the release dots). No more all-caps labels.
- `scripts/amo-submit.mjs` submits a release to addons.mozilla.org (listed) with
  the store build, the source archive and the listing in
  `packaging/amo-metadata.json`; the API key pair stays in
  `~/.config/sutradhar/amo.toml`. (Firefox and Zen block every extension from
  Mozilla's own sites, so this can't be done through sutradhar itself.)

## 0.1.11 (2026-11-23)

- **Pause / take over:** a Pause button on the "working here" pill, in the
  panel, and `sutradhar pause`. The border turns yellow ("Paused · you have
  control"), steps wait between each other and agents' calls wait (they don't
  fail); **Hand back** (or `sutradhar handback`) lets sutradhar carry on. Stop
  also ends a pause.
- **Site recipes:** `site_notes` keeps short notes per site about what worked
  (`~/.local/state/sutradhar/sites/`); `navigate` shows them, so the next run
  starts from what the last one learned.
- **Replays:** one recorder for the agent's `record`, the panel's "Record a
  replay" and `sutradhar record start|stop`: two frames a second plus one per
  step, pointer and captions included; a notification opens the file.
- **Network tools for testing:** `network_rules` blocks, redirects or answers
  requests with a made-up response in sutradhar's tab only (Chrome through
  the debugger's Fetch domain, Firefox and Zen through blocking webRequest).
- **Ready for addons.mozilla.org:** the manifest declares that sutradhar
  collects no data (`data_collection_permissions`, so Firefox 140+), and the
  build makes `dist/sutradhar-amo.xpi` without `update_url` (Mozilla delivers
  updates for listed add-ons). `web-ext lint`: no errors.

## 0.1.10 (2026-11-23)

- `updates.json` (Firefox/Zen self-updates) is written only by `pnpm
  release-manifest`. Before, every build rewrote it, so kosha's installed copy
  looked modified (and refused to update) and the published file lagged a
  version behind.

## 0.1.9 (2026-11-23)

- **A better pointer.** It takes the shape your own pointer would (a hand over
  links and buttons, a text cursor over fields, from the page's own CSS
  cursor), presses on clicks, and its name tag says what it's doing
  ("sutradhar · Clicking “Post”"). Key presses show as a chip. It stays put
  between steps and carries its position across page loads, so it no longer
  vanishes and pops back in another place; it fades after 8 quiet seconds.
- **A more obvious border:** a glow that breathes around the tab and a light
  running along its top edge while sutradhar works. The glow stays on
  between an agent's calls instead of flickering off and on.
- **The sutra group stays:** closing sutradhar's last tab parks it on a
  "sutradhar is idle" page; the next task reuses it.
- **Watch it:** the panel shows what sutradhar is doing now and has a "Watch
  it work" button; `sutradhar watch` brings its tab to the front.
- When an element isn't found, the error is the main page's, not an ad frame's.

## 0.1.8 (2026-11-23)

- **Rich editors keep every line.** The caret for typing went *between* the
  editor's paragraphs (selecting the whole editor and collapsing it), so on
  Firefox and Zen the first line became a loose text node that
  ProseMirror-like editors (LinkedIn's composer) dropped at the next Enter.
  The caret now goes inside the first or last paragraph's text, and typing
  lets the editor catch up before each Enter. Found when a LinkedIn post lost
  its opening line; covered by a new test editor that keeps its own model.

## 0.1.7 (2026-11-23)

- **The sutra tab group:** sutradhar works only in its own tab group, "sutra",
  in the background (Chrome, Firefox, Zen). Popups from its tabs join it.
  It never switches your tab or window; a popup that grabs the front gives
  it back to your tab.
- **Real input never lands in the wrong window:** the real mouse and keyboard
  are used only when sutradhar's tab is in front of a focused window, and the
  daemon checks the browser really has focus before typing. (Before, keys
  meant for the browser could reach the focused terminal.)
- **Hand-offs don't take your screen:** the notification goes out; "Show me"
  brings the tab forward.
- **The pointer is above modal dialogs** (it's in the browser's top layer, as
  a popover), has a "sutradhar" name tag, and scrolling is smooth with the
  pointer over what scrolls.
- Chrome renders background tabs for screenshots (focus emulation).
- `type` takes `at: "start"` to type before what's already in a field.

## 0.1.6 (2026-11-23)

- **Only risky steps wait for you.** Payments, passwords, OTPs and CAPTCHAs
  are still always yours; everything else (send, publish, delete, eval_js,
  cookies, clipboard reads, tab_attach, os_input) goes ahead without asking.
  `[approve] enabled = true`, or "Ask before…" for a site in the panel,
  brings the Allow step back.
- **You see sutradhar, never the agent:** the page says "sutradhar is working
  here", notifications say "sutradhar needs you", the panel shows what
  sutradhar is doing, not who asked.
- **A visible pointer:** it glides to each element, ripples on each click,
  rings the field it types in, and typing runs at a pace you can follow (at
  most about 4 s). Hidden tabs run at full speed without it.
- **File pickers never open:** when a page's button would open one (LinkedIn's
  "add media"), the upload step hands the page the files directly
  (`input.click()` / `showPicker()` are answered while an upload is armed).

## 0.1.5 (2026-11-23)

- Real keyboard into the browser's own dialogs: when a file picker (or print
  or permission dialog) the browser opened has focus, `os_input` keys and
  typing go to it instead of refocusing the page. Found while attaching
  images to a LinkedIn post.
- After a daemon restart, an agent session gets back the tabs the extension
  still marks as its own.

## 0.1.4 (2026-11-23)

- Background tabs: waiting for an element to settle no longer depends on
  animation frames, which Zen and Firefox throttle to about one a minute in
  tabs you aren't looking at (a click there took up to two minutes); typing
  doesn't pause between characters there either.
- An element under a sticky header or toolbar is centred and checked again
  before it's reported as covered.
- Scrolling the page finds the real scroller in apps that scroll an inner
  container (LinkedIn, Gmail…).
- Firefox and Zen update the extension by themselves from now on: the
  manifest's `update_url` points at `updates.json` in the repo, which the
  build writes for each release.

## 0.1.3 (2026-11-23)

- `sutradhar call` keeps one session per terminal (or per `SUTRADHAR_SESSION`)
  between calls, so a script or an agent without MCP keeps its tabs. It ends
  after 30 idle minutes.

## 0.1.2 (2026-11-23)

- README: the install steps per browser (Zen's signing switch, Chrome's
  unpacked folder, Firefox's temporary add-on) and a full "How it works":
  three generated SVG diagrams (the pieces, one call end to end, a hand-off),
  light and dark, from `scripts/diagrams.py`.
- The README points agents to the `sutradhar` skill in vishvakarma.
- Zen shows as Zen: the native host tells the daemon which program started
  it, since Zen calls itself Firefox to extensions.

- Docs and `sutradhar install`: Zen needs `xpinstall.signatures.required`
  set to `false` in about:config before it takes the unsigned .xpi (its
  default is `true`, like Firefox's, but Zen honours the switch).

- Docs: Vayu's global Stop key is Super+Shift+Delete (Shift+Esc types `~` in
  Vayu's keymap).

## 0.1.1 (2026-11-23)

- Notifications use the logo from the install itself; `sutradhar install` no
  longer writes into `~/.local/share/sutradhar`, which is where kosha keeps the
  package.

## 0.1.0 (2026-11-23)

First release.

- One extension for Chrome (MV3), Firefox and Zen (MV2), a local daemon, and an
  MCP server (`sutradhar mcp`) for any agent; `sutradhar call` for scripts.
- tRPC on every hop: a two-way framed link over native messaging and a unix
  socket; the agent router's zod schemas are the MCP tools' schemas.
- 29 tools: tabs, windows, navigate, snapshot (roles, refs, shadow DOM,
  cross-origin frames), page text as Markdown, screenshots, find, act (click,
  hover, move, type, press, select, check, fill, clear, focus, scroll, drag,
  upload, wait), dialogs, eval_js, console, network, waits, downloads, PDF,
  clipboard, bookmarks, history, cookies, record (GIF/WebM), handoff, os_input, log.
- Risky steps are the user's: password/card/OTP fields, pay/buy/transfer/
  delete-account buttons, payment gateways, banks and CAPTCHAs are handed off
  with a notification the moment the wait starts, a "Your turn" card in the
  tab, Done / I won't, a reminder and a timeout. Send/publish/delete need Allow.
- Real mouse and keyboard on sway: a built-in virtual pointer client
  (zwlr_virtual_pointer_v1) and wtype, for Firefox/Zen trusted input and the
  browser's own UI.
- Stop from the page, the toolbar panel or `sutradhar stop`; resume only from
  the panel or a terminal.
- Tests: unit tests, end-to-end in headless Chromium, Zen and Firefox, MCP over
  stdio, and real input in a private headless sway.

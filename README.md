# <img src="static/icon-96.png" alt="" width="40" height="40" align="absmiddle"> webpi

A web frontend for [pi](https://github.com/earendil-works/pi) running on your own
machine. A small Python server (stdlib only) serves the page and bridges the
browser to a `pi --mode rpc` process. Sessions, settings and credentials stay
pi's — nothing is duplicated.

Local models, daily use: desktop in the browser, phone over an SSH tunnel, and
offline — no CDN, no request to anywhere but the local server. The one exception
is web push (off by default).

## What it does

- **Streaming chat**, rendered as it arrives.
- **Reasoning as its own bubble**, live; keep it open or let it fold away.
- **Tool cards**, not JSON: the command it ran, the file it is writing, real
  diffs for edits — while they are still being typed.
- **Long output stays in its own box**, never stretching the chat; the `⋯` menu
  copies the whole thing.
- **Everything in pi's order**: a message with tools becomes several segments,
  and after a reload a call is still sitting with its result.
- **Expand or collapse all tools / all reasoning** from one header button.
- **Old turns stay reachable**: a button at the top loads the earlier messages,
  and every compaction leaves a divider with its summary.
- **Jump list of your messages** — pressing one takes the chat there.
- **Images**: 📎, paste or drag&drop, with a full-window gallery.
- **Per-message `⋯`**: copy text, tokens, tokens/s, and real per-tool durations —
  even for old messages.
- **Delete a session** from its row; the server only ever unlinks a session file
  inside pi's own sessions folder.
- **It survives a restart, flaky Wi-Fi and an asleep phone**: the link is
  watched and rebuilt, the chat is refetched from disk, and an answer that
  finished while the screen was off still rings.
- **Opens with no server**: an installed webpi shows its own offline state
  instead of the browser's error page. Nothing of pi's is ever cached.
- **Sidebar**: two groups, *Sessions* (directory + session list) and *Options*
  (model, reasoning level, language). Collapsible on desktop, a drawer on the
  phone.
- **Mid-run control**: redirect, interrupt, `/command` autocomplete.
- **A composer that grows in whole lines**, with a send button that shows what a
  press would do right now.
- **Installable on the phone** (PWA): drawer with swipe gestures, thumb-sized
  targets, no iOS input zoom.
- **Two windows, one conversation**: the phone and the PC can be open on the same
  session at the same time. A prompt typed in one lands in the other as it is
  sent — images and all — and pi's answer streams into both, because there is one
  pi process behind them. Taking over on the other device mid-turn needs no
  refresh.
- **An alert when pi answers**: chime and vibration while visible, a notification
  when hidden, web push when the OS has frozen the page entirely. The alert is
  per device, not per window — so a turn you finish at the desk still pings the
  phone (opt-in, see *Web push*).
- **Screen wake lock** while a turn runs, released the moment it ends.
- **Enter sends, or Enter inserts a newline** — whichever you pick in the sidebar.

## Run it

```bash
cp config.example.json config.json   # optional; defaults to 127.0.0.1:8730
python3 server.py                    # foreground
./webpi.sh start                     # or background (survives SSH close)
```

Open `http://127.0.0.1:8730`. Manage it with
`./webpi.sh {start|stop|restart|status}` — stop only kills the process started
from this folder, never a blind `pkill`.

Start at boot on Linux, without root: copy `webpi.service.example` to
`~/.config/systemd/user/webpi.service`, adjust the paths, then
`systemctl --user enable --now webpi` and `loginctl enable-linger $USER`.
The unit runs on a minimal PATH, so point `pi_bin` in `config.json` at the
executable's absolute path — a bare `pi` only resolves from a shell whose
PATH has it. The service and `./webpi.sh start` share port 8730: run one
or the other (`systemctl --user disable --now webpi` to go back to manual).

On Windows: `webpi.bat start` (same verbs). Point `pi_bin` in `config.json` at a
real executable — the npm `pi` shim is a `.cmd`, which `subprocess` cannot spawn.
The Windows scripts are best-effort; they are not exercised on every change.

When something behaves oddly, `grep` the log first: `webpi.log` (or
`journalctl --user -u webpi -f`) records the life of every link, every bridge
start and exit, and every push, including what the phone's service worker
acknowledged.

## On your phone, and what is not defended

webpi is effectively **remote access to an agent with a shell**. It has no
authentication: whoever can reach the port controls the agent.

So the server listens on `127.0.0.1`, and the phone comes in through a tunnel:

```bash
ssh -N -L 8730:localhost:8730 user@home-pc
# on the phone's browser: http://localhost:8730
```

Without a tunnel (or a VPN), any device on your LAN controls your agent. Binding
`"host"` to a LAN address is possible but is a different decision, not just a
different route: it needs real TLS and authentication, and this app deliberately
has neither. The tunnel also *manufactures a loopback origin* — `http://localhost`
is a secure context, which is what makes the service worker, the installed app
and push work at all.

What the server does defend against, even on loopback: DNS rebinding (every
request's `Host` must be loopback; cross-site `Origin` on POSTs is rejected), path
traversal (`commonpath`, not a prefix match), and clickjacking/XSS
(`X-Frame-Options: DENY`, `nosniff`, a strict CSP, all markdown through DOMPurify).

What it does not: once you are on the tunnel there is no auth, `/api/browse` sees
your whole home directory, and the agent has a shell. The trust boundary is your
machine account.

### Web push — off by default

Android freezes a backgrounded page about 50 s after you leave it, and then no
timer, sound or vibration in the page can fire. A push is delivered by the
browser's own push service, which is awake — so it is the only alert that still
arrives, and the single outbound request in the app.

```json
"push": { "enabled": false, "vapid_key": "~/.config/webpi/vapid.pem",
          "subject": "mailto:you@example.com", "ttl": 300 }
```

`python3 tools/make_vapid.py` writes the signing key; set `"enabled": true` and
restart. The sidebar switch appears only when the server says push is on, so a
page can never turn this feature on by itself. The alert fires at the **end of a
turn**, not at the end of a tool, and it goes to **each subscribed device** —
whoever drove the turn does not matter, so a reply that finished while the phone
is in your pocket still pings it even though you typed at the desk.

## How it works

- The sidebar picks a directory and lists pi's sessions for it, read straight
  from `~/.pi/agent/sessions/`. Opening one launches `pi --mode rpc` there.
- Commands go in as `POST /api/command`; every pi event comes back over SSE at
  `/api/events`, with a small event ring for surgical replay when the browser
  retries a link by itself.
- There is **one pi process**, and every window subscribed to it sees the same
  stream. A prompt typed in one window is echoed to the others tagged with the
  sending window's id, which is what each window uses to ignore its own.
- A session file does not contain the reply being written, so the bridge keeps a
  fold of the in-flight turn and the page asks for it. That is how a reload
  landing mid-answer shows the words that were already on screen.
- Real per-message and per-tool durations come from the session JSONL — the inner
  message timestamps are useless for timing, the entry append times are not.

## Files

```
server.py                HTTP + RPC bridge + SSE ring (Python stdlib only)
static/index.html        markup
static/app.css           styles
static/app.js            frontend logic
static/vendor/           marked 18.3.0, DOMPurify 3.5.0, jsdiff 5.2.0, highlight.js 11.13.0 — bundled, offline
static/sw.js             notifications, push, and a network-first cache of the shell
static/icon*.svg/png     icon masters and their generated rasters
static/manifest.webmanifest
webpi.sh / .ps1 / .bat   start|stop|restart|status
webpi.service.example    optional systemd user unit
config.example.json      defaults (your config.json is gitignored)
tools/                   dev-only: the headless test harness, icon and VAPID
                         generators, and the probes that produced the measurements
docs/                    HISTORY.md — evidence: measurements, designs tried and
                         rejected · AUDIT.md — a repo audit
AGENTS.md                the rules for AI agents working on this repo
```

## Documentation

Three documents, one purpose each: this README is the introduction,
**`AGENTS.md`** holds the rules a change must respect (and which verification a
change pays for), and **`docs/HISTORY.md`** holds the evidence — field reports,
dates, measurements, and what was tried and rejected. Before “simplifying” a
rule, grep it there.

## How it was made

Entirely vibe coded: designed, written and debugged by an LLM — **Qwen 3.8 Flash
Next** (`qwen3.8-flash-next-iq3_s`, served locally via
[Strata](https://github.com/niko1221/strata)) on the pi harness, in sessions
driven by its author, **[José Cadete](https://github.com/crudelios)**.

And much of it was built **with webpi itself**: the sessions that wrote these
files are the ones in this project's own session list, and plenty of bug reports
arrived as a screenshot from the phone on the other side of the SSH tunnel — the
app being edited, on the device that was describing it. Every line went through
“make → break → fix” in real daily use.

## Credit

Built on [pi](https://github.com/earendil-works/pi), whose RPC mode
(`stdin/stdout` JSONL) makes this bridge trivial. Without pi, there is no webpi.

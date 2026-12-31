# AGENTS.md — guidance for AI coding agents

Small project, no build step, no dependencies. Read this before changing anything.

**The rules live here. The evidence lives in [`docs/HISTORY.md`](docs/HISTORY.md)** —
field reports, measurements, and everything that failed before. Before you «simplify» a
rule whose reason you cannot see, grep it there:

    grep -n -i 'push\|plate\|fold\|ring\|veil' docs/HISTORY.md

**Do not re-inflate this file.** It spent 2 900 lines and became the reason a one-word
change cost an hour. New rules go in as one line each; the *why* (dates, screenshots,
«measured 0.406px», what the third attempt looked like) goes to `docs/HISTORY.md`. When
you delete or change a rule here, leave a line in HISTORY saying what replaced it and why.

## What this is

A local web UI that drives `pi --mode rpc` (a coding agent) through a Python
bridge. The browser never talks to pi directly: REST/POST commands go through
`server.py`, all pi output comes back as SSE events (`/api/events`).

```
browser ⇄ HTTP/SSE ⇄ server.py ⇄ stdin/stdout JSONL ⇄ pi --mode rpc
```

## Hard constraints (do not break these)

- **Stdlib only** in `server.py` (http.server, threading, subprocess, json). No pip
  installs. The front-end is three files — `static/index.html`, `static/app.js`,
  `static/app.css` — shipped as they are, no build step.
- **100% offline**: every library is vendored in `static/vendor/` (marked, DOMPurify,
  jsdiff, highlight.js). No CDN link, no `fetch()` to anywhere but the local server. The **one written
  exception** is web push (`server.py` → the push service): nothing else may ever call out.
- **Bind to 127.0.0.1 only.** Remote access is by SSH tunnel, never by exposing the port.
  The tunnel is not just a pipe: it *manufactures a loopback origin*, and `http://localhost`
  is a secure context — the only reason the service worker, the notifications and Web Push
  work at all. A LAN/VPN bind would need real TLS, authentication (the app has none — the
  trust boundary *is* loopback) and `LAN_MODE` must stop switching off the `Host`/`Origin`
  guards. Decided against on 2025-11-17. pi has `bash`, so the server must never be
  reachable from the LAN.
- **Never kill pi processes blindly.** `webpi.sh stop` only kills processes named
  `*server.py` whose cwd is exactly this folder (Windows: `webpi.ps1` matches the absolute
  `server.py` path in the command line — always start python with an absolute script path).
  This session itself runs *inside* pi: an agent editing this repo may literally be pi, so
  `pkill python` would be suicide. Keep that rule in any script you write.
- **i18n**: all user-visible strings live in the `I18N` dictionary in `app.js` (`T('key')`,
  `PL()` for plurals). English is the default, Portuguese the second. Code comments English.
  Adding a language is one dictionary plus one line in `LANGS` — see «Adding a language».
- **Nothing is duplicated from pi**: sessions, history and settings are read from pi's
  on-disk state (`~/.pi/…`) through the RPC bridge. No pi state cached in the browser
  beyond localStorage hints (last session/dir).

## Verification budget — settle this BEFORE you start

The harness can burn an hour on a one-word change. Choose the tier by **what can break**,
not by how polite you feel. `tools/check.sh <class> [scenario]` is that table as one
command (`words`, `area <scenario>`, `behaviour`, `server [scenario]`, `global`): it prints
what it is about to run, forwards `--port/--keep/--shots`, and never restarts anything.

| The diff touches | Run | Cost |
|---|---|---|
| words, tooltips, i18n values, colours, padding, one number in a token, an existing rule moved between two rules | `node -e "new Function(require('fs').readFileSync('static/app.js','utf8'))"`; plus `node tools/check_i18n.mjs` if strings changed | < 2 min |
| the layout, geometry or gestures of **one** region (chat, composer, drawer, sidebar, nav popup, kebab) | that region's scenario, one run | 6–38 s |
| a **rule of CSS geometry inside one component** (a row's box model, a band's width, a token in one selector) | the component's scenario; a CSS geometry claim needs `getBoundingClientRect()` at the tiers the claim covers, not a `getComputedStyle` string | 22–42 s |
| `static/vendor/**` (a library bump) | `python3 tools/vendorcheck.py` (provenance of what we ship, ~0.1 s); for marked also `tools/markdiff.mjs` then `tools/markshot.mjs`; `--scenario net` **only if the file name changed** (SHELL in sw.js) | ~1 min + the render probes |
| behaviour: pi events, live turn, rendering, scroll pins, session/bridge state | `node tools/uitest.mjs --scenario core` (or `tools/check.sh behaviour`) | 93 s |
| `server.py`, protocol, SSE lifecycle, security guards, deletion, push, favourites | `tools/servercheck.py` (the confinement guards, 60 checks in ~2 s, no browser) + the named scenario(s); `tools/live_fold.py` for the fold, `tools/pushcheck.py` / `--scenario deep` for push | as long as it needs |
| a page-global or shared machinery (`smartScroll`, `markMore`, `batchScroll`, `pressAction`, `flashTemp`, `T()`, `renderMd`, the EventHub ring, the selection clamp/`dropChatSelection` — they hang off the redraw doors and the panel gesture, the favourites store crosses the pipe) | `--scenario all` | 291 s |

Rules of the same rank as the table:

- **A scenario is a probe, not a ritual.** If the diff is words, colours, or one size
  token, a syntax check plus an eyeball *is* the verification — do not open Chromium.
- **Never loosen an assertion to make a run green.** Fix the app, or delete the guard and
  write the reason next to it. A green run you had to negotiate is worse than a red one.
- If a scenario is red and its area is **not** in your diff, say so and move on. Four
  scenarios are timing-dependent in `--scenario all`: `order`, `net`, `push` (red in two of
  three loaded runs on 2026-11-26, green alone in 31 s), and `groups`'s
  `motionOk` — its `trA.peak <= GROUP_PEAK_MAX` term read **83** against the 81
  tolerance in a loaded run (2026-11-26), green alone and green twice with `side` right
  before it. Do not widen the tolerance on the strength of one loaded run. (**2026-11-27:** a
  *different* term of the same flag — `|settled edge − last sampled edge| <= 1 px` — went red
  alone when a caption grew the Sessions body ~50 px; it was a phase-sensitive instant and was
  replaced by a pair, see the lesson below. The peak term above is untouched.) `nav`'s
  `hoverWashOk` is the same animal and pre-dates 2026-11-29: green inside `all`, red **alone** on
  the new tree and on a clean `git archive HEAD~1` (the corner sample reads 64 instead of <18 —
  the cue reaching the popup's rounded corner). Do not charge it to a diff that does not touch
  the nav popup.
- **A flake that needs a specific predecessor is a different animal.** `bulk`'s count line
  reads `2/6 abertas` under a menu that says `4 fechadas` when `nav` runs right before it
  (green alone, green after `groups`, green after `sel`), and it was proven **pre-existing**
  on 2026-11-27 by running `nav+bulk` out of a clean HEAD (`git archive HEAD | tar -x -C
  /tmp/webpi_head`, none of my diff in it) and reading the same PROBLEM. That archive trick
  is the cheap way to answer «is it mine?» without touching a dirty tree. On the same day a
  *different* term of the same scenario went red in a loaded 28-scenario run: «expandir todas»
  opened **3/6** where it opens 6/6 alone, 6/6 in `side+bulk` twice and 6/6 in `groups+bulk` on
  both the dirty tree and a clean `git archive HEAD~2`. Same animal: loaded, predecessor-bound,
  green alone and green in the pairs — and the diff in question was the drawer's ✕, nowhere near
  the chat's cards.
- `node --check` sees syntax only — it cannot see a renamed or typo'd page global, and
  `lang`/`compact` exist because exactly that regression shipped. Only a run catches it.
- **A cost quoted in the harness table is a measurement too**: if a run of yours changes a
  scenario's cost, re-measure and update the table in the same commit. Three numbers in it had
  drifted in one day (nav 33→35, groups 35→38, `all` 247→249 s).
- **A written measurement must stay re-runnable**: if you claim «measured: N» in a doc,
  keep the probe or drop the claim. Three claims in the old file had already rotted.
- **Restore by exact text or by git, never by `cp <snapshot> file`.** There IS a repository
  now (2026-11-23): the cheap door for a mutation you are about to revert is to commit first,
  then `git checkout -- <file>` — and `git diff` is the proof the restore is byte-clean.
  **`git checkout` reverts the whole file, so it eats the work of the turn too.** Done by
  reflex on 2026-11-23 it undid a 273-line move that had not been committed yet (the mutation
  itself had done its job); the move was re-applied from a script, and the rule came out
  sharper than it went in: commit the change you are about to mutate, or restore the mutation
  by exact text. The rule *inside* one turn is unchanged either way: a restore done by copying
  a snapshot once undid the real edit made in the same turn, and the next run was green
  because the guard it asserted no longer existed.
- **Never splice a file by line index** (`lines[a:b]`): it silently deleted three box
  rules once. Use the edit tool with a short exact anchor. For CSS, after an edit check the
  `/*` and `*/` counts and re-read the rule you touched (a dangling `*/` kills every
  declaration after it and still balances to brace 0).

## The harness, and what each probe costs

`node tools/uitest.mjs --scenario <tier|name|a+b>` — a throwaway sandbox (server.py +
static/ copied to /tmp, `pi_bin` = `tools/pi_idle.py`, which DOES answer `get_messages`
with an empty list on purpose: an unanswered command arms postCommand's timeout →
retry → sessionReady's deliberate reload ~30 s later, a bomb that lands mid-way through
whichever scenario runs then — do not silence it again), driving the *real* client with
synthetic pi events. No model, no network.

**The `core` tier never crosses a POST route.** It drives the client by *injecting* pi
events into the page, so a green `core` says nothing about `/api/command`, `/api/launch`,
`/api/beat` or `/api/delete_session` — proven by mutation on 2026-11-23 (deleting the
`/api/command` dispatch left `core` 13/13 green and turned `windows` red with four flags
false). Proof of a route = `tools/servercheck.py` or `--scenario windows`, never `core`.

**One scenario breaks that rule on purpose.** `windows` boots a SECOND sandbox whose `pi_bin`
is `tools/pi_settle.py` and opens a second page (a second CDP target, its own WebSocket). The
claim it guards is a SERVER broadcast, and injecting an event inside one page proves nothing
about a broadcast it never had to cross. If you add a guard about anything that leaves the
process — a second window, an SSE lifecycle, a push — ask the same question: does this claim
live in the page, or in the pipe?

    core      order merge lazy resume reload resync compact tail net lang write bash shell named
    area      sep pin nav side groups bulk composer drawer windows tables
    deep      push real
    all       everything

Measured per scenario on this machine (one process each, plus ~4 s of sandbox boot). The
tier totals below are the ones measured end to end and are the ones to plan with; the
per-scenario column came out of batched (parallel) runs, so read it as an **upper bound**,
not a promise:

| scenario | s | guards |
|---|---|---|
| order 6 · merge 6 · tail 6 · lang 6 · write 6 · real 6 · pin 6 · named 6 | 6 | bubble interleaving · one card per call+result · tail bubble spared · relabelling · output-box caps · real session shapes · a new session's own file name, adopted from `get_state` |
| tables 14 | 14 | a markdown table's scroller: the wrapper scrolls, the table keeps its natural width, a small one still fills the bubble, the page never grows sideways · a column is never wider than the scroller's own window (`--cellmax` IS its `clientWidth`; a nested table caps by ITS window, 292 not 313) · the cap follows the window across a tier change (the `#chat` width door re-writes it: 661 at 1200, prose back to 2 lines) · what is not code wraps, and a token with no spaces is broken · a cell that is all code is exempt, stays one line, and its ink never reaches the neighbouring column · a cell mixing prose with code is NOT exempt · the table's sideways band: painted at the right edge, flush, box height, off at the end with the left one riding, and its width IS the ramp `fadeRampX()` divides by · a code block scrolls sideways, one line per line of code, with the cut-off band riding its scroll · the band is narrow and its solid part is at most half of it, and the CSS width IS the ramp the JS divides by · the same two blocks when markdown NESTS them (a fence under a list item): each keeps its scroller and one bad block no longer eats the turns after it · the code block's copy chip: one per wrapper, glyph at scale 1, outside the scroller, its tap copies the `<pre>` and only once, and the ✓ is a moment |
| resume 9 · shell 8 · sep 10 | 8–10 | adopt a running tool after a redraw · tool args as typed · the «cut off here» cue |
| lazy 11 · composer 12 · sel 13 | 11–13 | lazy bodies + one scroll per batch · composer wiring · selection: chrome is not text (both sides of the pair), a selection never leaves its TURN, the handle owns the finger against the drawer, double-tap in a box = one line, and the doors that end a selection |
| drawer 17 · compact 17 · windows 19 · resync 21 · reload 22 · side 34 · favs 28 · net 25 | 16–34 | the drawer gestures (both swipes, the snap-back, the tap after a drag, a table AND a code block keeping their own sideways drag) · frontier/compaction · two windows, one pi: the prompt echo, its images, the sender ignoring its own, pi's stream reaching every window · the re-anchor dedupe · parking & the fold · the link, offline, wake lock · the sidebar's collapse tiers, its roll, and what a folder change lands on — a PAIR at BOTH tiers: a dirs section taller than the panel's window lines the «Diretório atual» caption up, one that fits leaves the scroll exactly where it was (the painted box, not rows × row-height) — plus the ✕ winning a real press wherever it passes, and the current-folder LINE opening its own editor without the row growing (Esc / a press outside / navigating close it) · the reader's favourite folders are the SERVER's list, one row per favourite (mark + path + ✕), EVERY folder row carrying its own star (a real tap writes config.json and never opens the folder), a favourite navigates, an ✕ removes the star not the folder, the three kinds of row painting at one height, and none means no caption |
| push 31 · nav 35 · groups 38 · bulk 38 | 31–38 | push wiring · the jump list · the sidebar groups' roll and its mid-flight handover · the bulk menu · the reader's favourite folders: the list is the SERVER's (a real reload re-adopts it from config.json), the star is the folder you are IN, a favourite navigates AND lines the panel up, an ✕ removes the star and never the folder, and with none there is no caption |

- `python3 tools/vendorcheck.py` verifies that every file in `static/vendor/` still equals the
  npm artifact recorded in `tools/vendor.json` (package, version, the file inside the tarball,
  the sha256 we ship, the tarball's sha512, the date compared). The four vendored libraries
  are this app's whole third-party surface, and a hand-edit to a minified file is invisible in
  a diff and un-auditable afterwards. Making a NEW record stays deliberately a human act —
  download, compare, write down what was compared. jsdiff's version is nowhere in the repo and
  not in the file (the minified build has no banner): it is 5.2.0 because that is the only
  published dist whose sha256 equals what we ship, so for that one the hash IS the proof.
  A `.map` is **not shipped on purpose** (decided 2026-11-23): the shipped UMD is not minified
  (the 18 line publishes no minified build), the trailer costs only a console line when devtools
  is open, and shipping the published 228 KB map would put a dev-only file in the offline shell
  cache. Stripping the trailer instead would make the file no longer the published artifact —
  exactly the property the check exists to keep.
- `node tools/uitest.mjs` with **no `--scenario` runs the core tier**, not the whole suite;
  `--scenario all` is a deliberate choice. Measured sequentially, 2026-11-23 (re-measured when
  `windows` joined the area tier, when the nav and groups probes were added, when `named` and
  `tables` were added on 2026-11-26, and when the drawer probe grew the table-gesture step the
  same day (13→16 s), when the sidebar step grew to cover both tiers and the ✕
  collision (2026-11-26, side 12→22 s), and when the code-block half of `tables` and the
  code-block drag of `drawer` landed the same day (drawer 16→17 s; `tables` re-measured at
  7 s with its new half — the waits overlap), and when `tables` grew its nested half and
  `tools/realhistory.mjs` arrived the same day again (`tables` 7→9 s, `all` 262→263 s), and
  when the selection probe `sel` joined the area tier (2026-11-27: 13 s, `all` 263→270 s, 26→27 guards),
  and when the favourites probe `favs` joined it the same day (24 s — it really reloads the
  page and really taps the drawer; `all` 270→291 s, 27→28 guards, later 294 s; the `side` fixture grew the
  same day and re-measured at the same 22 s; `favs` grew its row-geometry probe the next day,
  24→26 s, and `side` 22→24 s when the ✕ stack-and-tap probes joined it the same day; `all`
  re-measured at 294 s, still 28 guards), and when `side` grew the «fits / does not fit» pair
  (2026-11-27: 24→26 s — two extra navigations and parks, one per tier; `all` re-measured at
  the same 294 s, still 28 guards, 28/28 green), and when the same probe was re-anchored on the
  «Diretório atual» caption with three rules and a session-seeded fixture (`side` 26→30 s — a
  park helper and one navigation per rule; `all` 294→298 s, still 28 guards, 28/28 green), and
  when the directory panel was rebuilt as «the current folder is a line of its list, every row has
  a star» (`side` 30→33 s for the editor-door probe — a real tap to open, Esc, a real
  Enter that navigates, a real press outside — and `favs` 26→28 s for the two real star taps;
  `all` re-measured at 303 s and then 305 s, 28/28 green both times, same 28 guards; the
  editor's painted-coverage reads took `side` 33→34 s — `all` was not re-measured for that +1 s,
  the diff was one CSS rule and one scenario's terms, and `side`+`favs` came back green in 56 s;
  and when the table columns were capped and the table gained its sideways band (`tables` 9→10 s
  — the cap half: the cap pair, the all-code exemption, the table's own band, and the cap followed
  across a tier change; `all` re-measured at **307 s**, 28/28 green, same 28 guards — one of the
  28, `nav`, read red on `hoverWashOk` in that run *and* alone on both the new tree and a clean
  `git archive HEAD~1`, so it is pre-existing, see HISTORY 2026-11-29; and when the code block
  gained its copy chip (`tables` 10→13 s — the chip half: one chip per wrapper, glyph at scale 1,
  outside the scroller, a real tap copies the `<pre>`'s own text exactly once, the ✓ is a moment,
  the name is re-labelled; `all` re-measured at **309 s**, 28/28 green, same 28 guards):
  **`core` = 93 s (14 guards), `all` = 310 s (28 guards), one
  `area` scenario ≈ 6–38 s.**
  A mistyped name aborts at once with the list of real ones (an empty run reads as «all
good»); a **tier** name inside a `+` list expands to its members (it used to sit in the
set as a token no scenario matches — `core+windows` silently ran one scenario).
- `--shots` writes /tmp/webpi-ui-*.png (headless window frame eats ~87px of viewport:
  judge behaviour, not pixels), `--keep` leaves the sandbox for eyeballing,
  `--tail` prints the raw event log of the compat-mouse-tap probe.
- If it prints nothing and hangs, a sandbox from a crashed run holds the port: it now
  refuses to start, and kills its own server+chromium on any exit. Clear leftovers with
  `kill $(pgrep -f 'webpi_uitest_[A-Z]')` — the `[A-Z]` matters (a plain pattern matches
  the shell running the pgrep and kills your own command).
- `tools/pixel_phase.mjs '#sel' 2,3 <port> [LxA]` measures whether a drawn glyph lands on
  whole device pixels (coverage per edge). `tools/live_fold.py` exercises the server's fold;
  `tools/pushcheck.py` verifies a VAPID signature the way a receiver would;
  `tools/check_i18n.mjs` the dictionaries; `tools/dupprobe.py` how much of app.js's narration
  is retyped from the docs; `tools/realhistory.mjs [port]` (~17 s, read-only: one
  `get_messages` from a live server and nothing else) drives the current client with a REAL
  session's history and prints bubbles painted, nested wrappers, and every uncaught page
  error with the frame that threw — the only probe that measures «a whole session is
  missing» rather than a fixture's shape, and it exits non-zero on any exception.
- `tools/servercheck.py` runs the security guards (60 checks, ~2 s, no browser): a real
  server.py in a /tmp sandbox with its own `sessions_dir` **and its own VAPID key** (the push
  store lives next to the key, so a sandbox that overrode only the sessions dir would write a
  subscription into a real install — `probe_harmless` compares the real one). Every destructive
  check asserts the victim is still there afterwards. It takes a free port from the OS and
  kills only what it started.

## Architecture notes

### The bridge and the link

- `EventHub`: a 400-event ring buffer, replayed on `Last-Event-ID` only. A **new**
  connection (last_id 0) gets no replay — the client refetches history (`fullResync`).
  Small command acks stay replayable **on purpose**: that is what lets a brief SSE blip
  resolve an in-flight `prompt` without re-sending it to pi. A payload over `RING_MAX`
  (~200 KB) never enters the ring (a `get_messages` answer is megabytes and a reconnect
  used to replay them into a client that throws them away).
- `PiBridge` keeps exactly ONE pi subprocess; changing cwd/session restarts it.
- RPC command answers come back **over the SSE**, matched by `cmd.id`. `postCommand`
  retries a timed-out command once. Asking while a fresh `EventSource` is still
  handshaking loses the answer, so `superviseSSE()` sets `resyncOnHello` and the new
  `hello` runs `fullResync()`.
- Link supervision: the server pings every 15 s; `sseStale()` treats >45 s of silence as a
  dead link **even if `readyState` says OPEN** (a half-open socket after a freeze never
  errors). `superviseSSE()` is the ONLY place that announces a rebuild; it runs from an 8 s
  interval regardless of activity or visibility, plus `visibilitychange`, `pageshow` with
  `persisted` (Android restores from back/forward cache) and `online`. Recovery is never
  gated on «was something streaming» — a stream that died while pi was idle is the common
  phone-sleep case.
- A link that is still `CONNECTING` is not stale before `SSE_CONNECT_GRACE` (15 s, stamped
  by `sseSince`), and the notice carries a `kind`: three supervisors firing in one breath
  (interval + visibilitychange + pageshow) must build ONE link and print ONE line.
- Failure kinds are machine-readable: `'link'` (no answer at all) vs `'refused'` (the
  server said no, e.g. pi stopped). **Never compare the translated `error` text.** Only
  `kind:'link'` may paint the status bar or reload the page — a refusal must never trigger
  a reload, or a stopped pi would loop the reload.
- The status bar's only authority is the link: `setOffline()` paints it, `clearOffline()`
  **repaints from `LAST_ST`** (clearing the flag alone leaves «sem ligação» under a green
  dot until some later status change happens to arrive). `updateStatus()` clears
  `offlineShown`; `LAST_MODEL` keeps the «pi ativo · model» suffix on a repaint. A
  command's 15 s timeout paints the bar only when `sseStale()`; otherwise it is a fading
  chat line (`warnTemp`) — a timeout sent during an outage routinely lands after the link
  came back healthy.
- `refreshState()` / `onVisibleAgain()` read `get_state()`: `isStreaming` is the authority
  for the busy line, the wake lock and `syncLiveTail`; `isCompacting` for the 🗜 line.
  **An async state answer may be older than the last event** — it only speaks when
  `sentAt >= compactEventAt`, so a stale answer never clears something that is live.
- **A new session's file name is pi's own**: `get_state`'s `sessionFile` carries it from the
  first instant, while the file itself may not exist yet (pi writes it at the first turn). The
  page adopts it only while it holds NO identity — the path the bridge handed `--session` is
  also the sidebar row's `data.path`, and a second spelling would un-highlight the running row.
- **The log is an instrument.** `server.py` reconfigures stdout to line buffering (the
  manager redirects it to a file; block-buffered CPython kept every line forever). GET and
  static noise is suppressed; what stays is: `sse open/close client=<window id> …`,
  `bridge launch/exit pid=…`, `pi stderr:`, the POST routes, `turn event: type=…
  turn_open=…` for every `agent*` event, `push sent/failed/subscribe/ack`, and
  `beat resumed client=<id> after Ns`. `/api/status` exposes `beatAge` and `beats`.
  **Read `webpi.log` before theorizing about reconnection**: a dead link with a fresh
  `beatAge` is a link bug; a stale `beatAge` is the page being gone (a frozen renderer
  never beats again — a reload is the only door). `sse close` can lag until the next ping,
  because a vanished peer is only noticed by a write that fails.
- `webpi.sh start` rotates `webpi.log` at startup (gzip into `old_logs/`, keep 10). Never
  rotate from outside while the server runs — it owns the fd.
- Restarting `server.py` kills the pi child — and therefore, if you are that pi, yourself.
  Restart only when the change needs it *and* the user asked or the change clearly
  demands it (the in-flight reply is lost). From inside a pi session:
  `setsid nohup bash -c 'sleep 10; ./webpi.sh restart' &`, end your reply *before* the
  sleep expires, and tell the user the session reconnects itself. If deployed as a
  systemd user unit (`webpi.service.example`), stop with `systemctl --user`, not
  `webpi.sh stop` (the unit resurrects the process). The unit runs on a minimal
  PATH: `pi_bin` in `config.json` must be an absolute path or the bridge launch
  dies with `FileNotFoundError` (2026-12-13, HISTORY); the service and
  `webpi.sh start` share port 8730 — one or the other, never both.

### Security guards (do not weaken while «simplifying»)

- `Host`/`Origin` allowlist (anti DNS-rebinding), disabled only in LAN mode.
- `commonpath` confinement for static files, for the destructive verbs **and for the
  `session` argument of `/api/session_times`** (a GET that reads a session JSONL must
  answer only inside `sessions_dir` — unconstrained, it reads any file on disk).
- A `Content-Length` parse guard plus an 8 MB body ceiling on POSTs.
- The **only** destructive verb is `POST /api/delete_session`: realpath both sides, then
  `commonpath` — a `*.jsonl` inside `sessions_dir` and nothing else (refuses a symlink
  resolving outside the root, and directories). Deleting the RUNNING session needs
  `force: true`, and then the server stops pi first (unlinking under a live pi leaves it
  writing to an unlinked inode). Client side: the confirm is **in place on the row** (no
  `confirm()` — it stalls the SSE feed on Android), and when the target is the active
  session the client sets `userStopped = true` and clears the saved session BEFORE the
  request, because `process_exit` can beat the fetch and auto-resume would resurrect the
  deleted file.
- Push endpoints: https only, and the host must be a name (no IP literal, no
  localhost/.local/.lan/.internal) — the page hands us a URL our server will POST to, so a
  mistaken endpoint must not be a door into the LAN.
- **Two verbs are deliberately NOT confined, and that must stay written down** so nobody
  assumes every route is: `/api/browse` lists any directory the process can read (the app
  picks a project folder — there is no folder it should not be able to name) and
  `/api/mkdir` creates one wherever the user can write. Their only guards are the loopback
  bind and the `Host`/`Origin` checks; the trust boundary IS loopback. `GET` checks `Host`
  but not `Origin` (no CORS headers exist, so a cross-origin reader gets nothing) — a
  deliberate choice, not an oversight. On a shared/multi-user machine any local process can
  drive pi: that is the design, and remote access is by SSH tunnel only.

### The offline shell (`static/sw.js`)

Narrow purpose: opening the installed app with the tunnel down must show the **app** with
its own offline state — never an offline conversation. Three rules carry it:

- **Network first, always.** Static files are served `Cache-Control: no-store` because the
  file names are never cache-busted; a cache-first worker would serve yesterday's `app.js`
  forever. The cache only answers when the network *fails*.
- The fetch listener returns at once for a non-GET and for anything under `/api/`: an
  intercepted `EventSource` is a killed `EventSource`, and `/api/*` is pi. Only `CACHEABLE`
  is written back — the seven shell files (`ASSETS`) **plus the two images a banner asks for**
  (`NOTE_ICONS`: `icon-192.png`, `badge-96.png`) — and nothing of pi's is ever stored.
  A miss stays a miss (`Response.error()`): serving HTML where a PNG was asked for is how a
  quiet feature grows a weird bug. `--scenario net` requires the cache to hold exactly the
  files the shipped `sw.js` asks for — **scan the door, not the field** (the worker asks
  through `imgFor('…')`, so a literal `icon: '…'` scan finds nothing at all).
- `imgFor(path)` is the offline banner icon: a reachability probe picks the URL when our
  server answers, otherwise the bytes come **inline** as a `data:` URI built from the
  worker's own cached copy (`imgData`, base64 in 0x8000-char blocks —
  `String.fromCharCode(...big)` blows the argument limit). Every banner ack names the route
  it took (`icon=url` / `=data` / `=none`), so «the icon is missing» is a log reading.
  Measured on the phone: Android does **not** consult the worker for a notification image
  (it fetches through the browser's own stack) but it does accept a `data:` URI.
- **A service worker has no `localStorage`** (measured on Android: `typeof localStorage ===
  'undefined'`) but it does have IndexedDB. Anything the worker needs must arrive in a
  message or live in IndexedDB; reading localStorage in the worker throws and takes the
  whole `push` listener down with it.
- The chat window says the absence **only in an empty chat** (`chatHasContent()`: no `.msg`,
  no `.compactCard`, no `.chatTop`). A conversation that was on screen when the link died
  stays exactly as it was — it is pi's, it is not stored here, and wiping it to print
  «offline» destroys the one useful thing on the screen. `setOffline()` is the hook,
  `clearOffline()` takes the card away.
- The trap that forced the design: with the shell cached an offline page now **loads**, so
  `sessionReady`'s unconditional auto-reload would fire again 900 ms later, forever.
  `offlineOrReload()` splits it on one request: if `/api/status` answers, the server is
  alive and the page or its link is what is broken (reload, but **once per tab**, flagged in
  `sessionStorage`); if it answers nothing there is no server to reload *into*, so the
  notice with a **soft retry** appears (it refetches state and history, never reloads, so
  the draft in the composer survives).

### The live turn: what pi's file does and does not hold

**The in-flight assistant message is NOT in `get_messages`** — every answer during a turn
ends with that turn's USER message; the assistant one appears only at its `message_end`.
And a new SSE connection gets no ring replay. So for a page opened mid-answer, the part the
reader was already watching exists nowhere it can read. The bridge is the only thing that
has been watching, so **it folds the deltas itself** (`LiveFold` in `server.py`) and the
page asks: `GET /api/live_turn`.

- The fold follows pi's protocol, not invented rules: parts keyed by `contentIndex`;
  `*_end` events carry *authoritative* content and REPLACE buffered deltas; reset at the
  assistant `message_end`, at `agent_settled`, at `launch` and when pi exits. A closed turn
  answers `{"open": false, "parts": []}` — never a stale fold, because then the history IS
  the truth. Cap 300 000 chars, with `truncated` in the reply (the page says so). Tool
  blocks are **recorded (`hasTools`) and never replayed** — rebuilding a running card is
  the id machinery's job.
- One question per draw (`restoreAsked`, reset only by the redraw), one answer per draw
  (`restoreSeq` drops an answer from an older draw). **No «we already have live content»
  guard**: on a reload the stream reaches the new page before the fold answer lands, so
  that guard made the whole feature do nothing while every scenario stayed green. The reply
  is **merged** block by block by `contentIndex` (live text bubbles carry `__idx`): the fold
  holds the whole block, the page its tail; if the two do not line up **ours stays** —
  taking words off the screen while pi writes them is the one thing this may not do.
- **A page that joined a message already in flight must REBUILD it, not patch it.** If the
  fold carries blocks and everything this page holds is inside them, remove the page's live
  text/reasoning bubbles, reset the live maps and recreate the blocks in `idx` order. If
  any of our content is *not* in the fold, the merge path stays. Patching at the end inverts
  the message: «two bubbles both starting mid-way, with others between them».
  A fold reply whose `startedAt` predates our bubble (`+2000 ms`), **or** a delta that
  arrived for a block whose `*_start` never did (`liveMidBlock` — no clock, no slack), sets
  `liveJoinedMid`, and the assistant `message_end` then does a quiet `fullResync()`.
- **`text_end` is authoritative for its block, exactly as `thinking_end` is**: `closeLiveTextBlock`
  replaces the live bubble's text with it — but only when what is on screen is the block's
  TAIL (`full.endsWith(ours)`), never otherwise; and it only ever targets the bubble whose
  `__idx` matches **in the same message** (`__msg` = `liveMsgEpoch`, bumped at every
  `message_start`/`message_end`), because `contentIndex` restarts at 0 for each message.
- **Expect the fold to be empty at the moment the page asks** (`grep 'live_turn:' webpi.log`
  on the session where this was found: 61 of its 169 answers are `open=True parts=0`, while a
  poll landing while pi is still writing finds the whole block): a long chat's redraw outlives
  the block, and `message_end` drops the fold. So the restore must not be the only repair —
  `text_end` and the `liveJoinedMid` doors are what make a mid-block join converge.
- **A fold answer never triggers a redraw of its own.** It may only *claim* the fact
  (`liveJoinedMid`); the door stays the one `message_end` owns. A `fullResync()` asked from
  inside the answer wipes the chat on a promise from the file, and when the file does not
  keep it the words are simply gone — measured in the harness: the bubble came back as
  **zero** bubbles and `reload`'s own guard named it. Guard: `reload`'s act (10).
- **A refresh parks live things, and the redraw puts them back.** `chatDrawn` is false from
  boot/`launch()`/`fullResync()` until `sessionReady()`'s batch has painted; a live thing
  born while it is false is BORN PARKED (`attachLive()` in `startLive`, `startThinking`,
  `makeToolEntry`) and re-attached **after the history, in creation order**
  (`reattachLiveMsg()` inside `batchScroll`). Nothing is buffered — the elements exist and
  keep receiving their deltas while detached, which is why no text is lost.
  `attachLive` belongs to the **live call sites only**: putting it in `toolCard()` (the
  factory both worlds use) parked 28 history cards at the end of the chat out of order and
  broke every `toolResult`↔call link. `reattachLiveMsg` decides membership from the **live
  maps**, never from the accumulated list (a stale bubble re-anchored after the history
  stops the running card from being the tail, and it gets labelled «interrompida»).
  `fullResync` does **not** clear `liveAssistantEl`/`liveText`/`liveSplit`/`liveThinking` —
  dropping them is how an SSE blip threw away the text already streamed.
- **Re-anchor dedupe** (a redraw that arrives after the part finished): every live text
  bubble carries pi's unrendered text (`__raw`) and the compare is **raw with raw**, per
  bubble, over **the whole open turn** (everything after this turn's `.user`, `TURN_CAP`
  400) — not the last 12 children: one message is spread over text, reasoning and a dozen
  tool cards, so a part written early sits deeper than 12 and the file's copy of it was
  simply invisible. Two tiers, because depth costs evidence: the last `NEAR_WINDOW` (12)
  match EXACT from 4 chars or a prefix/suffix from `PREFIX_FLOOR` (24); deeper only EXACT
  from 24 plus a prefix/suffix from `DEEP_FLOOR` (120) — 24 characters of boilerplate can
  repeat inside one turn, 120 cannot. Whatever the walk drops is removed from the live maps
  too, or the machinery keeps writing into a detached node.
- `closeFoldTurn`: a fold reply that says `open === false` must run the two calls
  `message_end` would have (`endAllThinking`, `finalizeLive`, then the live maps cleared) —
  otherwise the parts of a finished message stay *live state forever* and get re-appended at
  every later redraw. But closing needs **both authorities** to agree: this page says no
  turn AND the reply says `open === false`. A `{}`-shaped reply from an older bridge says
  NOTHING, and a restarted bridge holds an empty fold while pi's turn is genuinely open.
- The moment-lines are raised **after** the render (`showBusy()`, `syncCompactNotice()` below
  the redraw): they live UNDER the messages, which is what `toolWatcher`/`syncLiveTail`
  call the tail. They return early while `!chatDrawn`; the no-redraw path (
  `get_messages` refused or dead) sets `chatDrawn = true` so nothing stays parked forever.
- A resumed session legitimately starts mid-way: pi's live window begins at the last
  compaction. Never «fix» it by faking the missing turns.

### Chat: bubbles, cards, history

- **One assistant message is several bubbles**: pi interleaves text, reasoning and tool
  calls inside a single message, and cards are appended at the end of the chat.
  `closeLiveSegment()` closes the live bubble at `thinking_start`, at `toolcall_start`, and
  wherever a tool card is created lazily. Consequences: `message_end` carries the **whole**
  message text, so when `liveSplit > 0` that text must NOT be pasted into the last segment
  (`finalizeLive(liveSplit ? undefined : full, …)`); and the message's tokens belong to the
  **last** segment only.
- **A tool call and its output are ONE card, live and after a reload.** `renderMessage`
  keeps `HIST_CARDS` (toolCallId → the card of the call) and `adoptResult()` writes the
  result into that card's `.tres` and its stat (`✓ 8s` / `✓` / `✗ erro`), which also clears
  `[data-interrupted]`. `HIST_ORPHANS` covers the reverse order the pager creates (a result
  paged in before its call). Both maps are cleared whenever the chat is wiped, and every
  lookup checks `isConnected`.
- **History paints a body only when a bubble is first opened, and a batch scrolls once.**
  A collapsed history bubble shows its summary only: 90% of the text of a 200-turn redraw
  lived inside a CLOSED body. `renderMessage` hangs the data on the element
  (`__lazy` / `{kind:'thinking',text}`) and **`materialize(el)`** is the one door that
  paints it, **once**; the body is kept afterwards (closes come from the automatic
  machinery, so re-rendering inside the next click would jank the roll and reset the box's
  own scroll pin). A closed card carries **no body structure at all** (`bodySkeleton()`
  writes the boxes, captions and cues — at the first open) → every read of `.targs`,
  `.tres`, `.insep`, `.outsep` or `.md` must survive its own absence, and
  `histResult` stores `__fullResult` and returns when there is no box. What must not break:
  the summary carries `toolLabel` (a closed card's only words); the ⋯ answers from the
  **data**; and everything that **opens** a bubble materializes **before measuring**
  (the summary click before `slideBody`, `__openAuto()`, `syncLiveTail`).
- **One scroll per batch.** `smartScroll()` reads `chat.scrollHeight` and writes `scrollTop`,
  so every call forces a layout of the whole list; a redraw asked ~800 times → 13.4 s.
  `batchScroll(fn)` raises `scrollDeferred` and the batch lands the pin once. Owners:
  `sessionReady`'s redraw and each frame of `insertOlder`. Do not «simplify» `smartScroll()`
  back into a per-bubble call.
- **A redraw re-opens what the live chat had open, and re-adopts the running tool.**
  History is born CLOSED, so every redrawn bubble arrives shut, and a tool call with no
  recorded result reads as «interrupted» — mid-turn that is a lie twice over. Two doors,
  after the redraw:
  - `syncOpenBubbles()` opens every bubble touching the visible band through
    `el.__openAuto()` — which re-joins the **automatic** world, never the human one
    (`det.__user` wins over both; «💭 raciocínio sempre visível» is never auto-closed).
    The walk goes **bottom-up** and stops at the first bubble entirely above the band:
    opening adds height below every undecided bubble, so a top-down walk opened the first
    and left the rest shut. Each step reads fresh layout and re-lands the pin before the
    next; `opened >= 40` bounds it. The tail is `lastConv()`, not `chat.lastElementChild`
    (the busy line and the fading notices live under the messages).
  - `syncLiveTail()`: while `streaming` is true, the tail tool card whose id has no
    recorded duration is the **live** one — the mark is dropped, it says `a executar…`, and
    it is registered in `liveTools`/`runningExec` so the `tool_execution_*` events find it
    instead of a second card being built. `renderMessage` never creates a card for a
    `toolCall` whose live entry is still running — it re-appends the live element. The timer
    restarts at 0 s: pi's RPC never says when a tool began, and inventing one would lie.
    `fullResync` stashes the box's text in `orphanOut` (toolCallId → text) so the wipe does
    not lose streamed output; `adoptResult` marks a live entry `done`.
- **Auto-close spares the tail bubble.** `toolWatcher` (an IntersectionObserver rooted on
  #chat) collapses cards that leave the visible window, never `chat.lastElementChild`, and
  never a reasoning bubble under `keepThinkOn() || isTail()`. A card that has just lost the
  tail is re-armed (`unobserve` + `observe`) so it collapses when something newer lands.
  Same exception in `closeAllTools()`.
- **The frontier.** `setupFrontier()` always puts a marker as the **first element of #chat**:
  a button while older turns are hidden (the count is what makes repeated clicks read as
  progress) and the static «início da conversa» once nothing is hidden — it never moves away.
  `/api/session_times` answers `{times, tools, compactions}`: the same walk that produces the
  per-toolCall durations also **counts the session's `compaction` entries** (the sidebar says
  them in parentheses). A new route for the count would cost a second parse of a multi-megabyte
  file; one comparison per line costs nothing. The count belongs to the FILE that was scanned:
  the client keys it (`LAST_COMP`) and refuses to paint an answer about another session, and
  `launch()` clears it. No parenthesis at all when the count is 0 — an empty bracket would be
  chrome for a thing that never happened.
  `get_entries` returns the whole append-only tree, so walk `leafId → parentId` and use only
  that branch; each `compaction` entry carries `firstKeptEntryId`. A click scrolls to the
  very top and the chunk lands **right below the marker**. `loadOlder` takes `PAGE_MAX`
  entries per click and `insertOlder` paints `BATCH` per frame (a single pass blocked the
  page for 8.9 s). Per-frame content must NOT be re-pended at `FRONTIER.nextSibling`: the
  place is kept by a **tracked tail**, never against a captured landmark — `renderMessage`
  may itself REMOVE a chat child mid-chunk, and `insertBefore(<detached>)` then throws
  inside the frame loop, freezing the marker on «a carregar…» and leaving the rest of the
  batch at the END of the chat. The moved elements are found by **identity** (a Set
  snapshot), never by a `childElementCount` window.
- A compaction is visible from **two sides**: a `compaction` *entry* in the tree (paged in)
  and a `compactionSummary` *message* at the head of the live window — the newest one is
  never paged to. Both render as a `.compactCard` divider, deliberately **not** a `.msg`
  (bubbles own the sticky header plate; a one-line note wearing it reads as a broken
  bubble). `compaction_end` appends the divider at the cut and calls `setupFrontier(false)`
  if there was no top marker; the frontier button is left alone (those turns are on screen).
- **The 🗜 «a compactar» line outlives the page.** One door: `syncCompactNotice()`.
  `compacting` is the truth; the events set it, `refreshState()` sets it from
  `get_state().isCompacting`, and the redraw calls the door after the wipe; `isConnected`
  makes a double raise a no-op; the poll only speaks when `sentAt >= compactEventAt`. The
  reason word belongs to the compaction that ended, so a state-raised line uses
  `compact_running_state` (no `{reason}`) — keep both keys.
- **A tool call with no result in the file is `interrupted`, not «preparing…»**:
  `/api/session_times` gives a duration per toolCallId, and a missing one means pi never
  wrote it (killed mid-run). The card says so via `[data-interrupted]`, which a language
  swap re-words — **unless a turn is open and it is the tail bubble**, which is
  `syncLiveTail()`'s case.
- **A markdown table never squeezes into the bubble's width**: `renderMd` → `wrapTables()` puts
  every table in a `.mdscroll` scroller inside a `.mdbox` marker host (the same anatomy as
  `.md pre`/`.prebox`) and the table keeps its
  natural `max-content` width with `min-width:100%`, so a small one still fills the bubble. The
  rule it replaced (`display:inline-block` + `overflow-x` on the table itself) could never
  scroll: shrink-to-fit caps that box at the bubble's width, so the columns just wrapped.
- **No table column is wider than the window it is read in**: `--cellmax` (the scroller's own
  `clientWidth`, written by `markMoreX()`, which already reads it for the cue — zero extra
  layout) as `max-width` on the `th`/`td`. `max-width: 100%` on a cell does nothing (a cell
  resolves a percentage against the `max-content` table), and capping a `div` inside the cell
  leaves the cell 20 px past the window (the cap lands on the border box — the app is
  `border-box` throughout). The number is per scroller: a table markdown nests under a list
  item its window is 292 px, not 313.
- **A cell whose WHOLE content is code is exempt (`.fullcode`), decided in JS, never by a
  selector** — in a cell of «text `code`» the `<code>` is the only ELEMENT child, so
  `:only-child` would exempt a mostly-prose cell. What is not code breaks; capping such a cell
  but silencing the break makes the ink run across the next column (measured 407 px).
- **A table says «there is more to the right»**: `.mdbox` carries the two sideways `.tfade`
  bands, and the doors that mark code boxes mark both (`'.prebox > pre, .mdbox > .mdscroll'`).
  The band token is shared with the code blocks on purpose — the ramp move moves both.
- **`--fade0` is the transparent twin of `--fade`, declared next to it on every bubble**: a
  gradient ending in plain `transparent` interpolates through black and reads as a darker
  sliver. Add the pair whenever you add a bubble colour.

- **Syntax highlighting follows the fence language explicitly** (`highlightBlocks()`): labelled fences such as `js` and `diff` use the vendored highlighter; unlabelled blocks stay plain because auto-detection is expensive on streaming redraws and mis-paints diagrams (HISTORY 2026-12-31).
- **Markdown diff additions/deletions paint the whole scrollable row**: the diff `code` is sized to its longest line and each span uses `width:100%`, so short lines keep their background after a sideways drag (HISTORY 2026-12-31).
- **A markdown code block scrolls sideways, it never wraps** (`wrapPres()`): `pre-wrap` destroys the
  shape it draws — measured, 5 lines of code gave a box **241 px** tall with the tail unreachable and
  `scrollWidth == clientWidth` (nothing to scroll); with `pre`, **112 px** and 1746 px of room. The
  wrapper `.prebox` holds the `<pre>` plus the two sibling `.tfade` bands, and `markMoreX()` is the
  sideways twin of `markMore()` (same `> 0.5px` gates, `--fader`/`--fadel` ramped against the band's
  **own width** — `fadeRampX()` reads it, so CSS and JS cannot drift). The wrapper makes the `<pre>` a
  **grandchild** of the markdown box, so every marking door asks for `.prebox > pre`, never `.md > pre`.
  **The band is narrow and its ramp runs nearly all of it** (`width: 1.2em`, gradient solid at 72%:
  **18 px** of band, **5 px** solid, measured): the old geometry was **27 px** with **18.9 px** solid —
  the band's `em` is the **wrapper's** font (15 px), not the code's 12 px, and a ramp ending at 30%
  left 7 of every 10 px hiding characters («muito largo, sobretudo a parte que fica totalmente sem
  ver o texto», phone 2026-11-27). `tables` guards the relation (solid ≤ half the band, ≤ 8 px) and
  that the width the page paints IS the ramp `fadeRampX()` divides by — that note had no owner before.
- **A code block has a copy chip** (`copyChip()`): a child of the `.prebox` wrapper, **never of the `<pre>`** — an
  absolutely positioned child of a scroller scrolls with it and lands in the middle of the block. Appended **last**,
  so it rides over the right band, and its background is the block's own `#0c0e12` plate (a gradient over text reads
  as a half-erased character; this is a solid plate in front of it). The whole-message copy stays the bubble's ⋯; the
  chip copies the block alone. Guard: `tables`'s chip half.
- **A wrapper is anchored to the block's OWN parent, never to the markdown box** (`t.parentNode
  .insertBefore(w, t)`, same in `wrapPres`): markdown hands a fenced block or a table indented two
  spaces under a list item (or anything inside a blockquote) to the `<li>`, and `insertBefore` wants a
  **direct child** of the node it is called on — with `el` it throws, and a throw inside `renderMessage`
  kills the whole redraw loop, so one such block hides every turn after it («a session ends in the
  middle, pi shows it fine», reported 2026-11-26: 214 of 369 bubbles painted, one
  `NotFoundError`). `tables`'s nested half asserts both the scroller and the tail of a batch; the
  instrument that saw it is `tools/realhistory.mjs`.
  Tool boxes (`.targs`/`.tres`/`.tdiff`) stay `pre-wrap` **on purpose** — that text is already windowed
  («⋯ N linhas anteriores omitidas»), capped in height, owns a tail-pin, and a diff's lines carry
  backgrounds that go wrong sideways; `tables` asserts both declarations so nobody «unifies» them.
- **Tool cards: what is typed, what is shown** follows.
### Tool cards: what is typed, what is shown

- **A shell tool's args are a command, not JSON; a `write`'s args are a document, not
  JSON.** `applyToolArgs` writes `args.command` verbatim into `.targs` for `SHELL_TOOLS`
  and `args.content` verbatim for `DOC_TOOLS`; both start at the top. Captions: `.insep`
  («Comando (com timeout em 1m30s):») and `.outsep` («Resultado:»), remembered on
  `el.__lbl = {kind, timeoutSec}` so a language swap re-words them; `fmtTimeout` drops a
  zero tail (300 s → «5m»).
- **While the model types there is no parsed object — and no JSON may reach the box.**
  `partialString(raw, key)` is the ONE unescape door (`partialCommand` is a wrapper over
  it), `partialTimeout()` reads the number the same way, `partialEdits(raw)` **walks** the
  array (one entry per object reached, braces closed or not), and all of them read through
  `scanJsonString(raw, i)` — one machine for the command, the file, the path and both edit
  blocks, so a rule like «stop on a half escape rather than guessing» cannot exist in one
  place and be missing in another. A document is typed top-down, so the streaming box
  follows its **tail**, and `applyToolArgs` puts the whole file back at `scrollTop = 0` when
  the args complete. A card whose args never completed keeps the partial prose, not the
  partial JSON.
- **A scalar-only tool is a labelled list, not JSON**: `FIELD_ARGS` maps tool → rows in
  reading order (`read: [path, offset, limit]`) and **both doors paint it** —
  `applyToolArgs` and `paintFieldsDraft` (the `toolcall_delta` branch, which walks the
  fragment with `fragFields` so the rows arrive as the values do). `rowsText` is the one
  row-shape door (the floating dot `FIELD_DOT`, never `-`; text in the monospace box, never
  markup, so `textContent`/the ⋯ copy/the line stats/`markMore` keep working). ONE column,
  padded from the widest **label** in the current language. `fieldLines` returns null (JSON
  fallback) if the args carry **any key the table does not know** — an argument may never
  vanish quietly because the pretty list has no row for it. An unknown tool keeps its JSON
  on purpose. Rows are lazy, translated by `refields` (which restores the box's
  `scrollTop`), and `el.__fields` is deleted whenever the card falls back to JSON.
- **An `edit` while it types shows its two blocks, not a diff**: `• Ficheiro: / • Antigo: /
  <text> / • Novo: / <text>`, **no diff colours while typing** (a half-typed block would
  re-classify its chunks every frame and move red/green under the reader). «Edição {n}:»
  appears only when a second edit has started. The real jsdiff lands at `toolcall_end`
  (`.targs` → `.tdiff`), so `applyToolArgs` drops `__draftRaw` there: the diff owns the box.
- **Output boxes are windows, not balloons**: `.targs`, `.tres`, `.tdiff` are capped at
  `min(17em, 42vh)` and scroll on their own (uncapped, one `write` swap moved the page
  bottom 2070 px in one frame and stranded the reader mid-file). Each box carries its own
  pin (`__stick`) with the same disarm/re-arm rules as the page; `overscroll-behavior:
  contain` stops a flick inside the box from killing the page pin. A **shrink** must not
  disarm (`__lastSH`). Streaming shows the **TAIL** (pi's `partialResult` is a sliding
  window — slicing its head made the visible text shift and the top vanish character by
  character); finished results keep head + tail (`fullClip`, `OUT_CAP`) with an explicit
  «⋯ N earlier lines omitted» line, and the whole text lives in `el.__fullResult` so the ⋯
  copy and the line stats never see the cap. A result arriving from history is shown from
  the top.
- **Empty boxes are not painted at all** (an empty tinted strip reads as a broken bubble):
  the gates `.hasargs` / `.hasres` and their captions are set in `markMore()`, the one place
  every box writer passes.
- **The «cut off here» cue is a sibling overlay, never part of the scroller.** Each box
  lives in a `.tbox` wrapper (`position: relative`) holding the scrolling `<pre>` **and**
  `<i class="tfade">` overlays pinned to the wrapper's edges; `markMore()` sets `.more` /
  `.moretop` and writes `--fadeb`/`--fadet` (0..1), read from the overlay's own computed
  height — so over the last fade-height of scroll the cue dissolves in step with the last
  line sliding in. Gates are `> 0.5px`, not `> 6px` (a flung list stops at an exact pixel).
  Two designs are **banned**: a `position: sticky` `::after` inside the scroller, and a
  `mask-image` on the scroller or the wrapper — both make Chromium lose the scroller's clip
  and the overflowing lines get painted **outside** the box as a ghost line (seen on
  Android). The bottom rule must be `.tbox.more .tfade:not(.up)` (the top overlay also
  carries `.tfade`, so a plain selector can never switch off). `.tbox:has(.tdiff) .tfade
  { display: none }` — the diff's lines carry their own backgrounds. The jump list uses the
  same machinery (`.navscroll` is accepted by `markMore()`'s wrapper lookup, `.prebox` by its
  sideways twin `markMoreX()`/`fadeRampX()`, and so is a table's `.mdbox > .mdscroll` —
  `markMoreX()` also writes a table's `--cellmax` from the scroller's own painted width), so a change
  to the ramp moves all of them: keep them together.

### Scroll, pins, sticky headers

- Human scrolls glide, programmatic ones jump. A human scroll that moves **away** from the
  bottom must set `stickBottom = false` first, or the `ResizeObserver` and the scroll
  handler yank the reader back down as soon as anything grows. Jumping to an older turn is
  an upward move in disguise. Arrival scrolls (message deltas, `scrollIntoView`, rolls)
  stay instant on purpose. The FABs and the jump use smooth `scrollTo`, never `forceScroll`.
- **A resync that brings NOTHING new does not move an unpinned reader** (2026-12-12): the
  `sessionReady` redraw keys the incoming `get_messages` list against `LAST_MSG_KEY` (session |
  count | last ts:role — history is append-only) and, when it matches while `stickBottom` is
  false, puts the reader's anchored bubble (the `bulkSet` anchor, by index: the wipe destroys
  the element) back where it was instead of `forceScroll()`. New content, or a pinned reader,
  still lands the bottom. The reopen-with-nothing-new complaint is the reason it exists.
- A jump lands 24 px below the chat's top edge: a pinned bubble header sits at `top:10px`
  with a `--radius` plate tab above it, so landing flush parks the target's bar under that
  plate and the pulse points at a cut header.
- **Rolls**: every collapsible bubble keeps everything but its summary in one `.dbody`, so a
  *human* toggle animates a single box (`slideBody`) — unrolling down on expand, rolling up
  on collapse, with the header chrome riding along as `--padb/--sumpb-open/--sumpb-shut/
  --dbmt` so CSS and JS cannot drift. Programmatic `.open` changes (observer auto-close,
  `keepThinkOn`, `closeAllTools`) stay **instant** — animating them fights the auto-scroll.
  The `sliding` set guards the scroll handler while a roll changes height. `rollQuiet`
  (150 ms after a roll) keeps the browser's scroll-clamp from re-arming the bottom pin.
  `overflow: clip` creates no formatting context (children's margins escape it) so `.dbody`
  is `display: flow-root`; and a `border-box` can never be shorter than its own padding, so
  the wrapper that animates to `height:0` is padding-free (the 12 px inset lives on the
  children).
- **The sticky release tail** is `margin-bottom + details' padding-bottom` in Chromium and
  margin-only in Firefox (details' *content* box vs *padding* box), so `--padb` is
  deliberately **2px** and 10 of the old 12 px of bottom room ride as `margin-bottom` on the
  last painted `.dbody` child (`.msg.tool:not(.hasres) .targs` carries the same margin,
  because `:last-child` misses a hidden result box). At rest the look is identical; the
  release tail is 12 px in Chromium and 10 px in Firefox, never 22.
- **Sticky bubble tops**: `.msg` has NO padding by design (children carry it), so the header
  bar spans the full bubble width and is its own rounded top — do NOT add padding back to
  `.msg` or negative margins to the bar. The fade veil hangs below the bar and the body's
  top padding is what hides it at rest. The veil lives on the coloured panel (`::after`,
  bubble-width, inset 12px so it never licks the rounded corners) and its background is
  **two** layers, both load-bearing: the veil gradient AND a solid `var(--fade)` band
  `100% calc(100% - var(--veil))` — drop the solid one and an OPEN bubble's header paints
  page-coloured. The page plate (`::before`) spans the full list width via `--extL/--extR`
  (kept fresh by `syncMsgExtents()` + `msgRO`, measured through `clientWidth`, not the
  border box — that overshoots the scrollbar and summons a horizontal one). **Both plate and
  veil keep `pointer-events: none`**: a pseudo-element's click is attributed to its element,
  and with hit testing on the plate the whole side gutter of an OPEN bubble became a click on
  its own header. The plate is page-coloured only, with the page-colour wash under its
  EXTENSIONS only (never across the bubble body, or it stacks under the veil and the band
  reads darker). Browsers disagree about IntersectionObserver vs `position:sticky` — do NOT
  re-add sentinel/IO logic for stickiness.
- **Do not «fix» the seam of a bubble's own body that stays visible under a pinned bar.**
  The plate and veil are at `z-index: -1` (they exist to hide *foreign* bubbles in the
  gutters), so no veil tuning hides it. A page-coloured cover plus a fake rounded closing
  band was built, measured and shipped — the user called it «terrível … muito mau mesmo e
  buggy» and asked for a revert (2025-11-15). The seam is accepted; do not re-attempt
  without asking. **Settled 2026-11-23, and it is not an open defect:** the thing the eye was
  catching was answered a different way — the *release point* moved (`--padb` 2 px plus the
  margin tail) and the veil later grew its second, solid layer. What stays forbidden is the
  fake-band technique, not the complaint.

### Selection (the phone, 2026-11-27)

- **Two owners, and they are not interchangeable**: CSS declares WHAT can join a selection
  (`app.css`: `#chat { user-select: none }` plus an allowlist — `.md`, `pre`, `.tres`,
  `.targs`, `.tdiff` — the INVERTED form, because a list of chrome grows forever and a list
  of text does not; the `.tfade` bands need their own `none` since they live inside a box
  that is text), `app.js` declares HOW FAR it reaches.
- **A selection never reaches past its TURN** (the user bubble that opened it to the next),
  never its bubble: one pi message is spread over a text bubble, a reasoning bubble and a
  dozen cards, so a wall per bubble cuts an answer in half. Same notion as the re-anchor
  dedupe's `TURN_CAP` walk, for the same reason.
- **Write the selection only when it is already outside its turn** (the pair rule), and move
  only the far end: the anchor stays where the reader put it, so the handle they hold stays
  theirs. `selWriting` guards re-entry (our own write fires `selectionchange`), `turnMemo`
  keeps a drag from walking the chat per event.
- **A selection handle owns the finger** (`selectionHolds`, the twin of `scrollerWants`,
  decided once per finger at its START point, inside `bindPanelDrag`): dragging a handle was
  opening the drawer, which is what made selecting feel like an accident.
- **The doors that END a selection** are the panel gesture, `fullResync`, `insertOlder` and
  `__bulk` (their bubbles may be the ones the range points into). Deliberately NOT a plain
  scroll: select → scroll → copy is a real flow on a phone, and a selection that survives it
  is still capped by one turn.
- **A double-tap inside a box of code or output selects ONE LINE** (`selectLineAt`; the caret
  is a char offset in `box.textContent` and `pointAtOffset` maps it back to a text node — a
  diff spreads its text over spans). Prose keeps the native word selection on purpose.

### Chrome: sidebar, header, menus, composer

- **A folder change lands on the «Diretório atual» caption** (re-anchored 2026-11-27 from the
  «Diretórios» head: «vamos alinhar pelo "diretório atual"… o sidebar está sempre a fazer
  scroll para trás e para a frente»). Three rules, in this order, through the three doors that
  ARE a navigation — `browse(path, true)`: a folder row, «Ir»/Enter, a folder just created — and
  measured *after* the new folder is painted and `await loadSessions()` (only then are the new
  list's height and the sessions list above it known):
  **1.** the caption is above the `aside`'s top edge → bring it back down to the edge;
  **2a.** not above, and the new list does not fit under it → bring it to the edge;
  **2b.** it all fits → the caption lands on the **exact screen pixel** it held at the instant
  of the tap (`browse` captures `dirNowPixel()` before anything is repainted and `revealDirPanel`
  puts it back, scrolling the panel if it must). The jump 2b undoes is the sessions list ABOVE
  the caption changing height with the folder; a redraw of the SAME folder (boot, every
  `/api/status`) still never touches the reader's scroll.
  «Fits» is measured on **PAINTED boxes** (`getBoundingClientRect()`, never «rows × row-height»,
  never the list's `scrollHeight`): at the wide tier `#dirList` is capped at 26vh and owns its
  own bar, so 20 folders paint as ~5 rows («a altura deve reflectir os 5 visíveis, não os 20»).
  Two consequences of that geometry, both measured, both printed by the scenario, neither to be
  «fixed»: a caption can only *reach* the top edge when there is a window of content **below**
  it, so with a list that fits it lands as high as the panel can go (`scrollTop = max`; measured
  116px) — and at the wide tier rules 1/2a are unreachable (the whole scroll, 494px, is shorter
  than the caption's offset, 554px, and the category, 254px, is shorter than the 847px window):
  the wide tier **always** pins, a 20-folder list included. `side` guards all of it
  (`alignOk` both doors with `catFits === false` and the caption at the edge; `rule1Ok` — the
  caption was off the top and came back, the pixel deliberately not preserved; `pinOk`, narrow;
  `widePinOk`, wide — both with `ses 0 → 3` session rows as the real shift and the shift itself
  required ≥ 20px, so a guard cannot pass on a fixture that changed nothing).
  The drawer's ✕ (`#closeMenu`) is `position: fixed` and rides OVER the panel's content, and
  its press beating whatever is under it is the whole rule (the user, 2026-11-27: «todo o
  conteúdo do sidebar pode ficar à largura total, a única exigência é que um press no X tenha
  sempre prioridade»). Priority is **stacking order** (z-index 45 over the panel's 40), not a
  reservation of width — the `.pathrow { padding-right: 46px }` that used to live here was the
  wrong shape of answer: measured, the ✕ is over the path row in only a narrow scroll window
  (the row y 24…63 against the fixed circle at 12…50) while the band was paid at every
  position, and it never covered the places where the ✕ does pass over controls (the Sessions
  head at scrollTop 0, a folder row at the panel's bottom). What the landing state must never
  do is park a CONTROL under the circle, so `revealDirPanel()` nudges after aligning —
  DOWN means LESS scroll (`Math.max(0, …)`, never un-scrolling out of the section) — until the
  circle's bottom is above the top of **the current-folder line** (`#curRow`, since the redesign
  of 2026-11-27 below; before that it was the first folder row, and before that the path row).
  The caption itself is a heading — chrome, never a press target — so it may ride under the
  circle, and so may a **favourite row** above the caption: clearing those too would push the
  caption off the edge and break rules 1/2a, and the ✕ already wins there by stacking (`pressOk`
  taps one for real). That is `side`'s `clearRow` inside `alignOk`, and its `stackOk`/
  `pressOk` (the pilha at the ✕'s centre at three panel positions, and a real tap there that
  closes the drawer instead of opening the folder under it). `.currow input { min-width: 0 }`
  stays for its own reason: a flex item's content-based minimum refuses to shrink, and the
  items spill past the container's padded edge.
- **The current folder is the FIRST LINE of its own list, and that line is a button** (`#curRow`:
  `#pathBtn` + `#pathInput` + `#goBtn` + `#favBtn`; there is no `.pathrow` any more — the path box,
  «Ir» and ★ under «Diretórios» were a FORM at the top of a LISTING). Resting state: one line, the
  path with an ellipsis, `cursor: pointer` (never a caret), tooltip/`aria-label` = the path **and**
  `T('path_tap')` — both re-baked by `paintPath()` on every browse and every language swap (the
  PATH is never re-worded). Pressing it (`pressAction`) swaps in the editor: the input focused and
  select-all, «Ir» shown, the **star hidden** (`.currow.editing #favBtn`) — and the three ways out
  are Esc (`stopPropagation`, so the global Esc doors never see it), a press outside the row (a
  capture-phase `pointerdown` installed only while editing), and any navigation. `browse()` calls
  `paintPath()` and never touches `pathInput.value` — so the page's only reading of «where we are»
  is `#pathTxt`; the scenarios navigate through the programmatic door (`pathInput.value` +
  `goBtn.click()`, which fires on a hidden control) but the ONE real-door probe is `side`'s
  `editOk`. **The row never grows** (asked: «sem aumentar muito ao tamanho da linha»): the label,
  the input and «Ir» are all sized to the same box, because at the phone tier `input/button {
  font-size: 16px }` with the UA's `normal` leading painted the editor 4 px taller than the label
  it replaces (measured 35→39 px, and the culprit was «Ir», not the field — `side` prints each
  child's height). Guard: `editOk` (±2 px) and `favs`'s `rowStarsOk` (the three kinds of row equal
  within 3 px).
- **`hidden` is a state for assistive tech, not a paint**: an author rule that sets `display`
  beats the UA's `[hidden] { display: none }`, so `el.hidden = true` on a control whose class
  rule says `display: block|flex` leaves it PAINTED. The house idiom is an explicit
  `<el>[hidden] { display: none }` — already there for `#lbDel` and `#pushRow`, added for
  `.currow .curpath` on 2026-11-27, where the omission left the path label next to the editor
  instead of under it («o input não tapa totalmente o texto»). A state guard reads the
  **painted box**, never `.hidden`: `editOk` read the attribute and stayed green over a bug
  that was visible on screen.
- **Every folder row carries its own star** (`.rowstar`, `aria-pressed`, filled hangs off that
  attribute, the svg CLONED from `#favBtn` so the sidebar's stars cannot drift apart): empty adds
  the favourite, filled removes it, and the tap must never open the folder it sits in — hence
  `pressAction`, whose `stopPropagation` is what keeps the row's `onclick` out. The 32 px right
  band is paid on **every** row and never appears/disappears: a padding only starred rows wore
  would re-wrap the names of the list the reader scans (the row-star toggle changes the FILL, not
  the box). `#dirList .entry` also gained `.nm` (one line, ellipsis, the path in `title`) so the
  star band can't be overrun by a wrapped name. Guard: `favs`'s `rowStarsOk`/`starTapOk` (the ink,
  not the button's transparent padding, must clear the name; a real tap writes `config.json`, does
  not navigate, and the second tap removes it — with the point RE-READ before each tap, because the
  first star grows the favourites list ABOVE the folder list and moves every row down 34 px).
- **A favourite row is ONE flex row** (`display: flex; align-items: center; gap: 6px`): the drawn
  star (`flex: none`), the path (`flex: 1; min-width: 0` — the same minimum the path row's input
  needed) and the ✕ (absolute, inside the row's own 30 px right band). A `<div class="nm">` inherits
  `display: block` from the session rows, which broke the favourite into TWO lines (the row 56 px
  tall, the path under the star) while the CSS comment above it said «the path on ONE line».
  `favs`'s `mesmaLinha` flag measures the three rects at all three tiers.
- **The reader's favourite folders live on the SERVER** (`config.json → "favs"`, `POST
  /api/favs`, and the list rides `/api/status` — there is no `GET /api/favs`): the phone and
  the laptop reach the same process, so one list is one list, where a localStorage list would
  be one per browser. The write is read-modify-write from the FILE (a hand edit made while the
  server runs must survive it), and the read is mtime-keyed (a hand edit is picked up). Only
  *earning* a star requires the folder to exist: **removing one never may**, because the row of
  a folder that outlived its star is the only door that clears it from a phone.
- **`#favList` is a separate list from `#dirList`**, never inside it: `browse()` does
  `list.innerHTML = ''` on the folder list at every navigation, which would wipe the
  favourites from the screen while the server still holds them. A favourite row navigates
  through the same door as a folder row (`browse(path, true)` — it brings the panel alignment
  with it) and its ✕ is `pressAction`, so the tap never also opens the folder. The caption
  («Favouritas (N)») is not rendered at all when there are none, and a path is never
  re-worded by a language swap — it is not chrome we draw.
- `aside` is `overflow: hidden auto` (the sections are regularly taller than the window;
  a plain `hidden` clipped the Interface pickers out of reach). `#dirList`/`#sessionList`
  keep their own 26vh scroll on desktop, unlimited in the mobile drawer. «➕ Nova sessão»
  belongs to the Sessions section; «📁＋ Nova pasta» to the directory browser.
- **Two tiers, one meaning**: `#menuBtn` collapses the sidebar on a wide window and opens
  the drawer on a phone. The wide collapse ROLLS: the panel rides a `transform`, so the chat
  re-lays out ONCE per toggle and is at its FINAL width from the first frame of the slide (a
  collapse takes the room by leaving the flex row; an expand keeps its slot occupied and
  slides into it) — never animate the chat's width; the cost is measured and printed by
  `--scenario side` (~21ms/frame with 200 bubbles). `applySide()` is the ONE painter of `body.sideAway`,
  `aria-expanded` and the button's `title`/`aria-label` (state-dependent verb, so
  `menuBtn` must NOT carry `data-i18n-tt`). The choice is remembered as `webpi:side`; a
  stored «away» may never hide a phone's drawer — JS checks the same `(min-width: 761px)`
  query the CSS rule is gated on, and `matchMedia(...).addEventListener('change')`
  re-runs `applySide()` on a tier crossing. Collapsing re-runs `autoGrow()` (the composer's
  line count is measured in LINES and nothing else observes a width change), re-syncs
  `--extL/--extR`, and the chat's ResizeObserver re-anchors the FABs.
- **A sideways drag inside a box that can scroll that way belongs to the box, never to the
  drawer**: `scrollerWants()` (the gesture's lock) hands the finger to the nearest horizontal
  scroller that has room in the direction of the drag — sliding a table or a code block across a
  phone was opening the sidebar. At the box's end the same drag IS the swipe; the decision is
  made once per finger, and a box the finger is inside gets no `preventDefault()`.
- **Two big groups, header == the toggle**: `GROUPS` in app.js is the table of
  `[id, storageKey]`; open is the default (`'shut'` in localStorage opts out) and
  `applyGroups()` is the one painter. **`aria-expanded` is the single source of truth** —
  the chevron and the hiding hang off it
  (`.ghead[aria-expanded="false"] + .gbody:not(.rolling) { display: none }`); a second class
  to keep in sync is how the two separate. The chevron is drawn from border-widths per
  orientation, never `rotate()`, never an emoji.
  The bodies **roll** at the chat's tempo, with three rules: (1) `aria-expanded` flips at the
  START of either direction and a transient `.rolling` keeps a closing body displayed;
  (2) the body must be **armed before the flip** — the flip is what applies `display:none`,
  so measuring after it reports 0 and every collapse quietly falls back to instant while
  every expand still animates; and an *opening* body must still be CLIPPED; (3) the height
  goes **back to CSS** when the roll ends (cancel + drop the inline height, in the same task
  as the class) — a box pinned to a measured pixel stops growing with live content.
  The promise is a **px/frame speed, never a fixed duration**: two segments with explicit
  frame budgets, the slice inside the sidebar's window at `GROUP_MAX_PX_PER_FRAME` (60), the
  slice under the fold at `GROUP_TAIL_SPEEDUP`× that (3), floor `GROUP_ROLL_MIN_MS` (120),
  ceiling `GROUP_ROLL_MAX_MS` (1100), and which slice comes first is decided by **where the
  edge starts, not by the direction** (`visFirst = from <= win`). With
  `prefers-reduced-motion: reduce` there is no roll at all; neither a load nor a language
  swap ever animates. A hidden group keeps rendering (`renderSessions()` paints into a shut
  group, so reopening gives back what changed) and the two groups remember **separately**.
  Header height is one token (`--growh`: 40 base, 44 under `hover: none`).
- **One date rule, one formatter, in every tier and every list.** `fmtTs` is the only
  formatter (a nav row, a sidebar session row, the ⋯ menu time, the lightbox strip): a time
  alone for today, `dd/mm` + time inside this year, and the date **with its year** when the
  year is another one. There is no per-tier variant and no `withYear` option — a rule that
  changes with the viewport is not one rule (the desktop list once asked for the whole date
  and that re-created the exact complaint that started the rule: two doors of one page
  printing two different facts). A year on its own is never a date.
- **Where you are is said once, in the right place.** Three facts, three producers, none
  re-deriving from another: `#activeInfo` is the session file only (base name, or
  `(new_file)` — a word we draw, so a language swap re-bakes it); `#hereDir` is the whole
  path under the caption that names the list, never bold, cut with an ellipsis **never
  wrapped**, same string in its `title`, painted by `renderSessions()` next to the count,
  10 px of room below; `#stats` (tokens · context) lives in the active-session section
  after `.actions`, hidden by the same rule as the section (a token count of a session that
  is not running is a number that lies), and its numbers are re-asked at **every**
  assistant/toolResult `message_end` — usage is a per-message fact, so the % moves with each
  bubble, not only at `agent_settled` (2026-12-12). **Its two labels are chrome**: capital, at the app's
  ONE bold step (`600`, never the UA's 700), the number beside them staying plain `400`, and the
  space between label and number is a **text node** — two nodes without it copy «Tokens:1.1M».
  Guard: `nav`'s `stLbl`/`stLblW`, which compare the weight with what `app.css` declares. `#sessCount` is a **separate node** from the
  caption (`data-i18n` writes `textContent`, so a count baked into the `h2` is wiped by the
  next swap). A session row's name is ONE line cut with an ellipsis, `title` on the **inner
  span** (`markActiveSession()` owns the row's title — two owners for one attribute is how
  one gets overwritten).
- **The active session is emphasised, not renamed**: `markActiveSession()` toggles `.live` /
  `aria-current` / the tooltip by matching `el.dataset.path` against `activeSession`, never
  re-rendering, called from `updateStatus()` and the end of `renderSessions()`. The emphasis
  is an **inset box-shadow** hairline (never a border-width, which shifts the label) plus a
  soft accent wash, declared **before** `.entry:hover` so the later hover chip wins, and
  `.entry.live:hover` steps it brighter (the pointer must never darken the row the reader is
  about to click). No text change — a row whose text width changes re-wraps names in a list
  the reader is scanning. A hairline is not a name: `aria-current="true"` plus the
  translated `active_session` tooltip carry the fact.
- **The header's right-hand group**: DOM order `menuBtn · h1 · #navBtn · #bulkWrap ·
  .status`. The nav chip is **absolutely centred on the window** (`position:absolute;
  top/bottom/left/right:0; width/height:max-content; margin:auto` — layout offsets, never
  `left:50%` + a translate, which lands its 1px border on a fraction of a device pixel) and
  is out of the flex row, so `#bulkWrap` carries the row's ONE `margin-left:auto`
  unconditionally on desktop (two auto margins split the free space and park the icon
  mid-header). The model name is capped by `--navchip` (`header .status { max-width:
  calc(50vw - var(--navchip)/2 - 60px) }`, ellipsis on `#statusText`, whole line in the
  `title`); the phone tier keeps the icon on the title's side and has no chip.
- **The kebab (⋯) and the bulk menu**: the glyph toggles on `pointerdown`, never on `click`
  (on touch the click arrives ~300 ms later and lands on whatever is under the old point).
  Both use `pressAction(el, fn)`, which swallows that click with a **one-shot capture
  listener**, not a boolean + 400 ms window: on a busy page the compatibility click can
  arrive later than 400 ms, the window expires, and the action fires a second time — the
  menu opens and closes itself, which reads as «the button does nothing». `pressAction`
  keeps two rules: the action runs on every `pointerdown` whatever `pointerType` says, and
  the swallow is armed on `pointerup` (a press that slid off produces no click at all).
  - **Hover opens only on a MOUSE MOVE** (`pointermove` with `pointerType === 'mouse'`),
    never on `pointerenter`: a tap's compat mouse tail re-enters the control ~500 ms later
    with no `mousemove` anywhere in the same log. The hover area is the element's **own
    box** (`overOwnBox(el, e)`) — the invisible `::before` touch halo would otherwise let a
    point 8 px below open it. `bulkByMouse` records ownership: only an open the mouse caused
    may be closed by a mouse leave, after `BULK_HOVER_CLOSE_MS` (150 ms, the same 150 ms
    lets the pointer cross the gap to the panel); a press clears the flag, so a tap-opened
    menu keeps its three doors (a row, the backdrop, Esc) and the tail's `pointerleave`
    closes nothing. No time windows anywhere.
  - The panel is **centred on the glyph, clamped by the window, snapped to the device grid**
    (`left = glyphCentre − w/2`, then ≥ 8 px of daylight on both edges, both edges snapped to
    `1/devicePixelRatio`; the engine's placement floor is **1/32 CSS px**). Closed, it rests
    on `right: 0` — a closed `.kmenu` must not stretch the document (anchored left it hung
    27 px off a 320 px window and gave the page a horizontal scrollbar). The inline offset
    outlives the fade and is dropped `BULK_FADE_MS + 40` after the close, guarded by «still
    closed»; `BULK_FADE_MS` is tied to the CSS `.kmenu` fade by a static check.
  - Row anatomy: ONE `--rowh` token (40 base, 44 under `hover: none`) sizes the head AND the
    rows (a caption strip shorter than the rows under it reads as a label that lost its
    box); both boxes are `display: flex; align-items: center` (a block row puts its children
    on the text BASELINE, which parks the marks 4 px off the axis). Each verb is
    `[disc mark] + [family icon] + [label]`, the mark **drawn** with border-widths, all
    marks `aria-hidden` so the button's accessible name stays the label.
  - The button's box must stay shorter than the h1's line box (a 26 px box grew the bar
    40→45 px); the touch target grows with the invisible halo, never with the box.
  - The count line is **live**: a menu left open while the agent works would keep the
    numbers of the moment it was built, so a dedicated observer on #chat with
    `attributeFilter: ['open']` refreshes it (`details.open` is an ATTRIBUTE mutation — the
    childList observer misses every collapse), writing `menu.__cnt` only when the text moved.
  - A bulk change is human intent: `el.__bulk(want)` is the only door (tool card,
    `addThinkingMd` and `startThinking`), it claims the card (`state='user'` /
    `det.__user = true`) and owns `observe`/`unobserve`, and it claims **every card in
    range, not only the ones that change** — a card that already looked the wanted way was
    still in the automatic world and got closed as it slid out of view, quietly undoing
    «expandir todas». Expanding **materializes**, so the batch runs inside `batchScroll()`
    and `BULK_CAP` (400) stops with a fading line saying where. The reader is not jumped:
    pinned stays pinned; otherwise the first bubble under the top edge is put back at its
    old offset.
  - The menu's words are baked when it is built and it does not live inside #chat, so
    `langSel.onchange` rebuilds it if it is open.
- **Fades**: `flash()`/`warnMsg()` lines stay in the chat (facts about an action). Lines
  about a *moment* go through `flashTemp()`/`warnTemp()`: they fade after 6 s (`fadeMsg` —
  opacity first, then the box collapses, so the chat does not jump), and `clearTempMsgs()`
  removes them when the moment ends. A `kind` collapses the same moment into one line: if
  the newest element in #chat carries that `data-kind` and its fade has not begun, its
  countdown is restarted instead of stacking a second copy (the newest-element condition is
  not decoration — once something landed under the line, that moment is past and a new line
  is the honest record).
- **The composer is a wiring harness, not just a textarea**: `#composer` holds `#acBox`
  (the `/command` popup, above the composer, aligned to the field's edges), the framed
  `#field`, the file input, and `#fabBottom` anchored to the composer's top edge
  (`bottom: 100%`). The pending-chip row (`#attachBox`) is a sibling of #composer, between
  #chat and it. A relayout must keep: the iOS 16px font rule, the chip row's place, the
  acBox popup, the FAB anchor and the send-button state machine.
- **The input's height is measured in LINES, never pixels**: `line-height: 1.5`,
  `--grow-min-lines` / `--grow-max-lines` / `--grow-pad`, and `autoGrow()` sets
  `height = lines × line-height + padding`. An EMPTY field takes `--grow-min-lines`, never
  the placeholder's wrapped lines. `--grow-pad` is load-bearing for centring (one line plus
  twice the padding lands on the 40 px button circle) — the row is `flex-end` and any slack
  parks ABOVE the text, which reads as «muito espaço em baixo». The placeholder **labels**
  the box and is one line only («Insira o prompt» / «Type your prompt»); the full sentence
  lives in `title`/`aria-label`, and `setHintKeys()` swaps placeholder key and title key
  with the Enter-mode select so they never disagree.
- **The composer field is ONE frame, two pinned icons, and an honest text column**:
  `#field` is `display:flex; align-items:flex-end`, and the 40 px circles sit in the flex
  row pinned to its bottom, so they stay on the input's **last line**. **Banned**: absolutely
  positioning a button over the textarea, or padding the textarea to dodge it — the text
  column must stay a real flex column between them (that is what keeps the last line clear
  and puts the textarea's scrollbar to the LEFT of the send icon). The textarea carries
  `border: 0; background: none`; the frame is the only border and wears the focus hint
  (`#field:focus-within`), while `#composer textarea:focus { outline: none }` removes
  Chromium's native white ring. `#sendBtn` is **icon-only**: `data-state` picks both the
  colour class and which inline glyph shows; the words live only as `title`/`aria-label`
  baked by `updateSendBtn()` — so `#sendBtn` must NOT carry `data-i18n` (it would paste text
  into the button and wipe the icons). The generic `button.amber`/`button.danger` rules are
  *text* rules, so the glyph buttons need filled-circle overrides or an amber glyph sits
  invisibly on amber.
- **Focus hint, one for every control**: `outline: none; border-color: var(--thumb-hi)` —
  the border the control already has, same thickness, one step lighter. `--thumb-hi` is the
  scrollbar thumb's hover colour, the lightest neutral of the palette. Do NOT reach for
  `--accent` or white; never thicken with `border-width` (it shifts the label the moment the
  caret lands — the harness forbids it). A `box-shadow` ring was built, measured and
  **removed on request**; retune the colour if the step ever reads too faint (`--muted` is
  the next stop). `button.primary` and `#sendBtn.amber/.danger` out-specify the rule, so the
  hint is written out for them too. `:focus` for the boxes you type into,
  `:focus-visible` for buttons; the `transition` lives on the base rule (inside `:focus`
  only the wake-up animates).
- **The sidebar checkboxes are drawn, not native**: `appearance: none`, 18 px, fill
  `--panel2` and **never changes** when checked, edge `--border → --muted`, the tick one CSS
  elbow (`rotate(45deg)`, `#fff`) — no image, no emoji, nothing from the OS. The tick must
  be the one bright thing in the box (a tick in the edge's own neutral read as an empty box).
  Do NOT declare `border` in the base rule (it out-specifies the focus rule and the hint
  silently disappears), and `:checked` comes AFTER `:hover/:focus`.
- **Scrollbars are declared twice, on purpose**: the standard `scrollbar-width/-color`
  AND `::-webkit-scrollbar`. Where the standard applies Chromium ignores the pseudo-elements,
  so they never double up; deleting either half silently unstyles half the audience.
  Scrollers that hide their bar (`#lbTrack`) use id-scoped rules.
- **The lightbox / gallery**: clicking an attachment opens #lightbox; #lbTrack is a
  `scroll-snap` carousel and arrow-key glides MUST set `scrollSnapType:'none'` for the
  duration (mandatory snap eats every animation frame) and restore it at landing; the end
  arrow is kept clickable but inert via `.lb-off` (pointer-events:none would let the tap
  fall through to the stage and close it). Only current±1 slides have their `src` set.
  Composer chips open the same stage (`lbStaged`), and 🗑 (#lbDel) is hidden unless
  `lbStaged` — history is append-only. `updateGalleryBtn()` recounts `img.att` on every
  chat mutation and on a language swap.

### Icons and drawn glyphs

- Four masters in `static/`: `icon.svg` (display π), `icon-compact.svg` (heavy variant for
  16–48 px — the tab icon and the favicon source), `icon-maskable.svg` (full-bleed, glyph at
  0.86 to stay inside the 66% safe zone), `icon-badge.svg` (flat white silhouette for
  Android's status bar). They are **generated artifacts**: run `python3
  tools/make_icon_paths.py` after changing the design, then `python3 tools/make_icons.py`
  for the rasters. Tweak the numbers in that script; never hand-edit the path data.
  The π is calligraphic geometry (centerline + width profile, offset along the normal,
  real thick/thin contrast, a −9° slant), never `<text>`: offline we cannot assume a font.
  Two tiers because hairlines vanish under ~64 px.
- The manifest lists PNG sizes **only** — never `sizes:"any"` SVG (Windows rasterizes a
  vector once at install time and scales it badly). It must declare every image the page
  AND the banner use, and it needs a `"purpose": "monochrome"` tier; adding a badge size
  means `make_icons.py` PLAN **and** the manifest together (`--scenario net` fails if a
  declared file is missing, if nothing is monochrome, or if a banner image is undeclared).
  The manifest is strict JSON and deliberately NOT in the worker's cache.
- `make_icons.py` paints the master into a window 384 px **bigger** than the artwork and
  crops: headless `--window-size` counts the (invisible) window frame, so every icon here
  once shipped with its feet cut off while still passing the size and ink-count checks.
  `raster()` therefore asserts all four canvas edges are painted, and `check_bbox()`
  compares each output's alpha bbox with the master's scaled one. Use `--sheet` to eyeball
  a rebuild (magenta behind, yellow frame — a missing strip cannot hide).
  Chromium cannot be trusted to raster an SVG `<img>` below ~128 px — hence 512 then
  LANCZOS, and the script aborts if a size comes out without accent-blue pixels.
- `_static()` falls back to `mimetypes.guess_type`: an extension neither list knows ships as
  `application/octet-stream` and with `nosniff` the browser refuses it. When adding an asset
  type, verify the served `Content-Type` matches what the manifest declares.
- **UI glyphs are inline SVG with `stroke="currentColor"`, never emoji** (an emoji carries
  its own side-bearings and baseline and can never be centered; its color ignores the
  theme). A `viewBox` must cover, on both axes, `arc center ± (radius + half-stroke)` plus
  the round caps of free ends — a box drawn around the path's points cuts a px off the tips.
  Verify with a zoomed screenshot plus the pixel run test: `node --check` and the eye both
  miss a 1 px clip.
- **A glyph in a circle is centred by its INK, not its path box**: a diagonal glyph's
  bbox-centred stroke mass sits elsewhere (the send plane measured 5 px high-right of the
  circle). Each glyph's viewBox centre is the ink's **optical centre** — the
  length-weighted centroid of the strokes — so asymmetric margins are the point
  (`ic-send` is `viewBox="0.6 -1.8 25 25"`). The `composer` scenario samples each path with
  `getPointAtLength`, maps it through `getScreenCTM()` and fails past 1.2 px (and fails if
  the ink comes within 0.8 px of the svg box). The one deliberate exception is the bulk
  header glyph (two nested rectangles): a centroid there is dominated by the back bubble's
  long top edge and parks dead space above the artwork, so that one is centred on its ink
  **box**, and the mark inside a bubble is centred on the **bubble's body edges**, not on
  the glyph's box.
- **Scale must be exactly 1 and every coordinate a multiple of 0.5.** A 21.7u viewBox drawn
  at 20 CSS px is a scale of 0.9217: each stroke lands on a different subpixel phase and the
  eye reads a faint seam between two neighbouring strokes (and a `border-box`/`translate`
  centring has the same failure mode — a composited offset is never snapped to whole device
  pixels; layout offsets are).
- **Phase rule**: with an ODD `stroke-width`, every axis-aligned stroke centre must sit at a
  HALF-UNIT OFFSET **FROM THE VIEWBOX ORIGIN** (not from 0 — with `viewBox="1.5 …"` a path x
  of 3.5 is at device offset 2.0 and splits); an EVEN width needs integer offsets. An svg
  with NO `stroke-width` silently draws at the UA default 1 — which is how one of these
  glyphs shipped while the notes claimed 1.7. One origin cannot serve two families of
  coordinates; the only other lever is a thicker line, which closes the daylight — a visual
  choice for the user, not a correction. Fractional DPRs (1.25, 1.75) cannot be fixed by
  coordinates at 1px.
- `snapLiveBoxes()` pins the element's own box: at DPR 1 a flex row hands an icon a
  fractional left, and nothing inside can be sharp if the origin is not on the grid. Four
  facts: the written offset must be a multiple of **1/32 CSS px** (LayoutNG's placement
  floor); a ResizeObserver does not report POSITION changes (what moves an icon is TEXT —
  the h1 gains the model name when `/api/status` answers), hence a MutationObserver over the
  header subtree with `#bulkMenu` excluded; `getBoundingClientRect()` includes the offset
  already written, so subtract it before aiming again; and a RO callback runs before the
  layout that triggered it, hence aim-then-aim-in-the-next-frame. A box centered absolutely
  with auto margins needs the mirror (`left`+`right`, `bottom`), a relative box takes a lone
  offset 1:1.
- **Letters inside a glyph are their own geometry**: stem weight 1.5 (not the bubble's 1.8),
  rectilinear where the rest of the mark is a rectangle, joins round, ≥ 1.0u of clear space
  inside a letter, ≥ ~1u of daylight to the frame. Write the placements as ONE equation and
  solve it rather than nudging by eye.
- While a glyph is under trial, the compare PNG goes at the real size and at a faithful zoom;
  the artwork a change replaced lives in **git history** (`git show HEAD~1:static/icon.svg`),
  not in a backup folder — `tools/glyph_backups/` and its rule were removed on 2026-11-23, the
  day the repository started. A sheet you render yourself is subject to the window-frame rule
  above.

### Notifications and web push

- `agent_settled` → `ding()`: a WebAudio chime with an exponential envelope (a linear
  attack, or a stop before the tail decays, is an audible click), `navigator.vibrate` when
  visible, a native notification when hidden or when vibrate fails. On Chrome/Android
  `new Notification()` from a page is an illegal constructor — `sw.js` +
  `showNotification()` is the only legal door. `static/sw.js` is served at `/sw.js` so its
  scope covers `/`, and it does exactly three jobs: notifications, push, the offline shell.
- **The trigger is the live pi stream only** (`_read_stdout`), gated by `turn_open` set by
  `agent_start` — never a ring replay, or a reconnect would announce a finish nobody asked
  for. The announcement is the END OF A TURN: `agent_end` exists but is not final (pi may
  auto-retry, auto-compact or continue) — only `agent_settled` is. A long tool inside a turn
  that then keeps working announces nothing at minute five, and that is correct.
  `process_exit` with a turn open also announces.
- **An aborted or stopped turn announces nothing anywhere**: `/api/command` raises
  `bridge.aborted_turn` before writing `abort`, that turn's `agent_settled` skips the push
  and stamps `webpiAborted:true`, and `user_stop` suppresses the `process_exit`
  announcement; both flags reset in `launch()`. Deliberate: the push is per endpoint, not
  per window, so aborting on one device silences all of them.
- **One alert per settle, per device.** The page alert and the worker's push banner use the
  SAME notification tag (`webpi-answer`) and both **cancel-then-show** (a tag still in the
  shade makes the new post an in-place update, and Android never pops an update). The page
  marks the worker with `local-alert` when it alerted the device itself, so a push arriving
  within 5 s of that is acked but banner-less. The banner BODY is byte-identical across the
  two channels on purpose (app `notif_ready` ≡ worker `TXT.done`).
- Config `config.json → "push"`, **off by default**; changing it needs a `server.py`
  restart (which restarts this session). `PushHub.send_async` runs on a thread — never
  blocks or breaks the relay. `Urgency: high` and a generous TTL (default 300 s): with
  `normal` the push service defers into the Doze window, the TTL expires and the alert
  silently never arrives. A failed send **keeps** the endpoint; only 404/410 prunes it.
  VAPID with stdlib + the openssl CLI (`der_to_jose()` for DER → JOSE `r‖s`);
  `tools/make_vapid.py` writes `~/.config/webpi/vapid.pem` (0600, outside `static/`) —
  replacing the key invalidates every subscription.
- **The page cannot turn this on**: `#pushRow` exists only when `/api/status` says
  `push.state === 'on'`, and `pushAdopt()` runs on **every resync**, not once at boot — one
  failed status request used to hide the row for the rest of the visit and a missing
  checkbox read as a removed feature. A browser with no push service never settles
  `subscribe()`, so it is wrapped in a 10 s timeout: the checkbox must go back unticked
  with a line saying why. The three POSTs go through `apiPost()`/`pushPost()` — do not
  re-inline the options.
- **Language is per ENDPOINT, never the global «last window that beat»** — the page that
  knows the language is exactly the page that is frozen, so `LAST_LANG` is always somebody
  else's. `/api/subscribe` carries `{endpoint, lang, c}`; `PushHub` keeps the lang in
  `push.json` next to the address (pruned with it); the page re-posts on every load and on
  every language switch (a user gesture, the only door with the new language in hand).
  **And the pair has a copy INSIDE the worker** (IndexedDB, one pair per device — writing a
  pair prunes the others) because the server may not be there to be asked: the language
  rides the `push_ack` *reply*, and that reply needs exactly the link a push exists to
  replace. The worker acks which source it used. Only an unknown endpoint falls back to
  `LAST_LANG`. Never put the language in the payload: a body needs RFC 8291 crypto (banned
  above) and the endpoint already identifies the device.
- **The ack is the instrument and has a blind spot exactly where it is needed most**: no
  link, no `push ack` line, so a banner drawn offline can only be read from the eye. `push
  ack` lines name the stage and the worker (`push in rev=<SW_REV>`, `banner shown lang=…
  (local copy) (asked the server: yes|no)`, `banner skipped: page bell rang Nms ago`,
  `banner FAILED: …`). No ack at all = the worker never woke (an old worker is the first
  suspect); `banner shown` with nothing in the shade = the OS's presentation policy.
  The page reports its worker revision (`reportWorkerRev()` → `what-rev` →
  `/api/push_ack`), so *which* worker a linked device runs is a log reading
  (`grep 'asked by the page' webpi.log`). **Bump `SW_REV` with any change to the push
  path**; a new worker only activates once no old page holds it (close and reopen twice).
  A cancelled FCM token is not always a 410 — check the store before blaming the phone.
  **Android heads-up is pure OS policy** (channel «Predefinida» = sound+icon+shade row and
  NO pop-up; only «Alertar» pops; blocking/allowing the site in Chrome RE-CREATES the
  channel at Predefinida; heads-up never draws with the screen off without the OS «wake
  screen» setting). `tools/push_probe.py` sends one push through the shipped sender.
- **Nothing is gated on `beatAge` for the send**, on purpose: with several windows open, a
  live laptop would silence the frozen phone — which is the audience the push exists for.

### Accessibility names

- Every caption in the sidebar must actually NAME its control («Enter key» was a `<label>`
  with no control, so `#enterMode` had zero labels).
- A `<summary>`'s accessible name is its CONTENTS, and its contents include the ⋯ and the
  decorative 🔧: `ariaName(sum, b, tstat)` points the name at the two words that ARE the
  label, by generated ids (`uidSeq`, one door), re-computed live so the ticker keeps
  speaking. Decorative marks are `<span class="ic" aria-hidden="true">`.
- The ⋯ has a name: `ariaLbl(el, key)` is `putLbl` for a name that lives in an ATTRIBUTE,
  and `relabelChat()` re-derives every `#chat [data-lbl-aria]` — a language switch changes
  what an AT hears.
- **Known and accepted**: the ⋯ and its `.kmenu` are DOM children of `<summary>`
  (interactive content inside a DisclosureTriangle); Chrome prints it, axe flags it. The
  only cures are moving the ⋯ to a sticky sibling with the SAME `top` or replacing
  `details > summary` — both land in the pin zone; measure with `--scenario pin` and `sep`,
  and ask the user first (this is the neighbourhood where a «clean» refactor cost a session).
  **Decided 2026-11-23: leave it.** No user-visible defect is recorded anywhere in HISTORY; a
  `<span role="button">` swap does not silence the axe rule (it reads roles, not tags); and the
  bar's paint (plate, veil, radius, the `.kebab.open` lift) belongs to ONE element's
  pseudo-elements, which a sticky sibling would have to split.

## Adding a language (i18n)

All strings live in one `I18N` object in `app.js`, one sub-object per language, keyed by
the short code. Two edits:

1. copy the whole `en` block and translate the **values** — keys and `{braces}` stay
   byte-identical;
2. add `['xx', 'Endonym']` to `LANGS` (use the language's own name).

Nothing else: the picker refills itself, the choice persists as `webpi:lang`, an unknown
code falls back to English.

- `T(key, vars)` falls back to `en`, then returns the key itself — a typo shows the key on
  screen. Loud on purpose; do not paper over it with a silent default.
- `PL(base, n, vars)` picks `base_s` / `base_p` (and passes `vars` to `T`), so every
  countable noun needs both forms. More plurals ⇒ extend `PL`, never inline conditionals.
- Static chrome is translated by attributes in `index.html`: `data-i18n` (textContent),
  `data-i18n-ph` (placeholder), `data-i18n-tt` (title **and** aria-label);
  `applyI18nStatic()` re-applies them on every switch.
- Strings baked at use time (session-row tooltips, the status line, the gallery button, the
  📎/chip tooltips, a tool card's «Resultado:») must ALSO be re-rendered by
  `langSel.onchange` (`updateStatus(...LAST_ST)`, `renderSessions()`, `updateAttachUI()`,
  `relabelChat()`, `updateSendBtn()`; `updateGalleryBtn()` runs inside `applyI18nStatic`).
  Otherwise they keep speaking the old language until reload.
- Labels drawn **inside the chat** follow the language too: `putLbl(el, key, vars, lower,
  suffix)` stamps `data-lbl` and remembers the vars, and `relabelChat()` rewrites every
  `#chat [data-lbl]` in place; `putLblN(el, base, n)` re-derives the plural from the
  count. Numbers are a **sibling span**, never concatenated into the word (the 1 s ticker
  rewrites only `el.__statTail`). Covered: the `.who` header of a user/steered bubble, the
  💭 summary, the ⋯/«resultado» title, `.tstat`, the extra line counts (`addStatCount`),
  the ✂️ divider, the busy line's «a processar / a ler / em cache», `.outsep` (via
  `suffix: ':'`).
- **Case is part of a label, not of the language.** Chrome drawn *as a control* starts with
  a capital («↻ Tentar de novo», «🗜 Compactar»); lowercase is reserved for words inside a
  sentence we draw (`lower: true`). `--scenario net` checks the offline retry button.
- Deliberately **not** re-translated: the words **pi** wrote (message text, tool output,
  diffs, tool names, the path fragment in a tool header). Rewriting history mid-session
  reads as a bug. The one leftover inside a code box is the «⋯ N linhas anteriores
  omitidas» line: it re-derives on the next render rather than in place.
- pi's **jargon is not exempt**: a label we draw is chrome («steer» →
  «redirecionamento»). The **opposite** is equally deliberate: «prompt» stays untranslated
  in the Portuguese placeholder — that jargon has no plain equivalent and it is the word the
  user types *into* that box. Do not «fix» either.
- A placeholder **labels** the box and is never a keyboard lesson; it must fit one line at
  the tightest real viewport (320 px, 16 px mobile font) — the `composer` scenario fails if
  it stops fitting.
- Emoji flags in the picker are a deliberate trade-off (a flag is a pair of regional
  indicators: a picture on Android/macOS, letters on Windows). Do not «fix» it; do not add
  anything that is not a single codepoint (ZWJ sequences really do break). A flag that must
  be a picture everywhere is an *image* next to the `<select>` — `<option>` cannot hold one.

Check with `node tools/check_i18n.mjs` (key parity, `{placeholder}` parity, `_s`/`_p`
pairs, dead keys; non-zero exit). The run check is `--scenario lang`: it builds bubbles
with the real producers, switches language, and fails on any label left in the old language,
any raw key, or any word of pi's that moved.

## Known browser landmines

- **Install metas come in PAIRS**: `mobile-web-app-capable` (standard, what
  Chrome/Firefox read — without it Chrome warns on every load) and
  `apple-mobile-web-app-capable` (what iOS below ~16.4 needs). Dropping either is a silent
  regression; `--scenario net` asserts both plus `manifest` and `theme-color`.
- **CSS comments are `/* */` ONLY** — `//` is invalid and the browser recovers by silently
  eating the NEXT rule (bit twice here; one victim: `#dropZone`).
- **Textarea auto-grow keeps `font-size: 16px`** — smaller makes iOS Safari zoom on focus.
- **`z-index` inside a stacking context only competes locally**: the kebab menu lifts its
  whole header to 50 — never while the mobile drawer is open.
- **Inside an `ev()` template literal in the harness**: a backtick in a comment closes the
  template; a regex literal is eaten by the template's escape rules (`/\s+/g` arrives as
  `/s+/g` and quietly deletes every *s* from the string being measured); a `\n` there
  arrives as a raw newline inside a quoted string. Use plain string methods, quotes in
  comments, and `split(String.fromCharCode(10))`.
- **A scenario step that measures the menu must open it (Esc first).** Geometry of a
  `visibility: hidden` menu is still measurable, so a stale step prints perfect numbers about
  a menu its own previous tap had just closed. Likewise a step must **establish its own
  starting state**, and an act that mutates the shared stubbed `get_messages` leaks into the
  NEXT act — snapshot what was already there and filter it out.
- **Read the ancestor's transform before tapping a menu row**: `getBoundingClientRect()`
  includes it, and during `.kmenu`'s entrance slide the rect is 3–4 px too high — the tap
  lands in the gap above the panel, which is an outside click, so the menu closes and the
  step looks like it worked while the verb never ran.
- **`getComputedStyle` read in the same task as `focus()` returns the transition's first
  frame** — wait ~250 ms. And `:focus` does not match at all while the *document* is
  unfocused (a headless page that never received a real mouse event reports
  `activeElement` set and `input:focus` false).
- **The harness cannot separate pointer tiers**: this headless Chromium reports
  `(hover: none)` = true in EVERY configuration. Tier guards must be RELATIONAL plus a
  static read of `app.css`, never «40 px at 1200 px».
- **A guard about OWNERSHIP must count owners.** The roll probes measured a roll's speed and
  its resting state and never a mid-flight reversal: deleting the handover's `cancel` left
  `groups`, `pin` and `sep` all green (2026-11-23) while a second animation was alive on the
  same box. The invariant is «one animation owns a rolling box, and the newest roll lands it»,
  so the probe counts `getAnimations().length` per frame — that is what makes `handoverOk`
  false the moment a second owner exists.
- **A green duration can coexist with a red speed**, and a green set of box measurements can
  coexist with «não anima»: measure the edge the eye is at (px/frame of the clip, frames
  whose edge is inside the window) and print the frame series, not one sample. A
  mid-flight probe must live INSIDE the page (`ev('new Promise(res => setTimeout(…))')`):
  harness latency measures a roll that already finished.
- **`clientLeft` belongs to the element, not to the rect** — `rect.clientLeft` is
  undefined, the expression goes NaN, and CDP hands NaN back as `null`, which reads like a
  missing measurement instead of a broken one. `getBBox()` gives `width/height`, not `.h`.
- **A step whose measurement is a position must assert that position.** `nav`'s cut-off-cue
  ramp set `scrollTop = scrollHeight - clientHeight - 14` and read the cue's opacity 400 ms
  later; in a long run the list had grown under it, the real distance was ~40 px, the cue
  read `1`, and `rampOk` went red naming nothing. The step now re-asserts the scroll until
  the distance it asked for is the distance it holds, and prints it («distance actually
  held: 14px»). Same rule as the sidebar groups' `setGroupTo`: establish what you measure.
  **…and re-assert the park, don't write it once**: the app owns the scroll (`stickBottom`
  pins the tail), so a single `scrollTop` write lands and gets landed back — the `sel`
  gesture step needed a loop (up to 6 writes, printing `tries`/`lineTop`) before it stopped
  reporting «the fixture is outside the window» in a loaded run while being green alone.
  Assert **the measured thing's own rect** (the plant's first client rect), never the box's:
  a bubble taller than the chat window can never be «inside» it.
- **Stamp your own fixture children** (`el.dataset.selfix = …`) and read *them* in later
  acts. Two selectors that read fine alone lied in a loaded run: «the last non-tool bubble»
  is a webpi notice (no `.md` at all), and «the last own child with a `.md p`» is the
  compaction divider — it renders its summary as markdown and has no `.msg` ancestor.
- **A headless Chromium will not select from a synthetic mouse drag** (measured: `chars 0`
  through `Input.dispatchMouseEvent`), and the phone's long-press is not reproducible here
  at all. Plant selections with `setBaseAndExtent` and assert the state the guard promises;
  the gesture itself is not what the scenario can prove.
- **A selection inside a CLOSED `<details>` reads as empty.** Measured: the Range held 143
  chars (`cloneContents` too) while `Selection.toString()` said `0` — the card had just been
  auto-closed by `toolWatcher` because the fixture had appended something under it. Print
  `details.open` next to such a read, or pick a box whose card is open, before blaming a door.
- **A fixture created in the middle of a position-sensitive probe invalidates the first
  probe's own touch point.** Measured 2026-11-26: adding the code-block fixture between the
  table fixture's measurement and its drags pushed the table off the point, the point began
  hitting the new `CODE` element, and a *harness* ordering bug read as an app regression for
  ten minutes (the app was innocent — `git stash` proved HEAD did the same). Add fixtures
  *before* the probes that touch them, or after all of them.
- **Assert the pair, not the instant.** A mid-flight sample taken from Node (`state()` between
  two `Input.dispatchTouchEvent` calls) lands one step behind the finger: a heavier page makes
  it land one `touchmove` earlier, and a guard written as an instant range (`scrim opacity < 0.5`)
  flips for a reason that has nothing to do with the app (`drawer` after `tables`, red at HEAD —
  found 2026-11-26). When one quantity drives two readings, assert that they agree
  (`opacity == (w + translateX) / w`): it is a stronger rule and it is phase-independent.
- **A verdict of many conjunctions must print its flags** and the raw object each was
  computed from: that print is what turned «the scenario is red» into a reading in one
  look, and it prints on green runs too so red has something to be compared against.
- **An act that toggles must wait for the thing it started**: ~300 ms for a compatibility
  click, and longer than the animation it measures — a step that waits 250 ms on a 400 ms
  roll declares «it never collapsed».
- **Cross-scenario contamination (the rule, not a workaround)**: `order` and `net` were once
  green alone and red in a run — an in-flight redraw from an earlier scenario lands during the
  next fixture. Both halves are now repaired **by identity, not by timing** (2026-11-23):
  `net`'s churn step stamps the rows it opened, defuses a pending `resyncOnHello` and prints how
  many foreign notices it refused to charge; `order` stamps the bubbles its own event sequence
  produced (synchronously, right after the last event) and every measurement walks the stamp,
  with foreign nodes counted and named but never counted. Proven both ways: a bubble planted
  after the stamp leaves the verdict green and prints «1 de fora: msg assistant foreign»; after
  the change two full runs in a row were 24/24 (247 s each). The rule that fixes this for good:
  **a scenario counts and cleans only what it caused, never what the page happens to hold.**
  Never fix it by loosening an assertion.

## Other harness lessons worth keeping

- One `ev()` per group of acts: everything in one evaluate runs past the CDP timeout and
  comes back **null**, which prints as «the app lost every bubble». One act rewriting
  `postCommand` per group also stops it leaking into the next measurement. Any act group
  that can fail that way should print `__err` (`ev(expr, true)` catches the page's own
  exception).
- `const x = ev(...)` builds a PROMISE at definition time, so a later `await x` re-reads a
  value captured BEFORE the interaction — harness helpers are `() => ev(...)`.
- A scenario that leaves the page reloading, the chat dirty, the language switched or a
  menu open pollutes the next one: each scenario restores what it found.
- **A guard may be handed the sub-object it reads**, not its parent: a probe that returns
  `{wide, diag, …}` and is then read as `nd.dates` gives a half-check that is `undefined`
  for ever — it can only ever be false, prints «[] … undefined», and hides the half that
  works. Same family: a name reused by an earlier step (`b.rows` captured 390 lines earlier)
  measures another fixture and prints a confident lie.
- **Identity beats counting.** «This notice collapsed into the one already on screen» is
  proven by comparing the element the app returned, not by counting matching lines in the
  chat: a count charges the step for a line another scenario painted underneath, and stayed
  red for a year while the app behaved exactly as designed. When a step measures a
  precondition, it must **establish** it (drop what is not its own) and print how much it
  dropped, so contamination is reported instead of charged to the app.
- **For a floating overlay, priority is stacking order — never geometry you pay for.** The
  `padding-right: 46px` that «protected» the path row from the drawer's ✕ cost width at every
  scroll position and still left the ✕ sitting on top of a group head and a folder row elsewhere
  (`elementsFromPoint` at the ✕'s centre names what is under it: the ✕ is always first, so the
  guard has to ask what is SECOND). A guard for an overlay measures the stack at the positions the
  overlay can reach, and then lands a REAL tap there — a stack read alone does not prove a press.
- **A helper that lines the panel up must not call the app's own door when that door is what the
  step is about to test.** `favs` brought a row into view with `revealDirPanel()`; the moment that
  door was allowed to no-op («it fits, hands off»), the park did nothing, the tap landed inside the
  drawer's ✕ circle at y=43, and 11 of 12 flags went false about an app that had done nothing wrong
  (2026-11-27). A tap helper now parks the panel itself (align, then push DOWN clear of the ✕ — the
  same two moves, written where they are needed) and prints what it did.
- **A CSS comment that describes layout is not evidence.** The rule above the favourite rows said
  «the path on ONE line» while the cascade made it two (`.entry.fav` was a block and `.nm` inherits
  `display: block` from the session rows). I answered the user's «não era suposto…?» from that comment
  and was wrong. A geometry claim owns `getBoundingClientRect()`s at every tier it names (here:
  `favs`'s `mesmaLinha`), never a comment and never a `getComputedStyle` string.
- **A mutation anchor must be unique.** A `str.replace(old, new, 1)` aimed at
  `el.onclick = () => browse(path, true);` hit the FIRST match in the file (`dirEntry`, the folder
  rows), not the favourite row it was written for: the run came back green about an app the
  mutation never touched. Assert `count == 1` (or anchor on a trailing comment) and print the line
  number that changed.
- **An instant that compares a mid-flight sample with a settled state is phase-sensitive — assert
  the pair the app DECLARES.** `groups` charged the app for `|settled edge − last rAF sample| > 1 px`
  when the sampler legitimately landed one tail-slice step before the end (measured: last sample
  623px, the animation's last keyframe 768px and the settled box 768px — nothing snapped). The
  phase-free form of «the handoff is silent» is *the height the animation says it will reach* vs
  *the height CSS gives afterwards* (±1px) plus `getAnimations().length === 0` at rest: it bites a
  real snap (MG-1, the animation ending 60px short: three of four traces false, printed
  «keyframe 708px vs caixa 768px») and it does not care when the sampler ran.
- **A step that taps a *named* fixture row dies when the panel grows.** `side` always tapped
  `pasta_3`; one caption added above the folder list moved the rows out of the drawer's band,
  `rowPt` came back `null`, and the guard went false naming nothing about the app. Take any row
  fully in view (and print how many there were), and make the destination big enough that the
  claimed outcome is reachable — tapping an EMPTY folder cannot line a panel up.
- **A tier-dependent check must put the page in the tier itself.** After a step that calls
  `clearDeviceMetricsOverride`, the harness window is 520px — a «desktop» read there is a
  phone read that agrees with itself, and the check comparing two tiers is vacuous.
- **A sentence in the verdict can outrun the assertions behind it.** The `groups` OK line says
  «the inner list is never re-scrolled», which covers *during* the roll and *after* it lands; only
  *during* was asserted (`parked.top > 0 && rMid.sb.dl === parked.top`) while the landed number was
  merely printed — a mutation that zeroed `#dirList`'s scroll in the roll's `finish` ran **green**
  (2026-11-27). When a verdict says «never/always/sempre/nunca», walk every half of the sentence to
  a flag, and run the forbidden act at each half.
- **A claim that a guard works must come with the mutation that proves it bites** (disable
  the app rule, see the named flag go false, restore by exact text and diff to prove the
  restore). Two of this repo's guards were found to be vacuous exactly because nobody ran
  the mutation.
- A claim of the form «the app is fine, the scenario was red for the wrong reason» must come
  with the mutation that proves the guard bites — and with the mutation applied, re-run.

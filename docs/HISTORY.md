# HISTORY.md — the evidence behind the rules in AGENTS.md

**This is the archive of the old AGENTS.md, verbatim.** AGENTS.md holds the rules; this
file holds *why* they exist: the field reports, the measurements, the dates, and every
design that was tried and rejected. It is not read at the start of a task — you grep it:

    grep -n -i 'push\|plate\|veil\|fold\|ring\|frontier' docs/HISTORY.md

Before changing or deleting a rule in AGENTS.md, look for its entry here: if a design is
recorded as tried-and-rejected, do not re-attempt it without asking the user. When you do
change a rule, append a line here saying what replaced it and why (the entries below are
also the raw material for the «do not re-inflate AGENTS.md» rule).

---

# AGENTS.md — guidance for AI coding agents

Small project, no build step, no dependencies. Read this before changing anything.

## What this is

A local web UI that drives `pi --mode rpc` (a coding agent) through a Python
bridge. The browser never talks to pi directly: REST/POST commands go through
`server.py`, all pi output comes back as SSE events (`/api/events`).

```
browser ⇄ HTTP/SSE ⇄ server.py ⇄ stdin/stdout JSONL ⇄ pi --mode rpc
```

## Hard constraints (do not break these)

- **Stdlib only** in `server.py` (http.server, threading, subprocess, json).
  No pip installs. The front-end is three files: `static/index.html`
  (markup + the service-worker registration), `static/app.js` (all behaviour
  and all strings) and `static/app.css` (all style) — there is no build step,
  they ship as they are.
- **100% offline**: every library is vendored in `static/vendor/`
  (marked, DOMPurify, jsdiff). Never add a CDN link or `fetch()` to anywhere
  except the local server.
- **Bind to 127.0.0.1 only.** Remote access is by SSH tunnel, never by
  exposing the port. The tunnel is not just a pipe: it *manufactures a loopback
  origin*, and `http://localhost` is a secure context — that is the only reason
  the service worker, the notifications and Web Push work at all. Replacing the
  tunnel with a LAN/VPN bind would need real TLS (a browser will not run a worker
  over plain `http://10.x`), plus authentication (the app has none — the trust
  boundary *is* loopback), plus `LAN_MODE` must stop switching off the
  `Host`/`Origin` guards just because the bind is not loopback. Decided against
  on 2025-11-17; do not «simplify» the tunnel away. pi has `bash` — the server must never be reachable
  from the LAN.
- **Never kill pi processes blindly.** `webpi.sh stop` only kills processes
  named `*server.py` whose cwd is exactly this folder (Windows: `webpi.ps1`
  matches the absolute `server.py` path in the command line instead —
  always start python with an absolute script path). The webpi session itself
  runs *inside* pi: an agent editing this repo may literally be pi —
  `pkill python` would be suicide. Keep this rule in any script you write.
- **i18n**: all user-visible strings live in the `I18N` dictionary in
  `app.js` (`T('key')`, `PL()` for plurals). English is the default
  language, Portuguese is the second. Code comments are English.
  Adding a third language is one dictionary plus one line — see
  "Adding a language" below.
- **Nothing is duplicated from pi**: sessions, history and settings are read
  from pi's own on-disk state (`~/.pi/…`) through the RPC bridge. Do not
  cache pi state in the browser beyond localStorage hints (last session/dir).

## Architecture notes

- `server.py`: `EventHub` keeps a 400-event ring buffer so reconnecting SSE
  clients get a replay (`Last-Event-ID`); a *new* connection (last_id 0)
  gets no replay — the client refetches history instead (see `fullResync`).
  A single payload over `RING_MAX` (~200 KB) never enters the ring: a
  `get_messages`/`get_entries` answer is megabytes and a reconnect used to
  replay them into a client that throws them away (that command's `pending`
  id already timed out and was honestly retried). Small command acks stay
  replayable **on purpose**: that is what lets a brief SSE blip resolve an
  in-flight `prompt` without postCommand re-sending it to pi.
  `PiBridge` keeps exactly ONE pi subprocess; changing cwd/session restarts it.
- Security guards in `server.py`: `Host`/`Origin` allowlist (anti DNS
  rebinding, disabled only in LAN mode), `commonpath` confinement for static
  files, for the destructive verbs **and for the `session` argument of
  `/api/session_times`** (a GET that reads a session JSONL must answer only
  inside `sessions_dir` — an unconstrained path there lets a crafted request
  read any file on disk), and a `Content-Length` parse guard plus an 8 MB
  body ceiling on POSTs. Do not weaken these while «simplifying».
- Front-end resilience: `hello` with `running:false` auto-relaunches the last
  session unless the user stopped it manually (`userStopped` flag);
  `fullResync()` swaps the chat atomically (never blank the screen first).
- **Image attachments**: pi's RPC carries images natively on `prompt`/`steer`
  (`images: [{type:'image',data:<base64>,mimeType}]`) and stores them in
  session history — the history renderer must keep `type:'image'` parts, not
  filter text-only (images vanish on reload). The 📎 button gates on
  `get_state().model.input` containing `"image"` (captured in
  `refreshState()`); images are downscaled in-browser (canvas, JPEG ≤1600px)
  before sending. The `peer_prompt` multi-window echo carries images and
  stays out of the SSE ring on purpose. Drag&drop is gated by #dropZone
  (absolute overlay inside main, which is position:relative) and a
  dragenter/leave depth counter on window. Attachments obey the bubble, not
  the other way: `.msg .att` fills the bubble (max-width calc(100% - 24px))
  with a 440px height guard; `.msg` caps at 80% of the page width, floor
  260px.
- **Lightbox & gallery**: clicking an attachment opens #lightbox (whole
  window, fade in/out; "open in own window" uses a blank popup +
  document.write because browsers block top-level data: URIs). #lbTrack is
  a `scroll-snap: x mandatory` carousel — touch pans with native snapping;
  ‹ ›/arrow keys run a ~250ms rAF tween that MUST set
  `scrollSnapType:'none'` during the glide (mandatory snap otherwise eats
  every animation frame; restore it at landing, on an exact slide multiple)
  and disables the end arrow via `.lb-off` — keep it clickable but inert in
  JS (pointer-events:none would let the tap fall through to the stage and
  close it). #lbCtx strip shows "i/n · date · opening text", fades per
  image change, and jumps (pulse outline) to the owning message; images
  carry `__msg`/`__ts` set by appendImgs. Only current±1 slides have their
  src set (bitmap diet). **Composer chips open the same stage** (`lbStaged`
  flag + `openLightboxStaged`): a chip's thumb (cursor **pointer**, the hand, never
  `zoom-in`: it opens the same full-window stage a chat image does and every other
  openable thing here already speaks in the hand — a magnifier promises a
  zoom-in-place that never happens)
  that will actually be sent (already ≤1600px — what you review is what pi
  sees), the arrows walk the pending list, and because a staged image has no
  owning message yet, `lbCtxText` quotes the **draft in the textarea** where a
  chat image quotes its message. The X stays a pure delete (sibling button,
  never a child of the img). **Staged delete (#lbDel)**: the 🗑 sits next to ✕
  and is `hidden` unless `lbStaged` (`closeLightbox` re-hides it; the chat
  stage must never offer it — history is append-only). Deleting edits
  `attachImgs` + repaints the chips, then moves the reader: **previous**
  image, the **follower that shifted into 0** when the first one went, and
  the preview **closes** when nothing is left (nothing to stand on).
  🖼️ Ver média (#galleryBtn, Active-session
  section) opens the lightbox at the first image; `updateGalleryBtn()`
  recounts `img.att` on every chat mutation and language swap.
- **CSS comments**: `/* */` ONLY — `//` is invalid; browsers recover by
  silently eating the NEXT rule (bit us twice, one victim: #dropZone).
- **Reply alerts**: `agent_settled` → `ding()`: WebAudio chime with an
  exponential envelope (linear attack or a stop before the tail decays =
  audible clicks), `navigator.vibrate` when visible, native notification when
  hidden or when the Vibration API fails. On Chrome/Android `new
  Notification()` from a page is an *illegal constructor* — the only legal
  door is `sw.js` + `showNotification()`. `static/sw.js` is served at `/sw.js`
  so its scope covers `/`, and it does exactly three jobs: notifications, push,
  and a **network-first cache of the page's own shell** (the next bullet).
- **The offline shell (`sw.js`): what may be cached and what may never be.** The
  point is narrow — opening the installed app with the tunnel down must show the
  app, with its own offline state, instead of the browser's error page. It is NOT
  an offline conversation: nothing of pi's is ever stored. Three rules carry it:
  * **Network first, always.** Static files are served `Cache-Control: no-store`
    because the file names are never cache-busted; a cache-first worker would
    serve yesterday's `app.js` forever and every bug report would become a ghost
    («which worker does this device actually run?» is already a solved question —
    see `SW_REV`). The cache only answers when the network *fails*.
  * The fetch listener returns at once for a non-GET and for anything under
    `/api/`: an intercepted `EventSource` is a killed `EventSource`, and `/api/*`
    is pi. Only `CACHEABLE` is ever written back — the six shell files (`ASSETS`:
    `/`, `app.css`, `app.js`, the three `vendor/` libs) **plus the two images a
    banner asks for** (`NOTE_ICONS`: `icon-192.png`, `badge-96.png`, 16 KB) —
    because a push is the one part of the alert that must work with the tunnel
    down, and a notification whose icon cannot be fetched draws the OS bell and
    reads as somebody else's app (reported 2025-11-24: «recebo o push mas não
    aparece o ícone do pi»). That the cache is the right door was measured, not
    assumed: a throwaway CDP probe (a sandbox whose worker acks every same-origin
    GET its fetch listener sees) showed a `showNotification` asking for both files
    and **both requests arriving in that fetch handler** — so the cache, and
    nothing else, can answer them offline. `node tools/uitest.mjs --scenario net`
    parses `NOTE_ICONS` and the `icon:`/`badge:` strings out of the shipped
    `sw.js` and requires the cache to hold exactly those — **scan the DOOR, not only the
    field**: since the inline-route change the worker asks through `imgFor('…')`, so a
    literal `icon: '…'` scan finds nothing in `sw.js` at all, and this half of the guard
    was passing on `app.js` alone (found 2025-11-21; verified to bite — pointing the worker
    at `imgFor('/static/badge-72.png')` now prints `the banner asks for [… badge-72 …]`
    and turns the scenario red) (pointing the banner at a
    new file while the cache list stays behind turns red). Writing back everything
    same-origin would let ordinary use grow the cache for nothing (the other icons
    alone are ~108 KB) and none of it answers a navigation offline or draws a
    banner. A miss for those stays a miss (`Response.error()`) — serving HTML
    where a PNG was asked for is how a quiet feature grows a weird bug. A rebuilt
    icon (see *Icons*) needs one online load to refresh the device's copy — the
    same `no-store`/network-first trade that keeps `app.js` honest, and the right
    one. **Answered on the phone, and it was NO** (2025-11-21, read from the log,
    not from a guess: `push in rev=offline-7`, `banner shown lang=pt rev=offline-7`,
    and the page's own probe `worker rev=offline-7 shell=webpi-shell-v4 cache=8/8`
    — the worker and the warm cache were on the device, and the banner still came
    with the OS bell). So Android fetches a notification's images through the
    browser's own stack and **never consults the worker**; the cache stays in the
    design because it is what answers for a *navigation* and for the desktop
    banner — and now because it is the byte source for the inline route below.
    **The offline icon was then chased with three measurements, not guesses.**
    (1) cache the two images in the worker → the log proved the device ran
    `rev=offline-7` with `cache=8/8` and the banner still came with the bell;
    (2) declare the badges in the manifest as `"purpose": "monochrome"` and
    reinstall the PWA (so Chrome would hold them for the *app*) → still the bell;
    (3) read what the phone actually shows: **with the tunnel up the π shows in
    every slot, with it down only the app-icon slot survives** — the left disc is
    the installed app's own icon (Chrome holds that one), the status-bar / «L» chip
    is the `badge:` bitmap, and the only thing that ever fails is the *fetch*.
    What ships now is `imgFor(path)` in the worker: a `fetch(path,
    {cache:'no-store'})` reachability probe picks the URL when our server answers
    (the online case, byte-identical to what worked before) and otherwise hands the
    bytes **inline** — a `data:` URI built from this worker's own cached copy
    (`imgData`, base64 in 0x8000-char blocks, because `String.fromCharCode(...big)`
    blows the argument limit). Every banner ack now names the route it took
    (`icon=url badge=url` / `=data` / `=none`), so «the icon is missing» is a log
    reading whenever the link is up. **The field question is ANSWERED** (2025-11-21,
    reported from the phone): with the tunnel DOWN and the app in the background, the
    banner now arrives wearing the π, where the same situation used to draw the OS bell.
    With the link dead the page channel is impossible (backgrounded, and it cannot reach
    the server either), so the worker drew that banner, and the only way it had those
    bytes was `imgFor()` going inline from its own cache — so **Android accepts a `data:`
    URI as a notification image**. Two consequences: the other door (a versioned,
    long-`max-age` icon URL feeding the browser's own HTTP cache) is not needed and
    should not be built; and the ack blind spot stays exactly where it was documented —
    no link, no `push ack` line, so this kind of result can only be read from the eye,
    never from the log (the `what-rev` round trip only proves what a *linked* page sees). `--scenario push` asserts the
    inline route against the file on disk (the decoded byte length must equal
    `static/icon-192.png` / `badge-96.png`; verified to bite: truncating the base64
    prints `bytes: 100` and goes red).
  * The chat window says the absence ONLY in an empty chat (`chatHasContent()`:
    no `.msg`, no `.compactCard`, no `.chatTop`). A conversation that was on
    screen when the link died stays exactly as it was: it is pi's, it is not
    stored here, and wiping it to print «offline» destroys the one useful thing
    on the screen. `setOffline()` is the hook (it catches every way of finding
    out — a boot with the tunnel down, a failed launch, a stalled link), and
    `clearOffline()` takes the card away.
  The trap that forced the design: with the shell cached an offline page now
  **loads**, so `sessionReady`'s old unconditional auto-reload would fire again
  900ms later, forever. `offlineOrReload()` splits it on one request — if
  `/api/status` answers, the server is alive and the page or its link is what is
  broken (reload, but **once per tab**, flagged in `sessionStorage`, and the
  notice after that); if it answers nothing there is no server to reload *into*,
  so the panel with a **soft retry** appears (it refetches state and history and
  rebuilds a stale link; it never reloads the page, so the draft in the composer
  survives — the harness uses that draft as the proof that no reload happened).
  `node tools/uitest.mjs --scenario net` checks that the cache holds the six
  shell files and leaked nothing from `/api/` or the icons; that the panel
  appears in an empty chat with no reload loop; that the retry keeps the draft
  and clears the panel; and that a chat already on screen is kept and never
  covered. The end-to-end run (a sandbox server killed between two loads of one
  browser profile) is what found the hook: the panel must come from
  `setOffline()`, not only from a failed refetch.
- **Android freezes the backgrounded window, and only push gets through** —
  measured, because two rounds of «should I blame the OS?» were settled with the
  log: ~50s after you leave the PWA (screen ON, device active, another app in the
  foreground) its renderer is frozen; the page stops beating while the SSE socket
  stays open and the server's pings keep being drained for 14+ minutes (a frozen
  process group would stop draining, so this is Chrome freezing the *window*, not
  the OS freezing the app — no battery exemption, per-app «Sem restrições» or
  never-sleeping list changed anything; tested three times). `ding()`'s
  silent-oscillator trick does **not** keep the page out of that freezer (the beat
  gap grew to 200s with the bell on): keep it, but do not claim it saves anything.
- **Web push (`config.json` → `"push"`, default OFF in `config.example.json`)**
  is the only alert that reaches the phone in the state above, and the **only
  outbound network request in the whole app** — that is the one written exception
  to «100% offline», so nothing else may ever call out. Flow: pi settles →
  `PushHub.send_async` (a thread; never blocks or breaks the relay) → one POST per
  stored endpoint, VAPID-signed. Rules measured, not guessed: **`Urgency: high`**
  (with `normal` the push service defers into the Doze window, the TTL expires and
  the alert silently never arrives — same code, one round notified, the next
  nothing) and a generous **TTL** (default 300s). End to end proof: sent 20:48:11
  with the screen off and the page frozen ~130s, worker awake at 20:48:12 (the
  banner stamp and the server's `push ack` line agree to the second).
  * **Payload-less is a decision**: a body would need RFC 8291 (ECDH P-256 +
    HKDF + AES-128-GCM) and a crypto package. If a body is ever wanted, the import
    must be *probed* (`try: import … except ImportError`, one flag, one startup log
    line, one `/api/status` field) — never assumed, because the ambient interpreter
    may lack it.
  * **VAPID with stdlib + the openssl CLI**: an ES256 JWT whose `aud` is the
    endpoint's origin; `der_to_jose()` turns openssl's DER into JOSE raw `r‖s`
    (32+32 bytes, DER sign byte stripped). Keys: `tools/make_vapid.py` →
    `~/.config/webpi/vapid.pem` (0600, outside `static/`, which is the only served
    root). Replacing the key invalidates every subscription.
  * **The endpoint store is ours** (`push.json` next to the key), not pi's. Guards
    in `PushHub.add`: https only, and the host must be a name (no IP literal, no
    localhost/.local/.lan/.internal) — the page hands us a URL our server will
    later POST to, so a mistaken or rogue endpoint must not be a door into the LAN.
    A failed send **keeps** the endpoint (a power cut must not silently unsubscribe
    the phone); only 404/410 **prunes** it.
  * **The trigger is the live pi stream only** (`_read_stdout`), gated by
    `turn_open`, set by `agent_start` — never a ring replay, or a reconnect would
    announce a finish nobody asked for. `process_exit` with a turn open also
    announces: waiting for a reply pi will never write is the worst way to find out.
  * **The announcement is the END OF A TURN, not the end of a tool.** `agent_end`
    exists but is *not* final (pi may auto-retry, auto-compact or continue with
    queued messages — the pi docs say so); only `agent_settled` is. So a 5-minute
    bash inside a turn that then keeps working announces nothing at minute five,
    which is exactly how a field test read like a broken sender (the session file
    showed the turn continuing at 01:11:31, long after the sleep's toolResult).
    Test the long-turn case by making the turn END after the long tool. And a
    `server.py` restart that lands in the same second as a settle loses that push:
    the send is a daemon thread and dies with the process.
    An **aborted** turn announces nothing anywhere: `/api/command` raises
    `bridge.aborted_turn` before writing `abort`, and that turn's `agent_settled`
    then skips the push and stamps `webpiAborted:true` on the event, so every
    open window's local `ding()` stays quiet too; a `process_exit` landing in an
    aborted turn is quiet as well. Deliberate (2025-11-17): the push is per
    endpoint, not per window, so aborting on one device silences all of them —
    exactly what the user asked for («se o faço num dispositivo não preciso de
    ser notificado noutro»). A manual **Stop pi** likewise raises `user_stop`,
    which suppresses the `process_exit` announcement; both flags reset in
    `launch()`. Before 2025-11-17 the mid-turn death announcement was dead code:
    its gate compared `webpi/process_exit` inside the stdout-parsing loop, but
    that object is built after the loop — a field test noticed the bell was
    missing and the log confirmed it.
  * **`POST /api/push_ack`** is the arrival instrument (the worker's stamp on the
    server clock) and `pushsubscriptionchange` must show a banner: re-subscribing
    needs a user gesture, so the worker can only say so. **A service worker has
    NO localStorage** (measured on Android Chrome: `typeof localStorage ===
    'undefined'`), so the banner language comes back in the **push_ack reply** —
    the worker already sends that ack, so there is no extra request, and if the
    server is unreachable the banner falls back to English. This was a real bug:
    reading `localStorage` in the worker threw and took the whole `push` listener
    down with it — no banner, no ack, indistinguishable from «the push never
    arrived».
    **The ack has a blind spot exactly where it is needed most** (measured
    2025-11-21: a bell arrived on the phone, `push sent to fcm.googleapis.com
    (201)` was logged, and NOT one `push ack` followed): the ack is a `fetch` to
    our own server, and the case a push exists for is precisely the case where
    that link is down — so `rev=` cannot say which worker drew the banner that
    mattered. The page has the link, so the page asks: `reportWorkerRev()` posts
    `what-rev`, the worker answers `{webpiRev: {rev, shell, cached, total}}` (it
    counts its own cache against `CACHEABLE`, so it reports warmth, not just a
    name), and the page posts that to `/api/push_ack` — once per load and once per
    `controllerchange` (the swap itself is the interesting one). Read it with
    `grep 'asked by the page' webpi.log`; `--scenario net` asserts the whole round
    trip (`rev` == the file's `SW_REV`, the same cache name, `cached == total`) and
    was verified to bite: a typo'd message name prints `{}` and turns it red. It
    rides the existing ack route **on purpose** — no `server.py` change, so no
    restart, so the field test is not interrupted by the fix for it.
    **The language is per ENDPOINT, never the global «last window that beat»**
    (reported and fixed 2025-11-19: a Portuguese phone answered «pi has finished
    answering» every single time, while its own local banner was Portuguese).
    The reason is structural, not a typo: the banner is per device and the page
    that knows the language is exactly the page that is **frozen** — the only
    reason a push exists — so `LAST_LANG` is always somebody else's language. So:
    `/api/subscribe` carries `{endpoint, lang, c}` and `PushHub` keeps `lang` in
    `push.json` next to the endpoint (persisted, pruned with the address it
    belongs to — a language may not outlive its endpoint); the page re-posts it on
    every load (`pushAdopt` → `pushSync`) and on every language switch
    (`langSel.onchange` re-posts the subscription, a user gesture, the only door
    with the new language in hand); and the worker names its own subscription in
    the ack (`e`, from `pushManager.getSubscription()` — readable with no page
    alive). Only an unknown endpoint falls back to `LAST_LANG`, and the ack log
    line says which: `lang=pt via endpoint` / `via last-beat`. The worker also
    acks the text it actually drew (`banner shown lang=pt`), so «the banner is in
    the wrong language» is a log reading, not a guess. Never put the language in
    the push payload: a body needs RFC 8291 crypto (banned above) and the endpoint
    already identifies the device.
    **…and the pair has a copy INSIDE the worker, because the server may not be
    there to be asked** (measured on the phone 2025-11-21 from a screenshot: a
    Portuguese install answering «pi has finished answering» with the tunnel down
    — not the 2025-11-19 bug again, but the *fallback*, because the language rides
    the `push_ack` REPLY and that reply needs exactly the link a push exists to
    replace). So `pushPost` also tells the worker (`setLang` / `dropLang` messages,
    `tellWorkerLang`), and the worker keeps `{endpoint → lang}` in **IndexedDB**
    (a service worker has no `localStorage`, measured on Android, but it does have
    IndexedDB). Rules: one pair per device — writing a pair prunes every other key,
    because one device is one registration is one subscription and an old endpoint
    is a dead address; an unsubscribe drops it; the `push` listener asks the server
    first and only then reads its own copy, and says which it used
    (`banner shown lang=pt (local copy) (asked the server: yes|no)`) — which is the
    one case the log cannot show: no link, no ack line, and the banner is still in
    the right language (confirmed in the field the same day: a Portuguese phone with
    the tunnel down reading «O pi acabou de responder»). `pushsubscriptionchange` has the same fallback (the OLD
    endpoint is the only owner of a language there). `--scenario push` drives the
    whole store through the real worker: the page's pair lands, a new pair prunes
    the old one, an unsubscribe clears it (verified to bite: dropping
    `tellWorkerLang` prints `pela página: null` and turns the scenario red).
    **Harness lesson that cost a round**: a question sent with a transferred
    `MessageChannel` port must be answered **on that port** (`ev.ports[0]`) — a
    `ev.source.postMessage` reply lands in the page's own message listener and the
    asker waits out its timeout for nothing (`no reply`, which reads like a broken
    store, not a wrong door).
  * **The page cannot turn this on**: `#pushRow` exists only when `/api/status`
    says `push.state === 'on'` (see `pushAdopt`), and the public key comes from the
    same reply. But that reply is a request that can fail, so `pushAdopt` is called
    on **every** resync, not once at boot: with the offline shell an offline boot
    became reachable, and the one failed request used to hide the row for the rest
    of the visit — a missing checkbox read as a removed feature. `pushSync()` (which
    re-posts our subscription) runs only when the row has just appeared, so a status
    reply cannot spam the store. A browser with no push service never settles `subscribe()`
    (Chromium builds), so the call is wrapped in a 10s timeout: the checkbox must go
    back unticked *with a line saying why* — the checkbox is the truth of the
    subscription, not of the wish. Its three POSTs go through `apiPost()` (one
    helper beside `api()`) and `pushPost()` (the two subscription calls share it);
    do not re-inline the options object again.
    `tools/uitest.mjs --scenario push` drives both
    servers (default config → no row at all; enabled + `tools/pi_settle.py` → guard
    codes, keep-vs-prune, the ack route) and `python3 tools/pushcheck.py` verifies
    the signature with openssl the way a receiver would. Changing the push config
    needs a `server.py` restart — which kills this session. The send is **not**
    gated on `beatAge` on purpose: with several windows open, a live laptop would
    silence the frozen phone. Gate it per endpoint only when an endpoint is tied to
    a client id (`/api/subscribe` would have to carry it). `tools/push_probe.py`
    sends one push through the shipped sender (stand in front of the phone, no
    fake token, no /tmp scripts), `tools/make_vapid.py` creates the key.
  * **One alert per settle, per device; the push is the frozen-page backup.**
    Two channels ring for the same `agent_settled` — the page's own alert
    (`ding`: buzz when visible, `notifyNow` banner otherwise) and the worker's
    push banner — and with different tags Android stacked them (measured, from
    the user's screenshot: two rows in one second, «O pi acabou de responder» +
    «Resposta terminada»). Both now use the SAME notification tag
    (`webpi-answer`), so whoever lands second *replaces* instead of stacking —
    but BOTH channels **cancel-then-show**: a tag that is still in the shade
    makes the new post an in-place update, and Android never pops an update
    (measured: sound, icon and the refreshed row, no toast — the shared tag
    silently killed every heads-up after the first banner still sitting in the
    shade);
    and the page marks the worker with `local-alert` whenever **it alerted the
    device itself** — right before `notifyNow`, and on a visible page whose
    vibrate call succeeded — so a push arriving within 5s of that is acked but
    banner-less (`banner skipped: page bell rang Nms ago`). Only a frozen or
    discarded renderer fails to mark, and that is exactly the audience the push
    exists for. The landing order of the two channels is not guaranteed, hence
    both layers. The banner BODY is byte-identical across the two channels
    (app `notif_ready` ≡ worker `TXT.done`, kept in sync on purpose — the
    screenshot that started this had two wordings side by side). The residual
    hole is deliberate and small: vibration succeeded
    at OS level but went unfelt (system vibration off) *and* the WebAudio chime
    is blocked (no user interaction yet) — rare enough not to warrant a per-
    endpoint beat gate, which could silence a live window's device-wide push.
  * **`push ack` lines name the stage and the worker**: the worker's first act in
    a `push` is an ack (`push in rev=<SW_REV> @iso`), then `banner shown`,
    `banner skipped: page bell rang Nms ago` (the dedup above — a working dedup,
    not a lost push) or `banner FAILED: <reason>`. Those lines are the whole
    diagnosis of «sent but nothing appeared»: no ack at all = the worker never
    woke (an old worker is the first suspect, or delivery); `banner shown` with
    no banner in the shade = the OS's presentation policy, not our code. That replaced the throwaway probe page
    (`static/pushtest.html`, deleted once it had answered what it existed to
    answer: no localStorage in a worker, no push service in Chromium, and that the
    delivery path was fine all along). Bump `SW_REV` with any change to the push
    path; a new worker only activates once no old page holds it — close and reopen
    twice. A cancelled FCM token is not always a 410: one send pruned it silently,
    so check the store before blaming the phone. **Android heads-up (the pop-up
    toast) is pure OS policy** (measured to the end 2025-11-17): a channel in
    «Predefinida» gives sound + vibration + icon + the shade row and NO pop-up
    ever; only «Alertar» pops. The trap that cost a session: blocking/allowing
    the site in Chrome RE-CREATES the Android channel at Predefinida, so every
    visual check must be re-lit after re-granting permission — and heads-up
    never draws with the screen off (that needs the OS «wake screen for
    notifications» setting, which is what gives other apps their lock-screen
    pop).
- **Bubble bodies & the slide**: every collapsible bubble keeps everything but
  its summary in one `.dbody` wrapper, so a *human* toggle animates a single
  box (`slideBody` in app.js): unrolls downward on expand, rolls up on
  collapse, with the header's chrome (bubble `padding-bottom`, summary
  `padding-bottom`/release `margin-bottom`) and the wrapper's own `margin-top`
  riding along — those live as `--padb/--sumpb-open/--sumpb-shut/--dbmt` so CSS
  and JS cannot drift, and the last frame of a roll-up is byte-identical to the
  shut look (no snap). Programmatic `.open` changes (observer auto-close,
  `keepThinkOn`, `closeAllTools`) stay INSTANT: animating them fights the
  auto-scroll. The summary click is taken
  over by a capture listener on #chat (skips `.kebab/.kmenu`) which raises
  `det.__userIntent` for the tool-card state machine; the `sliding` set guards
  the scroll handler while a roll changes the height. Chromium keeps a closed
  details' children laid out (their rect is the natural height!), so the body
  rect is only trustworthy while one of our rolls is in flight.
- **The only destructive verb** is `POST /api/delete_session`: realpath both
  sides then `commonpath` — a `*.jsonl` inside `sessions_dir` and nothing else
  (this also refuses a symlink that resolves outside the root, and directories).
  Deleting the session the bridge is RUNNING requires `force: true`, and then
  the server stops pi first (unlinking under a live pi would leave it writing
  to an unlinked inode). Client side: `renderSessions()` draws from the
  `LAST_SESSIONS` cache (language switches redraw the 🗑 tooltips without a
  fetch), the confirm is IN PLACE on the row (no `confirm()`: it stalls the SSE
  feed on Android), and when the target is the active session the client sets
  `userStopped = true` and clears the saved session BEFORE the request, because
  `process_exit` can beat the fetch's Promise and auto-resume would otherwise
  resurrect a deleted file.
- **The desktop sidebar collapses; the phone keeps its drawer** (asked: «possibilidade
  de colapsar a sidebar em desktop. Por defeito fica expandida»). ONE control, two tiers,
  one meaning: `#menuBtn` is the sidebar's button everywhere — on a wide window it
  collapses the panel that is part of the page, on a phone it pushes the drawer whose
  other doors are the swipe, the ✕ and the scrim. Default is exactly what the app has
  always shown; the choice is remembered as `webpi:side` ('away'/'open') like every other
  option, and a stored «away» may never hide a phone's drawer.
  * **`applySide()` is the single painter** of the three facts the state touches — the
    `body.sideAway` class, `aria-expanded`, and the button's `title`/`aria-label` — and it
    runs at boot, on every toggle, on every language swap and on a tier crossing. The name
    is state-dependent («Esconder a barra lateral» vs «Mostrar a barra lateral» vs, on the
    drawer tier, «Abrir a barra lateral»), so `menuBtn` must NOT carry `data-i18n-tt`:
    `applyI18nStatic()` would paste one fixed verb into it and fight the state. The
    static `aria-label="Sidebar"` in `index.html` is only the fallback for the fraction of a
    second before the script runs. The open state also steps the button's own border one
    notch (`#menuBtn[aria-expanded="true"]`, the sidebar-checkbox rule: a control that does
    not show its state is a state you cannot see).
  * **Two doors keep the phone safe, and both are measured**: JS never sets the class
    unless the same `(min-width: 761px)` query matches, and the CSS rule is width-gated too.
    A `matchMedia(…).addEventListener('change')` re-runs `applySide()` when the window (or
    the orientation) crosses the tier — with it stubbed out the button says «Hide the
    sidebar» on a phone while the class rides along, and `--scenario side` prints exactly
    that and goes red (`awayNoHide`). The CSS door is asserted separately by **forcing**
    the class at 390px and requiring the drawer to stay visible (`cssDoor`; ungating the
    rule prints `sidebar none` and goes red).
  * **Collapsing changes the layout, and three things follow**: `sideToggle()` re-runs
    `autoGrow()` (the composer's line count is measured in LINES, and nothing else observes
    a width change that is not a window resize — without it the same draft keeps 153px for a
    field that got 320px wider, which is what `collapsed`/`growOk` read); `msgRO` re-syncs
    the sticky-plate extents (the scenario recomputes `--extL/--extR` from the live rects
    and requires them to match what is written — a stale extent leaks a foreign bubble into
    the gutter, the seam the eye catches); the chat's own ResizeObserver re-anchors the FABs.
    Harness fact: `clientLeft` belongs to the **element**, not to the rect — `rect.clientLeft`
    is undefined, the expression goes NaN, and CDP hands NaN back as `null`, which reads
    like a missing measurement instead of a broken one.
  * `--scenario side` drives the whole life: default expanded with nothing stored → real
    pointer press on the button (chat +320px, no horizontal scroll, name flips verb) →
    **reload** (still collapsed: the preference is the point) → language swap re-bakes the
    name in the new language with the same state → press again (the opposite verb, 'open'
    stored) → collapse then cross to 390px (drawer not hidden, `aria-expanded` gone — it
    belongs to a panel that is part of the page, not to a drawer that opens over it; a real
    tap opens the drawer and lights the scrim) → cross back to wide (the remembered choice
    is honoured with no re-tap).
- **The sidebar is TWO BIG GROUPS, and their header is the toggle** (asked 2025-11-25:
  «2 grandes grupos colapsáveis, abertos por defeito, setting em localStorage» — and the order
  inside Sessões: **Sessão ativa, Sessões neste diretório, Diretórios**; Opções keeps
  modelo/raciocínio/interface). `GROUPS` in app.js is the table of `[id, storageKey]`
  (`webpi:secSessions`, `webpi:secOptions`); open is the default (`groupOpen()` only reads a
  stored `'shut'`), and `applyGroups()` is the ONE painter.
  * **One source of truth: `aria-expanded`.** The chevron's orientation AND the hiding hang
    off it (`.ghead[aria-expanded="false"] + .gbody { display: none }`), so what you see and
    what an AT announces cannot drift apart — a second class to keep in sync is how that pair
    separates. The chevron is drawn from border-widths per orientation (open ▾ 8×7, shut ▸
    7×8 — the sizes of the bubble marker the app already draws), never `rotate()`, never an
    emoji, never an image; `groups` measures the four computed border-widths, and shipping the
    same mark in both states turns it red.
  * **The groups ROLL with the chat's own tempo.** Asked 2025-11-25 («fizeste sem animação de
    propósito, mas não dá para animar? fica tão 2010 sem animação») — and the hazard that made
    the first version instant is real but narrow: these bodies contain the sidebar's scrollers
    (`#dirList`/`#sessionList`). The answer is not «no animation», it is three rules, all
    measured by `--scenario groups`:
    * **`aria-expanded` still owns the state and flips at the START of either direction** (the
      chevron and the announcement move with the press, not when the roll ends). The transient
      `.rolling` class is what keeps a *closing* body displayed for the 200ms: the hiding rule is
      `.ghead[aria-expanded="false"] + .gbody:not(.rolling) { display: none }`.
    * **Armed BEFORE the flip, for a closing body** — this is the whole feature and its failure is
      silent: the flip is what applies `display: none`, so measuring the box after it reports 0,
      `rollGroup` decides there is nothing to roll, and every collapse quietly falls back to
      instant while every expand still animates (that is exactly what shipped for one round here,
      and only a frame-by-frame trace showed it: 459 → 0 with `rolling` never set, against 0 → 92
      → 187 → … → 459 in the other direction). One `add('rolling')` per direction, because the
      closing one needs the display and both need the clip: **an opening body is displayed by the
      flip but must still be CLIPPED**, or a box shorter than its content paints that content over
      whatever lives below the group.
    * **The height goes BACK TO CSS when the roll ends** (cancel the animation + drop the inline
      height, in the same task as the class, so no frame shows the measured pixel or the full
      height). A box pinned to a measured pixel stops growing with its content — and a sidebar
      group's content is live (sessions arrive). The scenario proves it by appending a 60px block
      to a settled-open group and requiring the box to grow by ≥ 60px.
    Only the BODY's height moves and it is clipped while it does, so a scroller inside keeps its
    own scrollTop (parked at 30px, 30px during the roll — the pad that makes the sandbox's short
    directory list scrollable is the probe's own, removed afterwards, because a scroller that
    cannot scroll proves nothing). Duration/easing are the chat's (`SLIDE_MS`/`SLIDE_EASE`): the
    app has two motions and they must not run at two speeds — **and the promise is a px/frame
    speed, never a fixed duration** (reported 2025-11-25, with the diagnosis already in the words:
    «ao abrir ocupa logo a janela toda e abranda já «fora de vista»; ao fechar não se nota porque
    se apanha já a fase final; o «Opções», mais pequeno, nunca deixa notar o desfasamento.
    Solução: em vez de duração fixa, uma variável — género 15px/frame máximo»). Both halves were
    then measured: `SLIDE_EASE` peaks at **2.50× its own average** (it hands over most of the
    distance in the first frames — exactly where the reader is), and one flat duration spends the
    same milliseconds on the part of the body that is under the sidebar's fold, where nobody can
    see it. So `rollGroup` builds the animation from **two segments with explicit frame budgets**:
    the slice of the path INSIDE the sidebar's window gets `GROUP_MAX_PX_PER_FRAME` (15 as
    proposed, **60 as shipped** — «está a dar, mas podes colocar 2× mais rápido» and then «vamos
    tentar 60, 30 ainda está bastante lento»; same mechanism, one token, and the guard reads the
    token out of `app.js` so the ceiling it tolerates moves with it — changing the number needs no
    test edit, but it DOES need a run, see the floor note below), the slice outside it gets `GROUP_TAIL_SPEEDUP`× that (3) — giving the invisible slice the same rate is
    precisely what hides the deceleration out of view. Which slice comes first is decided by
    **where the edge starts, not by the direction** (`visFirst = from <= win`): a body whose
    bottom is under the fold begins its closing travel in the invisible slice, and getting that
    backwards measured **238px/frame through the part the reader is watching** (a mutation of it
    now prints that number). At the first shipped cap (15) the clip inside the window went
    `0 15 30 45 60 75 …` — steady, in both directions and both tiers — while the part under the
    fold ran at 47; Sessions 667ms, Options 451ms, and the ceiling
    (`GROUP_ROLL_MAX_MS`, 1100) keeps a taller-than-the-screen group from crawling. At the shipped
    60: Sessions 150ms and Options 100ms, the clip inside the window going `0 60 120 180 240 …`
    (63px/frame measured against a declared 60 — rAF sampling), 83-134 under the fold.
    **And the floor is a token of its own (`GROUP_ROLL_MIN_MS`, 120), not the chat's `SLIDE_MS`**:
    doubling the cap made the borrowed 200ms floor the binding constraint for every body under
    ~600px of travel (Options: 426px wanted 118ms, got 200, so the measured rate was 38px/frame
    while the app *declared* 60) and it destroyed the promise that a taller body rolls longer
    (measured 167ms vs 166ms). Seven frames is still readable as movement, so the floor sits at
    120. The guard's duration-ratio check is RELATIVE for the same reason
    (`trA.dur >= trC.dur * 1.2 && >= +30ms`): at 60px/frame the whole distance difference between a
    703px and a 426px body is 3 frames, so an absolute 60ms margin was bigger than the effect it
    claims to guard. Mutation that proves the floor is guarded: raise it to 400ms, both rolls land
    on 400, ratio 1.0, red. A one-line
    earlier attempt (duration = visible distance × 0.7ms/px, one eased segment) is in the history
    and was NOT enough: it equalized the *average* while the curve still front-loaded the start.
    The guard measures all of this as a speedometer: peak px/frame **only over frames whose clip
    edge is inside the window** (≤ declared cap × 1.35, the tokens read out of `app.js` so the
    guard cannot invent a second number), plus the other half — when the body is taller than the
    window, the off-window peak must be strictly higher, ≥ 1.25× the on-window peak (`tailFast`;
    the floor is 1.25 and not 2 because a ~100px invisible slice is only a frame or two of travel
    and rAF samples inside it dilute the measured rate — 54 against a declared 90px/frame). Mutations that prove
    it: same rate everywhere (`tailFast` red, and the phone case would crawl), segments in the
    wrong order (peak 238 red), cap at 40px/frame (peak 42 red).
    With the OS asking for
    `prefers-reduced-motion: reduce` there is **no roll at all** — the same door the chat's toggle
    already had (that one can `return` and let the native `<details>` switch happen instantly;
    a group has no native toggle, so its gate lives in `applyGroups`). And neither a load nor a
    language swap ever animates (`applyGroups(animate)` takes the flag; `rollClean` counts any
    `.gbody` left with `.rolling` or an inline height).
    Header height remains ONE token (`--growh`: 40 base, 44 under `hover: none`, the navPop/bulkMenu
    rule), asserted statically because this harness reports `hover: none` in every configuration.
  * **A hidden body is not a dead one.** `renderSessions()` and friends keep painting into a
    collapsed group (the `groups` scenario seeds `LAST_SESSIONS`, calls the renderer while the
    group is shut and requires the row AND the `(#1)` count AND the list still in the DOM), so
    reopening gives back what changed while it was shut. The groups remember **separately**:
    one shared key for both is a mutation the scenario catches.
  * **The group names are chrome, and the tooltips are state-dependent chrome** —
    `grp_sessions`/`grp_options` (data-i18n on the inner `<span>`, never on the `<button>`,
    which would wipe the mark next to it) plus `grp_show_tt`/`grp_hide_tt` with `{what}`,
    re-baked by `applyGroups()` from the language-swap handler. The first version read the
    tooltip of a SHUT group as «Esconder Sessões»; the scenario prints both and the direction
    is now asserted.
  * The phone tier honours the stored state (a group the user collapsed stays collapsed in the
    drawer) and a tap on the header inside the drawer re-opens it; no horizontal overflow.
  * Two naming facts while we were there: the directory browser's caption is `dirs`
    (**«Diretórios»**, plural, AO90 like the «Diretório» already in the dictionaries — the
    app is consistent, so the plural follows the singular rather than mixing orthographies in
    one page), and `#pathInput` had **no accessible name at all** (the section caption names
    the group, not the box): it now carries `data-i18n-tt="path_hint"`, which sets title AND
    aria-label and follows a language swap. The old `dir` key is gone (only a scenario probe
    used it; the probe moved to `dirs`).
  * `node tools/uitest.mjs --scenario groups` guards all of it; fourteen mutations that each turn
    a flag red: the hiding not tied to the state (`collapsed`), the chevron identical in both
    states (`collapsed`), no `applyGroups()` at boot (`remembered`), one storage key for both
    groups (`indepOk`), **not arming the closing body before the flip** (`rollDown` — the mutation
    of the real ordering bug above), no clip on the opening roll (`rollUp`), the inline height left
    behind at the end (`pinOk`, and `rollEnds` too), the reduced-motion gate ignored (`rmOk`), and
    **a height-only roll with no shift** (`motionOk` — it prints `topo da 1a secao 97 97 97 …`,
    percorre 0px: the reported symptom, as a red flag). Not mutation-proven and kept anyway: the
    «no transform left behind» check — the animation has no `fill`, so forgetting `a.cancel()` pins
    nothing; it is an invariant, not a hazard. Five harness lessons from the roll acts:
    * **a green duration can coexist with a red speed.** Milliseconds are not the thing the eye
      compares; measure px/frame of the clip, and measure it where the reader is (frames whose
      edge is inside the window), because the app is allowed — now, on purpose — to be fast
      somewhere nobody can see.
    * **the delay of a mid-flight probe must live INSIDE the page**
      (`ev('new Promise(res => setTimeout(() => res(<probe>), 90))')`), not in the harness: the
      probe itself does layout reads plus a `renderSessions()`, so `sleep(90)` then probe
      measured a roll that had already finished and called a working collapse instant — a green
      flag invented out of harness latency. The frame-by-frame trace (a page-side rAF loop
      started before the press, resolving after 330ms) is what turned «it looks instant» into
      numbers, and it is the shape to reach for whenever a question is about *motion*: print the
      series, not one sample.
    * an act that toggles must **establish its own starting state** (`setGroupTo(id, want)`),
      or the first press opens and the print says «fechar a meio 0px (natural 0)» while the
      natural height was read from a shut body — the same family as «a scenario counts only what
      it caused», one level down: an act also *measures* what it assumes.
    * **a press must land on a visible control**: `getBoundingClientRect()` of a header scrolled
      below the sidebar's fold is a point over the chat, the press hits nothing, and the trace
      prints a constant height that reads like a broken roll — the act now does
      `scrollIntoView({ block: 'nearest' })` and requires an `inView` verdict first.
    * and the one that decided this round: **measure the edge the eye is at, not the box.** A full
      set of green box measurements coexisted with «não anima a abrir» until the frames of the
      first section's edge said what the user was looking at.
    * and its sibling: **a settle wait must outlast the thing being animated.** When the roll got
      longer than `SLIDE_MS`, the acts that waited 250ms measured a body still mid-roll and the
      scenario declared «the group never collapsed» (`collapsed=false`, `indepOk=false`) with the
      app behaving perfectly.
    * and the one from the scenario's first red run: a geometry helper must be handed the exact
      sub-object it reads (`disc.t/r/b/l`), not its parent — passing the header made the verdicts
      false while the app was right, and printing the raw `{t,r,b,l,w,h}` next to the verdict is
      what localized it in one look.
- **Sidebar anatomy**: `aside` is `overflow: hidden auto` — the four sections
  are regularly taller than the window, and a plain `hidden` clipped the
  Interface section (language/options picker) out of reach on short screens;
  the inner `#dirList`/`#sessionList` keep their own 26vh scroll on desktop
  and go unlimited in the mobile drawer. «➕ New session» belongs to the
  *Sessions* section (right above the list it refills), «📁＋ New folder»
  stays with the directory browser.
- **The Sessions section head counts its own rows**: `Sessões neste diretório (15)`
  (`#sessCount`, written by `renderSessions()` — the one producer of the rows — so a
  delete, a new session and a language swap all re-derive the same number, and
  `loadSessions` blanks it first because a count from the previous directory is a lie).
  Nothing is shown while the list is empty: the list itself says «no sessions».
  The words and the number are **separate nodes** (`<h2><span data-i18n>…</span><span
  id="sessCount"></span></h2>`): `data-i18n` writes `textContent`, so a count baked into
  the `h2` would be wiped by the next language swap — the same rule as the `#sendBtn` /
  `#navBtn` label spans. The `nav` scenario asserts the count, the node split and that a
  swap re-words the head while keeping the number (`headOk`, `headSwapOk`).
- **The active session is emphasised in the list, through a door of its own**:
  `markActiveSession()` toggles `.live` / `aria-current` / the tooltip on the rows,
  matching `el.dataset.path` against `activeSession`. It never re-renders the list
  (a redraw would drop an armed in-place delete confirm) and it is called from
  `updateStatus()` — the one place `activeSession` is written — and at the end of
  `renderSessions()`. The emphasis is an accent hairline (**inset box-shadow**,
  never a border-width, which would shift the label a pixel the moment a session
  became active) plus a soft accent wash, **declared before `.entry:hover`** so the
  later hover chip wins by source order (both are (0,2,0)), and `.entry.live:hover`
  then steps the wash *brighter*: measured brightness of the row band was 27 idle /
  37 hovered / 42 active / 51 active+hover — monotonic, so the pointer never darkens
  the one row the reader is about to click (the plain `--panel2` chip over the
  `.10` accent wash would have been a step DOWN, 42 → 37). **No text change** (no
  bold, no size): a row whose text width changes when it becomes active re-wraps
  names in a list the reader is scanning. And a hairline is not a name: the row also
  carries `aria-current="true"` and the already-translated `active_session` tooltip,
  baked at use time so a language swap re-words it. The `nav` scenario guards all of
  it — one lit row, the right one, others with no `aria-current`/title, the mark
  moving on a change of active session **without a redraw** (same nodes), nothing
  lit when nothing runs, the tooltip following the language, and the two computed
  paint values (inset hairline, `rgba(90, 162, 247, .1)`), so deleting either half
  in CSS turns the scenario red.
- **Icons**: the four masters in `static/` — `icon.svg` (display π, feeds the
  ≥96px rasters), `icon-compact.svg` (heavy variant drawn for 16-48px: it is
  what the tab `<link rel="icon">` points at and where the favicon PNGs come
  from), `icon-maskable.svg` (full-bleed plate, glyph scaled to 0.86 to stay
  inside the maskable 66% safe zone) and `icon-badge.svg` (flat white
  silhouette for Android's status bar; `showNotification` points `icon:` at
  `icon-192.png` and `badge:` at `badge-96.png` — SVG notification icons are
  unreliable there, and those two PNGs are in the worker's offline cache
  (`NOTE_ICONS`) so the banner keeps pi's face with the tunnel down) — are
  **generated artifacts**: run
  `python3 tools/make_icon_paths.py` after changing the design, then
  `python3 tools/make_icons.py` for the rasters. The π is calligraphic
  geometry — a centerline plus a width profile, offset along the normal, so it
  gets real thick/thin contrast, a −9° italic slant and a crossbar that is one
  single stroke with the right stem — never `<text>`: the app is offline so it
  cannot assume a font, and a synthetic-bold italic serif rasterizes into an
  unreadable «ππ» at 24px. Two tiers exist because one design cannot do both
  jobs (hairlines vanish under ~64px). Tweak the numbers in that script (slant,
  widths, control points); do not hand-edit the path data in the masters.
  The manifest lists PNG sizes **only** — never an `sizes:"any"` SVG: Windows
  rasterizes a vector once, at install time, and scales it badly, which is how
  the taskbar icon came out tiny and blurry. Chromium cannot be trusted to
  raster an SVG `<img>` below ~128
  px — it silently drops the artwork — hence the 512-then-LANCZOS route, and
  the script aborts if a size comes out without accent-blue pixels.
  The master is painted into a window 384px **bigger** than the artwork and
  then cropped: headless `--window-size` counts the (invisible) window frame,
  so `--window-size=512,512` gives a viewport ~87px shorter and the bottom of
  the plate is never painted at all — the PNG is still 512 tall and the ink
  count still passes, which is how every icon here shipped with its feet cut
  off. `raster()` therefore asserts all four canvas edges are painted, and
  `check_bbox()` compares each output's alpha bbox (size *and* centring) with
  the master's scaled one; LANCZOS halos are tolerated, shrink and shift are
  not. When eyeballing a rebuild, use `--sheet`: it composites every raster on
  magenta inside a yellow canvas frame, so a missing strip cannot hide against
  the plate colour.
  `_static()` falls back to `mimetypes.guess_type`: an extension neither list
  knows would ship as `application/octet-stream`, and with `nosniff` the
  browser refuses the file — when adding a new asset type, verify the served
  `Content-Type` matches what `manifest.webmanifest` declares for it.
  **Inside buttons the same geometry rules apply as for the masters**: UI
  glyphs (#attachBtn's clip, #lbDel's trash) are inline SVG with
  `stroke="currentColor"` — never emoji, whose glyph box carries its own
  side-bearings/baseline and can NEVER be centered in the button (flex + the
  SVG's own box can), and whose color ignores the theme. The `viewBox` must
  cover, on BOTH axes, `arc center ± (radius + half-stroke)` plus the
  semicircular round caps of free ends — a box drawn only around the path's
  points cuts one or two px off the tips (it took three tries to stop this).
  Verify icon changes with a zoomed screenshot plus the pixel run test (short
  growing runs at the extreme column/row = rounded; a constant long run = a
  straight cut) — `node --check` and the eye both miss a 1px clip.
- **A glyph in a circle is centred by its INK, not by its path box**: a diagonal
  glyph (the send plane, the redirect elbow) has its bbox centred while its
  stroke mass sits elsewhere — the bbox-centred plane measured 5px high-right of
  the circle and the user read it as «desalinhado». Each glyph's viewBox centre is
  therefore the ink's **optical centre** (a length-weighted centroid of the
  strokes), not the mean of the path bbox: `ic-send` is `viewBox="0.6 -1.8 25 25"`
  and `ic-steer` `viewBox="0.2 -0.6 23 23"` — asymmetric margins are the point
  (0.5 left / 2.7 right for the plane). Re-centring by eye is how this regressed;
  `--scenario composer` samples every path with `getPointAtLength` (a
  length-weighted sample IS the ink centroid), maps it through `getScreenCTM()` and
  fails past 1.2px, and also fails if the ink comes within 0.8px of the svg box
  (that is the clip test in page units, no screenshot needed). The loop covers
  every glyph button now — the three send states AND `#navFab`'s speech bubble
  (that artwork's ink centroid sits ~1px ABOVE its path bbox centre, because the long
  top edge carries most of the stroke: a box-fitted viewBox sat 0.8px low in the
  circle).
  * **A letter inside a bubble is its own geometry problem** (the FAB's inside is now
    «u –», the user's own turn and a line of it, asked 2025-11-21): the mark's stroke must
    be **1.5, not the bubble's 1.8** — at 1.8 the counter of a 4u-wide letter is 2.2u and
    the mark reads as one blob at 20px (the first draft, 1.8u stems 3u apart, left an ink
    gap of 0.2u ≈ 0.19px between the U's stem and the dash: two strokes touching, not a
    letter and a dash). The letter is **rectilinear** (`|_|`, stems at x 7.5 and 11, flat
    base at y 12, top at y 8, **3.5u wide over 4u tall**): the bubble is a rectangle
    with a pointed tail, so a curved U was the only curve in the glyph, and a curve needs
    more pixels than a straight stem to read at 20px — the user asked for exactly this and
    it measured neutral on centring (ink off went (−0.18,−0.05) → (−0.16,+0.01)). The joins
    stay **round** (a miter corner on a 1.5 stroke pokes 0.75u out of the box and reads as
    a burr). The mark is centred on the **bubble's body** (interior x 4.9..19.1,
    y 5.9..14.1): 1.85u of daylight on each side, 1.35u above and below, and exactly 1.0u
    between the letter's stem ink and the dash's round cap. The three placements are ONE
    equation (letter at `a` with width `w`, dash path `p..p+L`): symmetry about the body
    centre is **2a + w + L = 21.5**, the 1.0u gap is **p = a + w + 2.5**, and the side
    daylight is **a − 5.65**. Writing that down is what caught a shipped comment that
    promised 1.85u on both sides while the wide letter's ink ran to x 17.75 (1.85 left /
    1.35 right, ink centre 12.25, not 12). The letter's width has a floor and its height a
    ceiling: the clear space inside the letter is width − stroke, so 3.5u buys 2.0u and 3u
    would buy 1.5u ≈ 1.4px, which collapses; a 4.5u-tall letter brings the ink within
    0.85u of the bubble's top border, under the 1u daylight floor. Ratio **3.5/4 = 0.88**
    reads as a letter; 4.5/4 = 1.12 read as «muito larga para a altura» and was replaced
    the same day. Its own ink centroid sits at (11.2, 10.5) in glyph units — measured after
    the change: ink off (−0.27, −0.01)px, margin 2.38 (the wide letter measured
    (−0.16, +0.01), the curved one (−0.18, −0.05): re-proportioning moves the centring by
    tenths of a pixel).
  * **ONE drawing serves both tiers** (asked 2025-11-21: the same bubble+«u –» artwork, to
    the left of the chip's words, so the header and the rail say the same thing). It is NOT
    a scaled-down copy and must never become one: the artwork is 21 CSS px with
    `viewBox="1.5 1 21 21"` — **scale exactly 1** — because the letter's clear space is 1.8
    glyph units, which is only 1.8 CSS px at scale 1 (16px would make it 1.4px, under the
    floor, and would put every stroke on a fractional pixel phase: the seam again). The chip
    centres the artwork on its **ink box** (`1.5 1 …` → 1.6px of margin left/right, 3.1px
    top/bottom) while the FAB centres it on the ink **CENTROID** (`1.5 -0.05 …`), because a
    circle and a text line want different targets. `nav` asserts the two sets of `d`
    attributes are byte-identical (`sameGlyph`) and that the chip's svg is at scale 1,
    vertically centred in the pill, with ≥8px of pill above and below it and ≥21px wide
    (`glyphOk`). Two traps this carries: the words moved into a **`<span data-i18n>`** —
    `data-i18n` on the button writes `textContent` and would delete the `<svg>` on the next
    language swap (the `#sendBtn` rule, now with a second victim: the swap step asserts the
    svg is still a child AND that the label changed language); and the chip's box is
    **stretched by the header's padding box** (39px of the 40px band, `top:0;bottom:0;
    height:auto`), which is why adding the glyph changed no height at all — the pill was
    never content-sized, so the artwork is the only thing that can crowd it.
  * **A glyph change is revertible by artifact, not by memory**: while a glyph is under
    trial, the artwork a change replaced goes to `tools/glyph_backups/<what>-<date>-<why>.svg`
    (its comment holds the EXACT markup that shipped, so reverting is a copy-paste) next to a
    compare PNG of before/after at the real size AND at a faithful zoom (the zoom circle keeps
    the artwork/circle ratio — 81 in 170 for a 20-in-42 FAB). Asked for on 2025-11-21; make
    them for glyph experiments without being asked twice, and **discard them when the user
    settles the design** (that's what happened to the #navFab chain on the same day — the
    folder is empty by design, and the shipped markup is the record). When rendering such a
    sheet yourself with headless chromium, the window-size frame rule below applies to the
    *sheet* too: a 170px circle in a 210px window came out with its bottom cut, and a sheet
    row wider than the window cuts the last variant off.
  **The manifest must declare every image the page AND the banner use, and it
  needs a `"purpose": "monochrome"` tier.** `badge-96.png`/`badge-128.png` were
  built by `make_icons.py` and listed in no manifest: an icon that nothing but a
  notification ever asks for is a file Chrome never holds for the *app*, so the
  status-bar slot — the one that shows the OS bell when it has nothing of ours —
  had nothing to draw. That is also the shape of the original 2025-11 memory («no
  início aparecia sempre o sino; passou quando fizemos os ícones»): what fixed it
  then was a format change (SVG → PNG rasters), and what may fix the offline bell
  now is a *declaration*. The `net` scenario parses the manifest and fails if a
  declared file is missing, if no entry is `monochrome`, or if a banner image is
  not declared (verified to bite: dropping the two badge entries prints `tem
  monochrome false … declaradas false` and goes red). Adding a badge size means
  `make_icons.py` PLAN + the manifest together, never one without the other.
  Two traps in: the manifest is strict JSON (no comments), and it is deliberately
  *not* in the worker's cache — an offline navigation does not need it, and an
  icon Chrome did not already hold stays a miss on purpose.
  Two traps found while measuring: showing all three glyphs at once to measure them puts them
  **side by side in the flex button** (measure one at a time, hide the siblings),
  and the headless `--window-size` frame-eats-87px rule (see the icon note) also
  corrupts centroid measurements — a second row of samples was silently cut off,
  which invented a 12px error that never existed.
- **A resumed session legitimately starts mid-way**: pi's live conversation
  (`get_messages`) begins at the last compaction, so the chat looks cut. Do not
  «fix» it by faking the missing turns — the real ones are session entries and
  `get_entries` returns the whole append-only tree (it also returns abandoned
  branches, so walk `leafId` → `parentId` and use only that branch; each
  `compaction` entry carries `firstKeptEntryId`, the exact first entry kept).
  `setupFrontier()` puts a marker as the **first element of #chat in every
  session**: a button while older turns are hidden («⬆ carregar as 606 mensagens
  anteriores» — the count is what makes repeated clicks read as progress, not as
  a hang), and once nothing is hidden it becomes the static «início da
  conversa» label. It never moves away and never disappears. A click scrolls the
  chat to its very top (`toTop`, which also drops the bottom pin) so the marker
  keeps its 12px top margin visible above it, and the chunk is inserted **right
  below it**: the marker stays the first element and the reading order stays
  oldest → newest. A whole compaction segment is 400+ entries; rendering one in
  a single pass blocked the page for 5.3s / 8.9s (measured on a 902-entry
  session), so `loadOlder` takes `PAGE_MAX` entries per click and `insertOlder`
  paints `BATCH` per frame. Per-frame content must NOT be re-pended at
  `FRONTIER.nextSibling` either — each new batch would land above the previous
  one and invert the chunk at batch granularity (that bug made «início da
  conversa» a lie). The chunk's place is kept by a **tracked tail**
  (each fresh element is inserted after the last one this chunk placed), NOT
  against a captured landmark: `renderMessage` may itself REMOVE a chat child
  mid-chunk (the merge dedup deletes an orphan result card when its call is
  paged in) and that victim can be exactly `FRONTIER.nextSibling` — a live-window
  toolResult whose call lives deeper. `insertBefore(<detached>)` then throws
  inside the frame loop, `done()` never runs and the marker freezes on
  «a carregar…», while the un-moved rest of the batch stays at the END of the
  chat, after the newest bubble (one cause, both reported symptoms). Same trap
  one level down: the moved elements are found by **identity** (a Set snapshot
  of `chat.children`), never by a `childElementCount` window — removals shift
  the window onto the wrong elements. Do not re-simplify either back to an
  anchor or a count. `--scenario compact` drives the fixture where the orphan
  IS the landmark and its call lands in the first frame of a 25-entry chunk:
  with an anchor-based pager it prints «loading…» frozen through six clicks. A compaction is visible from **two sides** and both
  must render: a `compaction` *entry* in the tree (paged in by the pager) and a
  `compactionSummary` *message* at the head of the live window (from
  `get_messages`) — the newest compaction is never paged to, because it sits
  after `firstKeptEntryId`; dropping that role made the newest of two
  compactions invisible, which is what the user noticed. Both render as a
  `.compactCard` divider — deliberately **not** a `.msg`, because bubbles own
  the sticky header plate (a page-coloured band across the whole list) and a
  one-line note wearing it reads as a broken half-drawn bubble. A compaction
  that happens **during** the session must mark itself at once (`compaction_end`
  carries `summary`/`tokensBefore`/`firstKeptEntryId`): the divider is appended
  at the cut and, if the chat had no top marker yet, `setupFrontier(false)`
  creates it — otherwise the boundary only appears after a reload. The frontier
  button is left alone there: the turns above the cut are already on screen, so
  paging them back would duplicate them.
- **Jump between my messages (two triggers, one modal)**: one list, two triggers
  (a header chip on a wide window, a rail FAB on a phone) and one MODAL. `node
  tools/uitest.mjs --scenario nav` is the guard; every fact below is what it
  defends, and the whole feature is navigation only (see the last sub-bullet).

  * **The gate is about what the list could offer, not how much of it is
    visible**: the trigger is away only when there is nothing jumpable AND nothing
    to page in (`myMsgs().length >= 2 || navHidden() != 0`). A compaction
    legitimately cuts the live window mid-conversation, so counting only the
    loaded bubbles makes the button come and go with where the cut landed —
    measured live on the real session (1 of my messages on screen, 106 hidden
    behind the pager, chip and FAB away) it read as «o botão desapareceu» three
    refreshes in a row, with nothing actually broken. The scenario therefore gates
    on the CLASS, not on `display` (each trigger is displayed only by its own
    tier, so a display-based gate test passes for the wrong reason) and drives the
    four states: 0 loaded + no pager → away; 1 + pager → there (pager + that
    message); 1 + nothing hidden → away; 0 + pager → there (the pager row alone,
    the only way in from the rail).
  * **Placement (desktop): the chip is CENTERED on the window** (asked 2025-11-21,
    SUPERSEDING the «chip · ícone · status» right-hand group and the older left group).
    It leaves the flex row: `position:absolute; top/bottom/left/right:0;
    width:max-content; margin:auto` inside the sticky header — centered by LAYOUT, never
    by `left:50%` + `translateX(-50%)`, a composited offset that lands the pill's 1px
    border on a fraction of a device pixel (the navPop hairline lesson, one complaint
    later). Measured at 1200px: chip centre 600 == the window centre, chip 551..649, icon
    1090..1122, status 1130..1188, and the header's height is byte-identical to the
    no-chip baseline (40px) in BOTH chip states — out of the row the chip can no longer
    grow the bar (it used to be its tallest thing, ~25.6px over the h1's 23.2px line box).
    Since it is not a flex item, the right-hand group carries the row's ONE auto margin
    unconditionally on desktop (`header #bulkWrap { margin-left:auto }`, `.status {
    margin-left:0}`); the `:has(#navBtn.on)` negotiation of the old design is gone. The
    collision that used to be the argument AGAINST centering (a long model name) is
    answered by a cap, not by moving the chip: `header .status { max-width: calc(50vw -
    var(--navchip)/2 - 60px) }`, the ellipsis living on `#statusText` (which needs
    `.status { display:flex }` plus `min-width:0`) and the whole line staying in its
    `title`, written by `updateStatus`. `--navchip` is the chip's own width measured
    through the real producer, and it GROWS when the chip does: 148px label-only, then
    176px (pt) / 126px (en) once the artwork joined the words, so the token is 180px —
    declared on the header, because a custom property does not inherit upward. A realistic
    status is nowhere near the cap (the ícone sits 427px from the chip at 1200px; even an
    absurd 292-char model id, the only thing that ever cuts, leaves **35px**, and at the
    761px desktop floor **10px** with the widest pt label). The phone tier is untouched:
    no chip there, the icon stays on the title's side. The chip's label is the WORDS — «As
    minhas mensagens» / «My messages», no ↑ arrow, capitalized like every other control
    here. `nav` asserts the centring (|centre − vw/2| ≤ 1), the daylight to **the ícone**
    (≥4px — the first version of that guard compared the chip with the *status*, which is
    40px further right, so it stayed green while the artwork was about to overlap the
    glyph button), the cap biting ONLY for the absurd name (cut, title kept, still clear),
    the pt label staying wider AND still centred with its daylight, the **761px floor** in
    both languages (centred, no horizontal scroll, status cut, group clear), and the
    unchanged header height. **The pill is content-sized, not band-sized**: an abs-pos box
    with `top:0;bottom:0` and `height:auto` is STRETCHED to the containing block, so the chip
    used to be a 39px slab inside a 40px band with the words floating in it (measured, after
    I had asserted the opposite in a guard and had it go red for the wrong reason). With
    `height:max-content` the box hugs its content (21 of artwork + 4+4 padding + 2 border =
    31px) and the auto margins do the centring — still layout offsets, never a translate.
    The header's height is 40px either way, because the chip is out of the flex row. `#navFab` is a rail FAB on ≤760px, between `#fabTop` at 12px
    and `#fabBottom` at `bottom:100%` of #composer (the three anchors cannot share
    a row; with the drawer open the scrim z35 already covers the rail z15, so no
    gating code), and it is centred on the **chat**, not on the window:
    `--nav-top` is the chat's centre measured inside `main` (the CSS default `50%`
    lives on `main`, `syncFabAnchor()` writes the measured px from a
    ResizeObserver on the chat and the composer). A 50% of `main` is half a
    composer too low, which is exactly what the user saw and asked to fix.
  * **The modal**: `#navBack` (`position:fixed; inset:0; z-index:50`, dim
    `rgba(0,0,0,.62)` — a gentler version of the image stage's .94, because a jump
    list still wants the page readable enough to know where you are) dims the page
    and centres `#navPop` **with flex** (`align-items:center;
    justify-content:center; padding:12px` — the 12px is the popup's edge gutter on
    the phone and the cap that keeps a long list off the composer). **Never by
    `translate(-50%,-50%)`**: a composited transform lands on a FRACTION of a
    device pixel whenever the box has an odd height, and the head's 1px hairline
    is then antialiased across two rows while the fade (starting at that same
    fractional edge) covers one of them — «one pixel where the fade disappears»
    (the top of a «T»), reported from a real screenshot. Layout offsets are snapped
    to whole device pixels, transform offsets are not. Geometry assertions cannot
    see this at all: the scenario decodes the PIXELS of the boundary strip and
    fails unless exactly one row is hairline-bright (≥30) with the popup's own
    colour (≤26) on both sides — verified to bite by re-adding a
    `translateY(.5px)` and watching the strip go `23 23 42 23` → `23 32 32 23`.
  * **Fades run at `.18s` opacity** for the backdrop, the popup and the trigger —
    the SAME tempo as `#lightbox` (the app has two overlays; two speeds would read
    as two different apps). The backdrop also carries `visibility 0s linear .18s`
    so it stops eating taps only after the fade-out, and **at rest it is invisible
    AND inert** (`pointer-events:none` + `visibility:hidden`) — a fixed overlay
    that still swallows taps while hidden is how a quiet feature grows an
    invisible bug. **Only the phone trigger fades out while its own list is open** (asked
    2025-11-21, SUPERSEDING «the trigger fades out»): `@media (max-width:760px){
    body:has(#navBack.show) #navFab { opacity:0 } }` — the id is load-bearing (`.fab` sets
    `opacity:.72`) and the media query is what keeps the desktop chip out of it. The chip
    must NOT fade: it has no second copy elsewhere (the FAB's fade is survivable because the
    feature is one gesture away in the rail), so the fade deleted the only on-screen trace of
    the feature while its list was open. It stays at opacity 1 under the dimmer, like the rest
    of the header — which means the dimmer is still what eats the click: `nav` clicks the
    visible chip and requires the list to CLOSE (`chipDoorOk`: shown=false, chip still 1), then
    requires the same button to open it again (`reopenOk`). A visible control that re-opened
    what the same click was meant to close would be a fourth door. The
    scenario samples the fades **mid-flight** (70ms in): a transition read after
    the click's own settle is indistinguishable from an instant one, which is how
    «it fades in» can be a lie.
  * **Closing has three doors, no more**: choosing a row, a click on the backdrop
    (the backdrop IS the outside — there is no document-level watcher), Esc. The
    open state lives on `#navBack.show`, never on the popup.
  * **Anatomy of the box**: `#navPop` is a flex column (`max-height:
    min(70vh,560px)` and `overflow:hidden` — with the scrolling delegated, that is
    what keeps the rows inside the rounded corners) of head + `.navscroll`
    (`position:relative`, itself a flex column) holding `.navlist` — **the only
    scroller** (`flex:1 1 auto; min-height:0; overflow-y:auto`; `min-height:0` is
    what lets it shrink inside a capped flex column instead of pushing the popup
    past its `max-height`) — plus the two cues as its SIBLINGS. The head is a
    **FIXTURE, not the first row**: as a sibling of the scroller it simply cannot
    scroll away, no `z-index` and no opaque patch over the rows are needed, and its
    hairline is the seam between the two boxes; a sticky head (the first attempt)
    kept the scrollbar climbing the whole box beside the caption, which is what the
    user objected to («o scrollbar ocupa o header»). Trap that cost a debugging
    round: `.navscroll` must be a flex column **too**, because `height:100%` on
    `.navlist` resolves against an indefinite height — the list grew to its full
    content height, the wrapper merely CLIPPED it, so nothing scrolled and both
    cues sat at zero forever. The scenario scrolls the list with a real wheel (51
    rows, 2244px of content in a 438px box) and fails if the caption moved, if the
    rows did not, if **the popup itself** scrolled (`popScroll.st` must stay 0), or
    if the scroller's box does not start at the head's bottom and end at the
    popup's.
  * **The cut-off cues are the same machinery as the tool boxes** — two
    `<i class="tfade">` overlays (the second `.up`) driven by `markMore()`, the one
    place every scroller in this app passes through, whose wrapper lookup accepts
    `.tbox, .navscroll` (so a change to the ramp moves the boxes and the list
    together). The colour is the popup's own `--panel` and the opacity is the
    `--fadeb`/`--fadet` ramp, read from the overlay's own computed height, so the
    cue lives there **always** and is simply invisible at either end of the scroll
    — and half-dissolved half a fade-height before it (`nav` checks 0.519 at 14px
    from the bottom, which is what stops the cue snapping off as the last line
    slides in). The cue is inset by the rows' own horizontal padding — **one token,
    `--padx`**, shared by the head, the rows and the cue, so it can never drift from
    where the text starts — but **only on the bottom cue**. The top one spans the
    whole box (`left:0; right:0`): at that edge there are no rounded corners to
    protect, and an inset top cue bites into any full-width hairline that lives
    among the rows — the pager row's separator came out as two short stubs with a
    washed-out middle, which is the shot the user reported (and the cost of the
    inset there). The scenario asserts both halves (top cue's box == the list's,
    bottom cue inset) and it was verified to bite: putting `--padx` back on the top
    cue turns `spanOk` false.
  * **One height token for head and rows, THREE tiers, decided by source order**
    (`#navPop { --rowh: 40px }`, `44px` under `hover: none`, `68px` under
    `min-width: 761px`, head = `calc(var(--rowh) + 6px)`): a caption strip of 25px
    over 44px rows read as a label that had lost its box, and one token is what
    keeps the media query from making the head shorter than the row under it again.
    * **The two tiers lay the row out DIFFERENTLY, and `fitOf(…, wide)` knows both.** The
      phone tier (what the reader says they like, untouched on purpose): `align-items:
      center`, the SAME `line-height` on the excerpt and the time, so the 12.5px/11.5px pair
      shares a baseline (measured off-centre 0.5px) and EACH of them sits in the middle of
      the row. The wide window — asked again on 2025-11-26, from a screenshot at 2560×1440:
      «pode ficar ainda mais comprido e um pouco mais alto também. Sugiro colocares a
      data/hora do lado direito, numa linha à parte» — lays the row as a COLUMN
      (`flex-direction: column; align-items: stretch; justify-content: center`): the words
      own the whole width and the date/time sits UNDER them, hard right (`text-align:
      right`). So what must be centred there is the CONTENT BLOCK (words + time), not each
      item, and the guard checks per row: block centred ≤ 1.5px, `.nt`'s top below `.nx`'s
      bottom, `.nt`'s right edge on the row's own padding edge ±1.5px, the words reaching
      that same edge (the full width is exactly what the time leaving the line bought), and
      the words' box being exactly TWO line boxes.
    * **The wide tier is gated on WIDTH, not on the pointer, and it is written AFTER the
       `hover: none` rule.** Asked 2025-11-25 («gosto do navegador de mensagens do user em
       mobile mas não em desktop. Pode ficar mais comprido e com mais espaço vertical por
       cada mensagem»), then pushed further on 2025-11-26 — so the phone keeps exactly what
       the reader likes (420px box, 70vh/560px cap, 44px rows) and the wide window gets
       `width: min(580px, 100vw − 64)`, `max-height: min(90vh, 1080px)` and 68px rows with
       the head at +6px (measured at 1200×900: box 580 wide, 810 tall — 90vh binding — rows
       68, head 74; at 2560×1440 the 1080 cap binds and that is ≈14 rows of 68 instead of
       13 rows of 52). A pointer-gated rule could not be measured at all here — this harness
       reports `(hover: none)` in every configuration — and a measured claim beats an
       assumed one; a wide touch device gets the roomy list too, because it has the screen
       for it. Both are plain media blocks of the same weight, so **the wide one must come
       last**, and `nav` reads the file and fails if the order is reversed (`tokTiers`),
       plus the live `getComputedStyle(#navPop)['--rowh']` per tier (44px on the phone,
       68px at 1200px).
    * **The room is a REQUIREMENT, not only a token.** The guard parses `--rowh`, the
      `max-height`, the popup width and `EXCERPT_NARROW`/`EXCERPT_WIDE` out of the shipped
      files — so retuning the popup is a CSS edit and not a test edit, and a deleted token
      turns the flags red instead of making them vacuous — and checks the live boxes against
      them. But a token read back only proves the layout obeys CSS, so the room itself gets
      a FLOOR (`roomOk`: width ≥ 520, row ≥ 60px, cap ≥ 900px and ≥ 88vh, wide excerpt ≥ 180
      chars and ≥ 1.5× the narrow one). Verified to bite: width back to 460 → red; row back
      to 52 → red.
    * **More vertical room is only honest if the row shows more of the message**: the wide
      tier wraps the excerpt to two lines and `navExcerpt` slices its characters by **the
      same media query** (`EXCERPT_WIDE = 200`, `EXCERPT_NARROW = 90` — a 12.5px line of a
      580px popup holds ~87 characters, measured). Two gates, one fact: text sliced for one
      line and then wrapped to two can never reach the second line, and a slice wider than
      what fits is text that is thrown away. What is load-bearing was measured, and one
      claim that used to live here was wrong: the `display: -webkit-box` + `line-clamp` trio
      holds the excerpt's box at TWO line boxes (without it the same fixture measured 51px =
      three lines and the ROW grew to 84px, because a row's height token is a MIN height and
      not a cap), but the clamp's NUMBER does not move that box (set to 1 it still measured
      35px and still drew two lines), and `white-space: normal` alone changes nothing in this
      tier (the trio wraps anyway). So what ships is the number the design wants (2) and what
      the guard asserts is the measured box: exactly two line boxes. Mutations that each turn
      it red: trio removed (`nx h 51`, row 84), excerpt cap left at 90 (`89 chars em TWO
      lines`). The note here used to claim clamp 1 printed `nx h 17` — it never did.
    * **Crossing the tier with the list open must re-slice**, so a `matchMedia(…)
       .addEventListener('change')` re-runs `updateNav()` while the popup is open. That
       listener is guarded by the same step: with it stubbed out, the wide list keeps the
       phone's 89-character slice and `wideOk` goes false. (A language swap already
       reaches the list through `applyI18nStatic` → `updateNav`, which is what re-words an
       image-only row.)
  * **It is rebuilt, never cached**: the chat MutationObserver and
    `applyI18nStatic` call `updateNav()` next to `updateGalleryBtn()` (and
    `updateNav()` only rebuilds while the list is open — a closed list costs
    nothing per chat mutation). Rows are the loaded `.msg.user` bubbles in DOM
    order (a steered turn is mine too), excerpt + `fmtTs` time.
  * **The date rule — the year only earns its place when the date is not this
    year** (today → a time alone, this year → `dd/mm` + time, another year → the date
    WITH that year, `18/11/2026, 22:42`): «18/11/2026 22:42» ate the excerpt on a 390px
    phone, and a row from another year that does not say which year is the opposite error.
    A year on its own is not a date — and a report of exactly that (2025-11-22) could
    not be reproduced; see the bullet after the next one. **`fmtTs` is
    the app's only date formatter** — a nav row, a sidebar session row, the ⋯
    menu's time and the lightbox strip all call it, because two formatters in one
    page is how «18/11 22:42» in a list ends up beside «18/11/2026, 22:42:00» in
    the sidebar (that was the state of things until 2025-11-19). The locale orders
    day/month — never hand-build the string. The scenario seeds one message per
    case and drives the rule through **three real producers** (the list,
    `renderSessions` from a seeded `LAST_SESSIONS`, and the lightbox strip from an
    image attached to a real message), then compares the strings against each
    other: it fails if a same-year row carries a four-digit year, if an older-year
    row hides it, or if any door disagrees. The excerpt is a human's words and is
    never re-translated, while the img-only placeholder (`nav_img_only`) is chrome
    we draw and DOES follow the language — the scenario asserts both halves.
  * **Not done / not reproduced (2025-11-22): the «diz apenas o ano» report.** **SUPERSEDED
    2026-11-23 — see «Decisions» at the end of this file**: what was eventually shipped for
    that report (a desktop-only whole-date variant, `withYear`) was then REMOVED, and the
    rule that ships is one rule for every tier. This entry stays as the record of what was
    measured that day, not as the current rule. The user reported from a 2560x1440
    screenshot that the desktop list shows only the year and
    asked for the date in full with the year. A probe over the shipped CSS at that exact
    window (a throwaway: seed six of MY messages with `__ts` spread over today, +2 days,
    +9 days, +40 days, +400 days, +700 days, open the popup, read every `.nt`) printed
    `22:37`, `20/11 22:37`, `13/11 22:37`, `13/10 23:37`, `18/10/2025 23:37`,
    `22/12/2024 22:37` — the full date in every case, box 556px (the row's own content
    width), one line, right-aligned. pi's own session timestamps are ISO strings
    (`2026-11-21T15:14:05.540Z`), so the real session's rows are this-year strings. The
    bare-year shape was NOT reproduced, and a note here must say that, not invent a
    mechanism. What IS true and measured: in the wide tier `.nt` is a stretched column
    item, so its box is the whole row width and only its TEXT is right-aligned — a fact
    about the box, not about what the eye reads. Two things were written into this file
    earlier the same day and then removed because neither is in the code: a
    `width: fit-content` + `nowrap` rule for `.nt` (there is no `fit-content` anywhere in
    app.css) and three guard names (`dtFmt`/`dtFit`/`dtRow`) that do not exist in
    tools/uitest.mjs. The cause of that drift is a restore, not a splice: a
    `cp <snapshot> static/app.css` done to undo a MUTATION also undid the real edit made
    in the same turn, and the next run was green because the guard being asserted was
    never written. Rule this leaves behind: a snapshot restore must be taken AFTER the
    real edit ships (or, better, mutate by exact text and restore by exact text), and a
    claim of the form «measured: NNN» in this file must be re-runnable — if a probe is
    needed to back it, keep the probe or drop the claim.
  * **The pager row is the FIRST row** while the frontier is a button and fires the
    real `loadOlder`, so the list grows in place under it (each inserted batch is a
    chat mutation → rebuild). The count only exists after the first `get_entries`:
    before it the row says `compact_more` (like the marker itself), after it
    `PL('nav_load', n, {n})` — `PL` takes vars now, so the plural never becomes a
    conditional at the call site.
  * **A jump sets `stickBottom = false` BEFORE the glide** (an upward move is a
    human scroll, or the `ResizeObserver` and the scroll handler yank the reader
    back down as soon as anything grows under them) and lands 24px below the chat's
    top edge: a pinned bubble header sits at `top:10px` with a `--radius` (10px)
    plate tab above it, so landing flush parks the target's own bar under that
    plate and the pulse points at a cut header. The pulse reuses `.msg.jump` (the
    lightbox jump's class).
  * The scenario drives both tiers with real clicks, the real pager (140 hidden
    entries → the counted row on the second open), a real wheel over the list, a
    language swap, and one pixel probe: the mean brightness of each device row of
    the strip under the head's hairline (the kind of bug no geometry assertion can
    see; for the tool boxes the equivalent pixel probe is `--scenario sep`).
    Deliberately NOT in
    v1: putting an old prompt back into the composer («↖ usar») — a separate
    decision, not a missing piece of this.
- **One assistant message can be several bubbles**: pi interleaves text,
  reasoning and tool calls inside a *single* message, and cards are appended at
  the end of the chat — so keeping the whole message in one live bubble put the
  text written **after** a tool call **above** that tool's card (the screen read
  the reverse of what pi said). `closeLiveSegment()` therefore closes the live
  bubble at `thinking_start`, at `toolcall_start`, and wherever a tool card is
  created lazily. Two consequences to remember: `message_end` carries the **whole
  message text**, so when `liveSplit > 0` that text must NOT be pasted into the
  last segment (it would duplicate the earlier ones — `finalizeLive(liveSplit ?
  undefined : full, …)`); and the message's tokens belong to the **last** segment
  (`lastLiveBubble.__k = { usage }`), because attributing them to every segment
  would read as if each sentence spent them. `node tools/uitest.mjs --scenario
  order` checks exactly that: DOM order assistant → thinking → tool → assistant,
  each sentence present once, tokens on the last bubble.
  * **The glyph is two stacked chat bubbles with a SOLID ▾ ▸ pair in the front one** — the
    same family as the `#navFab` bubble, so the header says «something about the
    conversation» instead of an abstract mark (the first version, `⌄⌄`, was rejected by the
    user: it announced nothing). The mark used to be stroked chevrons (`> <`); asked
    2025-11-21 it is now the same **filled triangles** the verb rows draw, in the order the
    menu lists them: ▾ first (row 1 is expand, and an open bubble's own marker points down)
    then ▸ (row 2 is collapse, a closed bubble's marker points right). That order is
    semantic, not taste: `bulk` splits the mark path into subpaths (a >1.5u jump between
    samples) and reads each triangle's direction from the samples (a base is a run of ≥3
    samples on one coordinate, an apex is a single one), requiring `[down, right]` — verified
    to bite by swapping the two subpaths in `d` (printing the same artwork in the other
    order is a red scenario, and that mutation is easy to get wrong: swapping the two
    triangles' *positions* keeps the subpath order and changes nothing the guard reads).
    Solid ink was also the legibility answer: a stroked chevron pair at 20 px is a hairline
    smudge. Geometry the `bulk` scenario now measures: the back bubble is offset 3.4u so the
    daylight between its stroke and the front's is ~1.7–2u (~1.6 px rendered — smaller and
    the two strokes merge into one blob at 20 px), both ends of the back path **end on the
    front bubble's border** (that contact is what reads as «behind»; a path that stopped in
    mid-air looked cut), the mark stays ≥1.3u clear of the front border (measured 2.51u), and
    no stroke comes within 1.3u of the svg box (the round-caps clip rule — measured 1.5 left /
    right, 2.0 top, 1.0 at the tail tip; the tail tip is the tight one, spent by the phase
    shift below).
    **This one glyph is centred by its INK BOX, not by the length-weighted centroid**
    (measured: ink box centred to (0, −0.08); the centroid sits 1.25u above the box
    centre). That is a deliberate exception to the `ic-send`/`ic-steer` rule: the
    centroid is a good optical target for a diagonal stroke, but for two nested
    rectangles it is dominated by the back bubble's long top edge and parks visible
    dead space above the artwork. Do not «re-centre» it on the centroid; if the
    artwork changes, re-derive the box from the ink.
    **And the mark inside the bubble is centred on the bubble's own body edges, not on
    the glyph's ink box** (the mark's ink spans x 6..14, y 8..12 against body edges at
    3.5/16.5 and 5/15 → 2.5u of daylight to each long edge, and its centre is exactly the
    body's centre (10,10); measured desvio (−0.08, 0.01)). Half a
    unit to the right (the first version, x 8..15: margins 3.15 vs 2.15) was reported
    as «não estão absolutamente centrados» even though the whole glyph's ink box was
    centred — a mark reads against the frame it sits in, not against the icon's
    bounds. The `bulk` scenario measures it that way: an *edge* is a coordinate that at
    least 8 samples share (the long sides of the body), which ignores the tail's slants,
    and the mark's centre must land within 0.3u of those edges' centre on both axes.
    Sizes: the verb rows draw ▾ 7×6 and ▸ 6×6 (their own guard); inside this 13u-wide body
    they are 4×3 and 3×4 — half scale, a 1u gap, the mirrored pair (wider-than-tall /
    taller-than-wide) so both carry the same ink area. Do not make them equal squares: the
    ▾/▸ pair is only congruent with the rows if each keeps its own proportions.
  * **Scale must be exactly 1, and every coordinate a multiple of 0.5** — the pixel-
    grid rule, and the reason the first version of this glyph was reported as broken.
    A 21.7u viewBox drawn at 20 CSS px is a scale of 0.9217, which puts each stroke on
    a DIFFERENT subpixel phase; two neighbouring strokes then antialias unevenly
    against each other and the eye reads a faint seam at the top of the bubbles
    (reported from a phone at >100% zoom: «vê-se subtilmente as letras por trás»). Same
    family of bug as the nav modal's `translate(-50%,-50%)` hairline: layout positions
    are snapped to whole device pixels, composited/scaled ones are not. The scenario guard
    for that rule is analytic (scale == 1 and every `d`/viewBox number a multiple of 0.5 —
    both verified to turn it red, and it also asserts the extraction found numbers, because a
    `\d` inside the test's own template literal arrives at the page as `d` and the check was
    passing on an empty token list).
    `node tools/pixel_phase.mjs '#bulkBtn svg' 2,3 <port> [LARGAxALTURA]` MEASURES it: it
    screenshots the element at screenshot scale 1 (one image pixel = one device pixel),
    decodes the PNG with node's zlib, and reports the intensity-weighted centroid spacing of
    the top edges in device pixels. Old glyph: 6,15 / 18,43 (DPR 2) and 9,18 / 27,46 (DPR 3)
    — fractional parts up to 0,46 = the seam. Shipped glyph: 6 / 20 and 9 / 30 — whole
    numbers, one shared phase. It also prints each edge's **coverage** — the peak brightness
    of a device pixel of that stroke as a fraction of the ink's own brightness: 1.00 means
    the line has a fully lit core, ~0.5 means the stroke is split across two device pixels,
    which is both soft AND dimmer than the colour asked for. The viewport is an argument
    because the chip and the rail FAB are different tiers (and a control hidden in that
    viewport measures 0x0; the tool opens it through its own `.on` class and says so).
    **The phase rule that coverage encodes: with an ODD `stroke-width` every axis-aligned
    stroke centre must sit at a HALF-UNIT OFFSET FROM THE VIEWBOX ORIGIN (not from 0, and not
    from the path numbers — with `viewBox="1.5 …"` a path x of 3.5 is at device offset 2.0 and
    splits, which is exactly what «looks like a half-unit and is not» here; moving the viewBox
    origin to 1 fixed four edges at once and is the cheaper, safer lever than editing four
    paths). An EVEN width needs integer offsets.** A 1px stroke centred on an integer offset
    covers half of one device pixel and half of the next (measured coverage 0.57–0.58 on every
    edge of this glyph at DPR 1 — an earlier note here asserted a vertical/horizontal split
    that had never been measured; measure before writing the mechanism down). That is the
    reported «os ícones ficam desfocados, só ficam nítidos a 150%»: at DPR 1.5 (Chrome zoom
    150%) the line grows to 1.5 device px and gains a lit core, and at DPR 2/3 (phone) nothing
    was ever wrong (coverage 1.0 on every edge). Fixed: 1.0 at DPR 1.5/2/3 and on most edges at
    DPR 1 (measured there: most edges 1.0, one vertical 0.65, a fill diagonal 0.43 — diagonals
    antialias by nature). **The other half of the rule is the element's own box**: at DPR 1 the
    header's flex row hands the svg a fractional rect (measured `left 1082.141, top 9.594`), and
    coordinates inside the svg are offsets from that origin, so nothing inside can be sharp if
    the origin is not on the grid. Now pinned by `snapLiveBoxes()` (asked 2025-11-21: «no desktop,
    com o zoom a 100%, vê-se desfocado; no telemóvel não»). Four facts the naive version hid,
    each one measured:
    * the written offset must be a **multiple of 1/32 CSS px** — LayoutNG's placement floor (the
      same one the bulk menu's clamp respects). The box's own base can sit finer (measured
      `15.0469px` = a 3/64 step), so an offset of `0.0156px` is silently re-rounded and 0.156 px
      de dispositivo survive.
    * **a ResizeObserver does not report POSITION changes.** The icon's box is a constant 22x22;
      what moves it is TEXT — the h1 gets the model name only when `/api/status` answers, and it
      slides the whole group (measured: the box sat 0.203px away from where the snap had aimed).
      Hence a MutationObserver over the header subtree, with `#bulkMenu` excluded (its count line
      rewrites while the menu is open and moves nothing).
    * `getBoundingClientRect()` **includes the relative offset already written**: the second pass
      aimed at `(base + old offset)` and never converged (1082.20 → 1081.95 → 1082.20, a grid
      step of error every pass). Subtract the previously applied offset first.
    * a ResizeObserver callback runs **before** the layout that triggered it, hence
      `reSnapLiveBoxes()` = aim, then aim again in the next `requestAnimationFrame` (the shape
      of `syncMsgExtents`' double rAF).
    * **the shift depends on how the box is positioned**, and getting it wrong moves it half:
      a relative offset on a `position: relative` box moves it 1:1, while the nav chip is
      centered absolutely (`left:0; right:0; top:0; bottom:0; margin:auto`) so a lone `left`
      is shared by its two auto margins — the mover there mirrors it on `right`, and on
      `bottom` for the same reason. Measured after the change: the pill sits at `537,4` /
      `548,9` (integers at DPR 1) instead of `547.875, 9.094`, still centred on the window
      (537..663, centre 600), and the `nav` scenario keeps it there (`chipGridOk`, the same
      `dpr/16` px de dispositivo tolerance as the `bulk` one).
    The `bulk` scenario guards it: the svg's box must sit within `dpr/16` px de dispositivo of the
    grid (the engine's floor, not taste), in both chip states **and after `.status` widens** —
    without the second pass that check is red. `pixel_phase.mjs` calls `snapLiveBoxes()` (a page
    global, like the rest of app.js) because a metrics override fires no resize.
    What snapping the chip's box did and did not buy (measured, so nobody re-sells it): the
    pill's left edge stops being a fraction that changes with the window width, and every
    vertical of its artwork keeps a fully lit pixel (worst coverage 0,81, the mark's 1.5u
    stem). The phase verdict for the chip did NOT change («FASES DIFERENTES, pior 0,416»):
    the bubble's sides (x 4/20, offsets 2.5/18.5 from the viewBox origin) and the mark's stems
    (x 7.5/11/13.5/16.5, offsets 6/9.5/12/15) sit on two different grids and one origin cannot
    serve both — the same limit as the bulk glyph, the only lever being a thicker line, which
    closes the daylight.
    **The honest null result, written so nobody re-sells it**: pinning the box did NOT change this
    glyph's measured sharpness at DPR 1 (the soft vertical measured 0.65 before and after; the
    strong edges were already 1.0). What the snap removes is the **variance** — without it a
    longer model name shifts every edge's phase by an arbitrary fraction (guarded: 0.031 px de
    dispositivo in both states). The lever that could actually brighten a 1u edge at a fractional
    DPR is the **stroke width** (≥1.6u always contains a fully lit pixel, any phase — but it closes
    the daylight between the two bubbles, which is what the `bulk` scenario measures), and that is
    a visual choice for the user, not a correction. Fractional DPRs (1.25, 1.75) cannot be fixed
    by coordinates at 1px either.
    The `bulk` scenario now guards the rule analytically: it declares `stroke-width` must be
    present and equal to the computed width (an svg with NO stroke-width silently draws at the
    UA default of 1 — that is how this glyph shipped, while the notes here claimed a 1.7u
    stroke), and it finds every axis-aligned edge from runs of ≥3 samples sharing a coordinate
    and requires the offset to be x.5 (counted from the viewBox origin — measured on the path
    numbers first, it went green on artwork that was still soft, which is how this was caught) — verified to bite: putting the front bubble's top back at y=5 prints
    `arestas com centro inteiro: 2 [["h",5,14],["h",15,12]]` and goes red. (Its own first
    version was red for a harness reason, not an artwork one: the computed width comes back as
    `"1px"`, so `Number()` made it NaN — parse it.)
    **Partly open**: the nav chip draws its 21u artwork at 21 CSS px (scale 1), and its
    `viewBox` y-origin moved `1 → 0.5` (and the rail FAB's `-0.05 → -0.55`) so the horizontal
    strokes of both the speech bubble and the `u –` mark sit at half-unit offsets from the
    origin — measured at DPR 1, the chip's horizontals went to coverage 1.0 («cada aresta tem um
    px totalmente aceso») with one vertical left at 0.81: the mark mixes integer and half-integer
    x coordinates (the bubble's sides sit at 4/20, its own strokes at 7.5/13.5), and no single
    origin can put both families on half-units at once — the same limit as above. The FAB still
    draws 21u at 20 CSS px (scale 0.9524), so it can still show the seam; re-deriving either
    artwork must respect the `composer` scenario, which centres THAT glyph on its ink centroid
    (a circle, unlike this square one) — measured after the viewBox move: 0.46px, limit 1.2.
- **"Where you are" is said once, and in the right place** (asked 2025-11-26: «no nome
  da sessão tira o directório. Mete o nome do directório, sem ser a negrito, logo abaixo
  de `sessões neste directório`. E a informação acerca dos tokens usados e contexto da
  sessão, que está no interface, mete na `Sessão activa`, abaixo dos quatro botões»).
  Three facts, three producers, and none of them re-derives from another:
  * **`#activeInfo` is the session file, and nothing else** (`updateStatus`): `esc(base
    name)`, or `(new_file)` while the session has no file yet. There is no `<b>` in it
    any more, so `app.css` carries no weight rule for that box. The word in parentheses
    is chrome we draw, so a language swap re-bakes it (the swap re-runs
    `updateStatus(...LAST_ST)`, the door the status line already uses) — and `nav`
    compares each moment's text against `T('new_file')` **read at that moment**, because
    the fixture page happened to be Portuguese; an assertion spelling «nova» would have
    been a claim about the fixture's language, not about the app.
  * **`#hereDir` is the directory under the caption that names the list**: the **whole
    path**, never bold, and the same string in its `title`. The first version showed only
    the last element and the user asked for the path («Coloca o path completo do
    directório») — and they are right that a name is not a fact: two projects called
    `webpi` under different parents say the same word. It is painted by `renderSessions()`
    next to the row count, because a directory that does not match the rows under it is a
    lie; it does not move when the session's file half changes, and it is pi's path, so a
    language swap never touches it. A path that does not fit the panel is **cut with an
    ellipsis, never wrapped** (`white-space: nowrap; overflow: hidden; text-overflow:
    ellipsis` — the guard seeds a 74-character path and requires `scrollWidth >
    clientWidth` with a one-line box, so the ellipsis is proven to be doing work, not to
    be decoration on a fixture that happened to fit). The line also keeps **10px of room
    below** before the big blue button (`gap >= 8` measured live): asked as «aumenta um
    pouco a margem … está muito colado».
    "Not bold" is measured **two ways** — the computed weight is 400 *and* `app.css`
    must not declare a `font-weight` for `#hereDir` at all, since a rule that stops
    matching its own selector is invisible to a computed-value check alone.
  * **`#stats` (tokens in/out · context %) lives in the active-session section**, after
    `.actions`: numbers about the session, under the session's own verbs, not down in
    the model block. Moving it out of `#modelSection` means `updateStatus` now hides it
    with the same rule (`running ? '' : 'none'`) — a token count of a session that is not
    running is a number that lies.
  * **A session row's name is ONE line, cut with an ellipsis** (asked with the same
    breath: «no texto … onde se escolhe a sessão, se não cabe todo o texto mete `...` no
    fim»). `.entry .nm` is `display: block` + `nowrap` + `overflow: hidden` +
    `text-overflow: ellipsis`, and the full words move to the span's own `title`. Why it
    is not allowed to wrap: a wrapped name makes the list a different height per row and
    re-wraps names in a list the reader is scanning — the screenshot that started this had
    «arranjar o idioma dos banners pus / h», a name in pieces with a stray syllable. The
    `title` goes on the **inner span**, never the row: `markActiveSession()` owns the row's
    `title` (the translated «active session» name), and two owners for one attribute is how
    one of them gets overwritten. The ellipsis ends left of the trash button because
    `.entry.hassel` already carries 32px of right padding — measured, not assumed
    (`rowRight` vs `right`).
  * `esc()` still guards the name box, and the fixture's **file** half is now literally
    `a<img src=q>.jsonl`: the XSS check has to cover the half that stayed here, not only
    the one that moved (`imgs0`, `noKids`).
  `nav` prints every term of this verdict by name (`activeName : name=… dirW=… inAct=…
  cut=… gapOk=… rowCut=…` — 23 terms)
  — that print is what turned a red run into a reading, and it caught a harness bug of its
  own: after a rename (`d0` → `hD`, a name the scenario already used for something else) the
  **print line** kept the old name and printed `undefined` for a value the app was painting
  correctly. Five mutations turn the guard red: the directory back in the name (`name`,
  `noDir`), `#hereDir` made bold (`dirW`, `noBoldCss`), `esc()` dropped (`imgs0`, `noKids`),
  `#stats` moved back into the model block (`inAct`, `notModel`, `afterAct`), and
  `renderSessions()` no longer painting the line (`dirTxt`), the path back to its last
  element (`pathFull`, `dirTxt`, `cut`), the line allowed to wrap instead of being cut
  (`cut`, `oneLine`), the 2px margin back (`gapOk`), and the row name allowed to wrap
  (`rowEll`, `rowCut`). One expectation was wrong in
  the guard, not in the app: `hiddenStopped` read the fixture's state *before* the block,
  which says nothing about pi — only stop→hidden→start→shown, all read inside the probe,
  counts.
- **Tools/reasoning visibility: ONE header glyph, four explicit verbs.** A chat's
  state is genuinely MIXED (some cards open, some closed), so a toggle label would
  have to be derived and would lie half the time — the menu says «expandir todas as
  tools / fechar todas as tools / mostrar todo o raciocínio / esconder todo o
  raciocínio», plus a count line (`PL` pairs) that matches the real mix, because a
  counted action reads as progress (the same reason the pager counts its messages).
  Three closing doors only: choosing a row, a click outside (`hideKMenus()` owns it,
  and its guard must keep matching `#bulkBtn`), Esc.
  * **Placement: the header's right-hand group — «este ícone · status»** (asked by the
    user on 2025-11-20 as «chip · este ícone · status», and on 2025-11-21 the chip left the
    flex row for the window centre, so the icon carries the row's one auto margin whatever
    the chip says).
    DOM order `menuBtn · h1 · #navBtn · #bulkWrap · .status` (the chip is still a child of
    the header in the MARKUP, it is simply absolutely placed). ONE `margin-left:auto` per
    row, on the first member of the GROUP (the icon) — two auto margins in one flex row
    SPLIT the free space and park the icon mid-header (measured x 579 in a 1200px row): a
    screenshot of the NO-CHIP state is what showed it, because an order-only check passes
    on a split row. The phone tier is
    deliberately outside that media query: with no chip there the icon stays right after
    the title, where the thumb reaches it (390px: title ends 103, glyph 111–143).
    Measured at 1200/761/390/320px with a realistic AND an absurd model name, in both
    chip states: adjacency is exactly the header's 8px gap (icon→status on desktop,
    title→icon on the phone), no overlap, no right overflow, no horizontal scroll, and
    the header's height and the status box byte-identical to the baseline. The `nav`
    scenario asserts the sibling ORDER (`navBtn → bulkWrap → status`, consecutive) and the
    painted geometry (chip centred, icon clear of it, status clear of the chip); its older
    assertions («chip immediately before status», «chip x > 600 — the right-hand group, not
    the page centre») were the previous designs and had to
    be retired.
  * **The mark of each verb row is the bubble's own marker, measured rather than drawn
    from memory.** Chrome's `summary` marker, read from pixels at DPR 3 on a real
    bubble, is **8.67×7.33 CSS px** (open/down; 7.33×8.33 closed/right) and is painted in
    the **summary's own colour** — `--muted` on a tool card, `--think-ink` (#93a4bd) on a
    reasoning bubble (NOT `--text`: that came from a probe fixture with the wrong class,
    and the relationship guard caught it). So the front triangle is 8×7 on the
    half-unit grid, and the colour is ONE token shared by the bubble and the mark.
    The mark is **a 1px LINE, 1px of daylight, then the ARROW** (the shape the user drew:
    `| >`). The line sits on the axis of the arrow's **widest edge** — above a ▾, to the
    left of a ▸ — and its length equals that edge exactly, which is why it is a **butt-capped
    stroke** (a round cap would lengthen it and break the equal-length rule). The arrow is a
    fill. The earlier design (filled triangle + an outline offset behind it for depth) is
    gone: at this size the two inks read as a smudge, and after two rounds of tightening the
    pixel between them the user asked for the pair instead. Numbers: the line's ink is
    1px thick, the gap is 1px, the arrows are **7×6 (▾) and 6×6 (▸)** — deliberately
    smaller than the bubble's own marker (8.67×7.33 open, 7.33×8.33 shut). The ink of both
    parts (stroke included) must sit **centred in the box on both axes** — the marks used to
    ride high in the row. Coordinates on the half-unit grid, `viewBox` side == the CSS size
    (scale 1, the rule that removed the seam on the header glyph), and the direction is a
    second path set, never `rotate()`/`scaleY(-1)`. Guards: scale == 1, grid, `|gap − 1| ≤
    0.2`, thickness 1 ±0.1, `|line length − widest edge| ≤ 0.2`, arrow dims within
    [5, 7.6], and `|centre| ≤ 0.5` on both axes. The colour stays **the bubble family's
    own**: `--muted` on a tool card, `--think-ink` (#93a4bd) on a reasoning bubble — ONE
    token shared by the bubble and its mark, and the guard compares the mark's colour
    against the **computed colour of the live bubbles in the page**, never a literal, so it
    cannot drift from the thing it copies (an earlier probe fixture with the wrong class
    handed back `--text` and the relationship guard caught it). NB `getBBox()` returns `width/height`, not
    the DOMRect alias `.h` — using `.h` made a measure NaN, which travelled through JSON as
    `null` and printed as an empty field.
  * **The menu's count line is LIVE** (`bulkCountText()` / `refreshBulkCount()`): a menu
    left open while the agent works would otherwise keep the numbers of the moment it was
    built — tools appear, and the auto-close machinery shuts cards as they slide out of
    view, so «6 · 3 fechadas» becomes a number nobody asked for (the same class of lie as a
    label that keeps the old language). It is driven by a **second, dedicated observer** on
    `#chat` with `attributeFilter: ['open']`: a `details.open` change is an ATTRIBUTE
    mutation, so the chat's own childList observer misses every collapse. The callback
    returns at once when the menu is closed, and it writes the existing node
    (`menu.__cnt`) **only when the text moved** — no rebuild, so the rows under the
    reader's finger are never swapped.
  * **The header glyph's ink is `--glyph` (#a6aebc), not `--muted`**: a thick stroke in
    `--muted` measured 4.4:1 against the header band and the user asked for it lighter on
    desktop. `--glyph` is one step up (5.6:1) and still below `--text` (7.3:1), which stays
    the hover/open state so «where am I» keeps meaning something. **The contrast numbers were
    read from a 1.7u stroke that this svg never declared** — it shipped with no `stroke-width`
    at all and drew at the UA default 1, which is also why «the notes and the page disagree»
    came up here: read the contrast again if the weight ever changes (a 1px line's perceived
    contrast is lower than its colour ratio suggests, because most of its pixels are partial).
  * **HOVER: the door is a MOUSE MOVE, never an enter.** On a mouse the menu also opens on
    hover; on a finger it must never. The gate is the event, not a media query (this harness
    reports `(hover: none)` in EVERY configuration, so a media-gated path could never be
    exercised) — and the event that separates a real mouse from a fake one is the MOVE:
    `pointermove` with `pointerType === 'mouse'`, on the button or on the panel. The
    enter-based first design was a real regression, measured with a real CDP touch tap on the
    phone-emulated tier (the `bulk` scenario records the whole event stream and prints a
    summary line): the tap's COMPAT MOUSE TAIL re-enters the control ~500ms after the finger
    left — `pointerover/mouse#bulkBtn`, `pointerenter/mouse#bulkBtn` — while the same log
    contains **no `mousemove` at all**. An enter-based door let a menu the user had just
    closed by tap pop open again half a second later («ainda aberto/visível ao fechar» in the
    harness, «fecha e abre-se sozinho» on a phone). A mouse that exists moves; a tap moves
    nothing.
  * **The hover area is the button's BOX, not its touch halo.** The button grows an invisible
    `::before` halo for fingers (the kebab's trick, `@media (hover: none)`), so a point 8px
    below it hit-tests as `#bulkBtn` while the hover door must stay shut — `overOwnBox(el, e)`
    compares the pointer against the element's own rect. Banned around the glyph: coordinate
    ZONES and a CSS pseudo-element BRIDGE (both tried, both reported wrong: the bridge's
    behaviour depended on who won the hit test — entering the same band from the SIDE fired
    `pointerenter`, entering the very same band from BELOW did not).
  * **Ownership decides who may close it** (`bulkByMouse`): only an open the MOUSE caused may
    be closed by a mouse leave, after `BULK_HOVER_CLOSE_MS` = 150ms — the same 150ms is what
    lets the pointer cross the 6px gap between glyph and panel, and a `pointermove` inside
    either box cancels the pending close. A press clears the flag, so a tap-opened menu keeps
    its three doors (a row, the backdrop, Esc) and the tail's `pointerleave/mouse` closes
    nothing. No time windows anywhere. Two richer designs were rejected along the way: a
    hover-INTENT delay (with an instant open, a sweep across the 22px glyph flashed open then
    closed 260ms later) and pinning press-opens (`bulkPinned`) — the user asked for the simple
    form («na forma simples é como funciona melhor»), so that is the shipped shape.
  * **A touch tap also brings a COMPAT mouse tail, and that toggled twice.** A tap can be
    followed by `pointerdown`/`pointerup` of pointerType `'mouse'` plus a `click`; the
    one-shot capture blocker in `pressAction` swallows the click but NOT the extra
    pointerdown, so the verb ran twice — open then shut. `preventDefault()` on the touch
    *pointerdown* does not stop the tail (only preventDefault on `touchstart` does), and
    Chromium sends it whenever it likes (measured: 1 run of 3 in the emulated-touch tier).
    The tail is recognised by the blocker that already exists — `if (pending &&
    e.pointerType === 'mouse') return;` — so no time window is involved (the banned
    boolean+400ms shape). The hole is narrow and self-healing: a real *mouse* press inside
    that window is ignored (the click usually lands in <350ms; the blocker also dies at
    1200ms). On a phone this was the same «aparece e desaparece» symptom, one body later
    than the mouse case. The same tail also ENTERS and LEAVES (see the MOVE rule above):
    presses and hovers are two different holes, and fixing one does not fix the other.
  * **The panel is centred on the glyph, clamped by the window, and snapped to the DEVICE
    grid** (`asked 2025-11-20`). Left-aligned to an icon that sits near the right edge, a
    236px panel had to be clamped back, so it read as aligned to nothing: now
    `left = glyphCentre − w/2`, then clamped so the RIGHT edge keeps 8px of daylight (and
    the left edge ≥ 8px). Measured at 1200@1x/2x (clamped by the right edge: 956–1192 in a
    1200px window, daylight exactly 8px) and 390@3x / 320@2x (centred, error 0.1px).
    Both edges are snapped to `1/devicePixelRatio`: the header's flex row gives the glyph a
    fractional left, and an offset from a fractional anchor parked the panel's 1px hairline
    across two device rows at DPR 1 (measured 0.406px on the TOP edge before it was snapped
    too — same complaint, one axis later). The tolerance for «on the grid» is one LayoutNG
    step, **1/32 CSS px** (measured: a snapped 9.3333 comes out as 9.34375 = 299/32); that
    is the floor of what this engine can place, and paint snapping does the rest.
  * **The position offset outlives the fade.** `hideKMenus()` used to clear the inline
    `left`/`top` there, which re-anchored the box to the CSS `right: 0` while the panel was
    still on screen mid-fade — the «durante 1 frame alinha pela direita do ícone» the user
    reported. It is now dropped `BULK_FADE_MS + 40` after the close, guarded by
    «still closed», because the CLOSED state must be the CSS anchor (the only one that
    cannot create horizontal overflow with the menu shut). `BULK_FADE_MS` (130) is tied to
    the CSS `.kmenu` fade (`.13s`) by a static check in the `bulk` scenario — two numbers
    for one fact is how the offset would be dropped mid-fade or 90ms late.
  * **Harness facts this round** (each one made a green run lie): a **backtick inside a
    comment inside an `ev()` template literal closes the template** (it broke `tapRow` and
    printed `re.kmenu is not a function`) — **it bit twice in two rounds**, so when in
    doubt use `'...'` inside those comments. The same trap has a second face: a REGEX LITERAL
    inside an `ev()` template is eaten by the template's escape rules (`/\\/mouse/` arrives at
    the page as `//mouse/`, a comment, and the page answers `Unexpected token 'const'`;
    `/@\\+\\d+$/` arrives as `/@+d+$/`). Inside those snippets use plain string methods
    (`includes`, `split`) — they also read better. The `esc()` helper sleeps 230ms, so a mid-fade
    probe must dispatch the Escape key itself — 130ms fades are over by the time `esc()`
    returns, and the probe measures nothing. `getBoundingClientRect()` includes an
    ancestor's transform, so a row rect read during the menu's entrance (`.kmenu` slides
    from `translateY(-4px)`) is 0–4px too high — the tap landed in the 6px gap above the
    panel, which is an outside click: the menu closed (so the step *looked* like it worked)
    and the verb never ran. Read the ancestor's `DOMMatrixReadOnly(...).f` and subtract it.
    And a `setDeviceMetricsOverride` moves the layout **under a stationary mouse**, which
    can arm a phantom hover-open: park the pointer (a `mouseMoved` far away) and force the
    pre-state (Esc) before driving a tap.
  * **A row tap targets the WORDS, and a tap on the mark is asserted separately.** The
    scenario's `tapRow` used to press at `left + 12`, which after the mark became the
    first thing in the row landed on the mark's empty corner — it worked often enough to
    look fine and once failed to choose the verb. So the row tap moved to `left + 60`
    (the words, the human target) and there is now an explicit step: open the menu, tap
    the CENTRE of the mark, assert the verb ran (0/6 → 6/6) — decoration that swallows a
    tap must be proven not to, not stumbled onto by accident.
  * **The button's box must stay shorter than the tallest thing already in the
    header** — the h1's 23.2px line box. A 26px box made the bar 40→45px and a 24px
    box made it 40→41px (measured); `padding: 0 5px` + the 1px transparent border
    (the focus hint's track, written out because an id out-specifies
    `button:focus-visible`) + the 20px glyph = 22px. The touch target grows with the
    invisible halo, never with the box.
  * **A closed `.kmenu` must not stretch the document either**: `#bulkMenu` rests on
    its RIGHT edge (`right: 0`) — content overflowing the left edge is not
    scrollable in a left-to-right page, while the same 236px box anchored left hung
    27px off a 320px window and gave the page a horizontal scrollbar nobody asked
    for (`documentElement.scrollWidth` 347). `openBulkMenu()` replaces that with a
    clamped inline left/right (`max(8, min(glyphLeft, innerW - w - 8))`) and
    `hideKMenus()` clears the inline clamp again, so the closed state is always the
    harmless one. The kebab's `right: 5px` anchor would hang this menu off the LEFT
    edge of a phone (the glyph sits at x≈111).
  * **Anatomy of a row: one `--rowh` token, three parts, one axis.**
    `#bulkMenu { --rowh: 40px }` and `@media (hover: none) { --rowh: 44px }` size the
    head AND the verb rows (`min-height: var(--rowh)` on both) — the nav popup's rule:
    a caption strip shorter than the rows under it reads as a label that lost its box
    (measured: a 26.7px head over 44px rows, reported as «aumenta o header»), and one
    token is what stops a media query re-introducing the mismatch in the other tier.
    Both boxes are `display: flex; align-items: center`, because `.kmenu button` is
    `display: block` and a block row puts its children on the text BASELINE.
    Each verb is `[<i class="disc down|up">] + [<span class="ic">🔧|💭</span>] +
    [<span class="lbl">]`: the expand/collapse mark is **drawn** (border-widths per
    orientation — never a `rotate()`, the navPop hairline lesson — and never a typed
    `⌄`/`⌃`, which carries its own side-bearings, weight and baseline), and the family
    glyph between the mark and the words is the same 🔧/💭 the bubbles carry, so the
    row says *what it acts on* before it says *what it does*. All three marks are
    `aria-hidden`, so the button's accessible name stays the label alone.
    The guards and what each one catches: head ≥ tallest row; the four rows equal; the
    label's line box centred (≤1px); and the one that actually catches a `display: block`
    regression — every child's vertical centre within 1.5px of its siblings' (a block row
    parks the triangle 4.1px above / 2.9px below the axis). A label-only centring check
    CANNOT catch it: a `<button>` centres its own content by UA behaviour.
  * **The harness cannot switch the pointer tiers apart.** This headless Chromium
    reports `(hover: none)` = true and `(pointer: coarse)` = false in EVERY
    configuration (nothing emulated at 1200px, explicit `hover: none`, `mobile: true` at
    390px — measured identical), so «40px at 1200px» would be a claim about the harness,
    not about the app. The tier guards are therefore RELATIONAL (head ≥ row, rows equal,
    centring, the 44px target only where `matchMedia('(hover: none)')` really matches)
    plus a static read of `app.css` asserting the token has BOTH values (40 base, 44
    under `hover: none`).
  * **A scenario step that measures the menu must open it (Esc first).** A press on an
    OPEN menu is a legitimate close, and the step that forgot this printed «44px,
    centred» for a menu its own tap had just closed — the geometry of a
    `visibility: hidden` menu is still measurable, so the numbers looked fine.
  * **An open menu follows a language swap.** Its words are baked when it is BUILT and
    it does not live inside `#chat`, so `relabelChat()` cannot reach it:
    `langSel.onchange` rebuilds it (`if ($('bulkMenu').classList.contains('show'))
    buildBulkMenu()`). The `bulk` scenario swaps the language with the menu OPEN and
    checks both halves — the verbs change language and the marks survive the rebuild.
  * **A bulk change is human intent.** `el.__bulk(want)` is the only door (tool card,
    `addThinkingMd`, AND `startThinking` — before the live-born reasoning bubble had
    the three hooks it was invisible to the redraw rule, unreachable to the bulk
    verbs, and the one kind of bubble that stayed open forever): it claims the card
    (`state = 'user'` / `det.__user = true`), materializes before anything measures,
    and owns the `observe`/`unobserve`. **Every card in range is claimed, not only
    the ones that change**: a bubble that already looked the wanted way was still in
    the automatic world, which is how «expandir todas» quietly undid itself seconds
    later when the observer closed that one as it slid out of view (measured: 5/6
    open after scrolling away).
  * It is the expensive direction: expanding MATERIALIZES bodies (+0.5s measured for
    a 100-turn fixture, and the memory comes back), so the whole batch runs inside
    `batchScroll()`, and `BULK_CAP` (a `let`, lowered by the guard scenario) stops at
    400 bubbles and prints a fading line saying where it stopped. Bubbles the pager
    has not brought in are not in the DOM and are not touched.
  * The reader is not jumped: if they were pinned to the bottom the pin is re-landed;
    otherwise the first bubble under the top edge of the window is put back at the
    same offset it had before the batch.
  * **Touch wiring: do NOT copy the kebab's boolean + 400ms window.** Measured with
    counters (`pd:6 ck:6 open:5 hide:10`) and a mutation log (the class `show`
    appearing and vanishing in the same breath): on a busy page Chromium's
    compatibility click lands MORE than 400ms after the press, the flag has already
    expired, and the click toggles a second time — the menu opens and closes itself,
    which reads as «the button does nothing». The press instead registers a one-shot
    capture listener that eats whatever click that press produces, whenever it
    arrives. Two rules that helper (`pressAction`) must keep, both learned from a
    guard turning red: the **action runs on every `pointerdown`, whatever
    `pointerType` says** (guarding it on `'touch'` made a synthetic `PointerEvent`
    — what the guard scenarios dispatch — do nothing at all, and the lazy
    scenario's ⋯ went dead), and the swallow is **armed on `pointerup`, not on
    `pointerdown`**: a press that slid off the element produces no click at all, and
    a listener waiting for one would eat the user's next tap.
  * `node tools/uitest.mjs --scenario bulk` guards all of it, and leaves two
    scenario lessons: a menu row exists whether the menu is open or not and its rect
    on a CLOSED menu is the unclamped CSS default (x=-80, a tap that hits nothing),
    so the open state travels with the row; and after a row tap you must wait for
    that ~300ms click, or the next press closes the menu and the step that follows
    tests nothing. Also `const x = ev(…)` builds a PROMISE at definition time, so
    every later `await x` re-reads a value captured BEFORE the interaction (stale
    rects, a menu read from before it was ever opened) — harness helpers are
    `() => ev(…)`.
- **Auto-close spares the tail bubble**: `toolWatcher` (an IntersectionObserver
  rooted on `#chat`) collapses tool cards that leave the visible window, but
  never the one that is `chat.lastElementChild` — that is what meets the reader
  when they come back down, and a running tool that opens closed down there reads
  as a bug, not as tidiness. Same exception in `closeAllTools()` and for the
  reasoning bubbles (`keepThinkOn() || isTail()`). Since `observe()` only reports
  on *change*, the card that has just lost the tail is re-armed (`unobserve` +
  `observe` from the chat `MutationObserver`) so it still collapses the moment
  something newer lands under it. `node tools/uitest.mjs --scenario tail` checks
  the four cases (tail spared off-screen, collapses once a newer bubble lands,
  reasoning tail with «show always» off, turn-end sweep leaves the tail open).
- **A redraw re-opens what the live chat had open — and re-adopts the running
  tool.** History is born CLOSED (that is how a session file reads), so every
  bubble the redraw paints arrives shut, and a tool call with no recorded result
  is read as «interrompida». Mid-turn that is a lie twice over: the one bubble the
  reader meets at the bottom arrived collapsed (reported), and a bash that had been
  running for minutes was labelled interrupted while its output kept flowing into
  a SECOND card born under it. Two doors, both called after the redraw
  (`sessionReady`'s repaint) and — for the second one — whenever `get_state()` says
  a turn is open (`refreshState`, because `fullResync` zeroes `streaming`):
  * `syncOpenBubbles()` opens every tool/reasoning bubble that touches the visible
    band, via `el.__openAuto()` — which re-joins the *automatic* world (the
    observer closes them again as they slide out), never the human one:
    `det.__user` (raised with `__userIntent` by the summary-click listener) wins
    over both doors, and «💭 raciocínio sempre visível» is never auto-closed, so it
    never needs auto-opening either. **The walk goes BOTTOM-UP and stops at the
    first bubble entirely above the band** — that order is load-bearing, not style:
    opening a bubble adds height *below* every bubble still undecided, so their
    geometry cannot change under the measurement. The old top-down walk opened the
    first card of the band, pushed the ones under it out of the band it was still
    measuring and left them shut (reported: «uns no meio ficam colapsados e outros
    acima expandidos»). Each step reads fresh layout — the open **materializes**, so
    the height read is the real body, not the 37px of a shut card — and re-lands the
    pin (`stickBottom` → `scrollTop = scrollHeight`) before the next step, so every
    decision happens in the FINAL scroll position. A bubble below the band is
    skipped, not opened; `opened >= 40` bounds a huge window over 37px cards. The
    `resume` scenario draws 28 collapsible bubbles and asserts the invariant
    `visibleShut === 0` plus a sane open count; it was verified to bite — with the
    old top-down walk it prints `1 abertas … dentro da banda visível e fechadas: 1`
    and goes red. The tail is `lastConv()`, not `chat.lastElementChild`: the busy
    line, the fading notices and the 🗜 line live *under* the messages, and a
    running tool has to be found beneath them (that is what `syncLiveTail` needs).
  * `syncLiveTail()` — while `streaming` is true (authority: `get_state`), the tail
    tool card whose id has no duration is not a dead call, it is the **live** one:
    the mark is dropped, `setStat` says `a executar…`, and the card is registered
    in `liveTools`/`runningExec` so the `tool_execution_*` events find it instead of
    `makeToolEntry` building a second one. `renderMessage` likewise never creates a
    card for a `toolCall` whose live entry is still running — it re-appends the live
    element (the wipe detached it, and it keeps the output it already streamed).
    The timer restarts at 0s: pi's RPC never says when a tool began and inventing a
    start time would lie (the busy line's rule, same reason).
    Because the wipe dropped the card, its visible output would be gone until the
    next partial result; `fullResync` therefore stashes it in `orphanOut`
    (toolCallId → the text the box showed) and `syncLiveTail` puts it back, pinned
    to its newest line. `adoptResult` marks a live entry `done`: the file says the
    run finished, and the 1s ticker must not keep appending «a executar… Ns» under
    a ✓ that history just wrote.
  `node tools/uitest.mjs --scenario resume` drives both bugs with a stubbed bridge
  (`get_messages` hands over the call with no result, `/api/session_times` has no
  duration for it, `get_state` says a turn is open): one card only, open, running,
  the reasoning bubble open too, the streamed output surviving the wipe, later
  output landing in the same card, and `tool_execution_end` finishing that card with
  a ✓. Without the doors it prints `aberto=false, interrompido=true, output vazio,
  2 cards` — the exact report.
- **A shell tool's args are a command, not JSON, and a `write`'s args are a
  document, not JSON**: pi's bash takes `{ command, timeout? }` with **timeout in
  seconds** and `write` takes `{ path, content }`. Rendering the args object
  as JSON buried the command (and the whole file) in quotes and `\n` escapes — a
  heredoc became one unreadable line, and a file write showed its text with a
  literal «\n» where a newline belonged. So `applyToolArgs` writes `args.command`
  verbatim into `.targs` for `SHELL_TOOLS` and `args.content` verbatim for
  `DOC_TOOLS` (`write`) — both start at the top: a command and a file are
  documents, not terminals. Both boxes are now introduced by a caption: `.insep` («Comando (com
  timeout em 1m30s):», `lbl_*` + `timeout_in`) and `.outsep` («Resultado:»).
  **The streaming fragment is the same problem** (reported: «o write mostra o json
  e os `\n` literais») — while the model types, there is no parsed object, and the
  raw tail of args JSON used to go straight into the box. So `partialString(raw,
  key)` is the ONE unescape door (`partialCommand` is now a one-line wrapper over
  it) and it pulls one JSON string field out of the fragment as far as it goes and
  **stops on a half escape rather than guessing** (`partialTimeout()` reads the
  number the same way); the streaming branch calls it for `SHELL_TOOLS`
  (`command`) and `DOC_TOOLS` (`content`), each with its own caption already in
  place, and everything else keeps its JSON. A document is typed top-down, so the
  streaming box follows its **tail** (the newest line stays in sight) and
  `applyToolArgs` puts the whole file back at `scrollTop = 0` the moment the args
  complete — the same swap the «Tool output boxes» note measures. A card whose
  args never completed (an interrupted write) keeps the partial prose rather than
  the partial JSON, which is the honest version of the same fact.
  The caption is remembered on the card (`el.__lbl = { kind, timeoutSec }`)
  because that is what lets a language swap re-word it without knowing the tool.
  `fmtTimeout` drops a zero tail (300s is «5m», not «5m00s»). `node
  tools/uitest.mjs --scenario shell` checks streaming, final, a non-shell tool
  (JSON kept, caption «Argumentos:») and the pt captions — and for `write` both
  halves of the same rule: while typing (real newlines, no literal `\n`, no JSON
  left, newest line in sight, «File content:» already there) and final (the whole
  file byte-identical, the box back at the top). Verified to bite: deleting the
  streaming `doc` branch prints `write typing : "" — 1 lines, literal \n left?
  true, JSON left? true` and turns the scenario red. The ⋯ copy of a `write` card
  speaks the same caption (`lbl_content`, not `args_label`) — two wordings for one
  box is how «Conteúdo» and «argumentos» end up side by side in one session.
- **A scalar-only tool is a labelled list, not JSON** (asked 2025-11-25: «o read,
  em vez de mostrar o input em json, pode mostrar em lista?», and reported again
  2025-11-26 from a phone screenshot: «não era suposto o read não mostrar o json mas
  sim os argumentos em bullets?» — the card said ✓ while its box still held
  `{"path": "…"}`, because the *finished* path had become a list and the **streaming**
  writer had not). `FIELD_ARGS` maps a tool to its rows in reading order —
  `read: [path, offset, limit]` — and the table is the whole feature: one line per tool.
  **Both doors paint it**: `applyToolArgs` (complete args) and `paintFieldsDraft`
  (the `toolcall_delta` branch), which walks the half-typed fragment with
  `fragFields` (top-level keys + where each value starts, strings skipped through
  `scanJsonString`, an unterminated string ends the walk) so the rows arrive **as the
  values do** — one row, then two, then three — and `redrawFieldsDraft` is the
  language-swap door (`el.__draftFields = {name, raw}` while typing, deleted by
  `applyToolArgs` when the real args land). `rowsText` is the one row-shape door
  (dot + aligned column), used by both. The shape was **verified against pi's own
  session files, not guessed** (`bash` = command/timeout, `write` = path/content,
  `edit` = path/edits, `read` = path/offset/limit and nothing else), and a tool that
  is NOT in the table keeps its JSON on purpose — an unknown shape deserves the honest
  dump, not a guess at what its fields mean. Same guard in the other direction:
  `fieldLines` returns null (JSON fallback) if the args carry **any key the table does
  not know**, so a future `read {fast:true}` cannot quietly lose an argument just
  because the pretty list has no row for it.
  * **The rows are TEXT in the monospace box, not markup**, and the marker is the
    floating dot `• ` (`FIELD_DOT`) — never `-`: a hyphen sits on the baseline, the
    disc floats, and a markdown list in this app already draws a disc. Building them
    as elements would break the round trip the ⋯ copy, the line stats and `markMore`
    all rely on (`textContent` of block children concatenates with no newlines at all).
  * **One column**: the padding is real spaces (`padEnd`), so the values start at the
    same character on screen *and* in the copied text. `w` is derived from the widest
    **label** in the language being painted — the first version padded `r[1]` (the
    value) instead of `r[0]` (the key) and every row came out with a single space and
    no column at all; the guard prints the rows, which is what caught it.
  * **The words are chrome we draw, the values are pi's**: `fld_*` keys translate, a
    path and a number never do. Nothing here rides `data-lbl` (the box is one text
    node), so the swap handler re-derives it — `if (e.__fields) refields(el)` next to
    the existing `__lbl` caption loop — and `refields` hands the box back the
    `scrollTop` it had, because a language swap is chrome moving, not the reader
    scrolling. `el.__fields` is set only when rows were actually painted, and deleted
    when a card falls back to JSON, so a swap can never re-paint rows onto a card that
    shows something else.
  * It is lazy like every other history body: a closed `read` card paints **zero**
    rows, they arrive with `materialize`.
  `--scenario shell` drives it both ways (`read` → 3 dot rows, aligned, no `{`, values
  intact; `grep` → JSON kept) through the real lazy producer, **and drives the live
  one fragment at a time** (1 row after the path, 2 after the offset, 3 after the limit;
  no `{` and no `"` anywhere; the caption already there with the first row; a pt swap
  mid-typing moves «Ficheiro/Linhas» while `/home/ze/a.txt`, `1500` and `30` stay
  byte-identical). Three mutations turn it red: the streaming branch removed (the
  photographed JSON comes back — `1 row, dots 0, JSON true`), the unknown-argument
  guard removed (a `{"path": …, "fast": true}` fragment loses `fast` — an argument
  may never vanish quietly just because the table has no row for it), and the swap
  re-derivation removed (the half-typed rows stay English).
  It reads the rows again after a pt swap («Ficheiro:», «Linhas:», values byte-identical) and after the swap
  back, and prints them so the column can be eyeballed:
  `• Ficheiro: a.txt / • Offset:   1500 / • Linhas:   30`. Verified to bite twice:
  dropping the swap re-derivation leaves the pt rows in English, and deleting the rows
  prints `read rows : 5 rows, dots 0 … JSON left? true` — both turn it red.
- **A live `edit` is shown as its two blocks, not as the JSON around it** (reported:
  «no edit, ao editar fica bem, mas enquanto edita ele escreve o json; dá para ir
  mostrando já formatado?»). pi's edit tools take `{ path, edits: [{ oldText, newText }] }`;
  the finished card is a real jsdiff (`renderEditDiff`, and that part was already right),
  but while the model types there is **no array to diff** and the raw fragment was going
  straight into the box — the user watched `{"path": "a.js", "edits": [{"oldText": "…`
  with every newline as a literal `\n`.
  * `partialEdits(raw)` **walks** the array (it is not a key lookup): one entry per object
    the fragment has reached, each carrying the text of `oldText`/`newText` as far as it
    goes, braces closed or not — the object being typed is the last entry. The one door it
    reads through is `scanJsonString(raw, i)` (value / where the scan stopped / whether the
    closing quote was seen), which is also what `partialString` is built on now — one
    unescape machine for the command, the file, the path and both edit blocks, so a rule
    like «stop on a half escape instead of guessing» cannot exist in one place and be
    missing in another. A key inside an entry that is not `oldText`/`newText` stops the
    walk for that entry rather than inventing anything.
  * The box reads `• Ficheiro: a.txt / • Antigo: / <text> / • Novo: / <text>` — text in the
    monospace box again (`textContent` intact for the ⋯ copy, the stats and `markMore`),
    the dot for the same reason as the rows above. **No diff colours while it types:**
    nothing is complete enough to diff, and a diff of a half-typed block would re-classify
    its chunks on every frame and move red/green under the reader. The colour arrives with
    the diff, at `toolcall_end` — same as before, and the box is really replaced
    (`.targs` → `.tdiff`), so `applyToolArgs` drops `__draftRaw` on the way: the diff owns
    the box now and a later language swap must not draft over it.
  * A caption is shown only once there is something under it, and the «Edição {n}:» row
    appears only when a **second** edit has started — the total is unknown while the array
    grows, and a number on the only edit is noise. `paintEditDraft` is the one writer (a
    live delta and a swap both land there); `redrawEditDraft` keeps the box's own
    `scrollTop`, because a swap is chrome moving, not the reader scrolling.
  * `--scenario shell` drives a whole edit call fragment by fragment and prints the box in
    both languages — `• File: a.txt / • Old: / alpha / beta / • New: / ALPHA / beta` →
    `• Ficheiro: / • Antigo: / • Novo:` with the two blocks byte-identical — then asserts
    the final swap (`.tdiff` in, `.targs` gone, draft cleared, `−`/`+` present). Verified
    to bite both ways: with the live branch off it prints the photographed complaint
    (`{"path": "a.txt", "edits": [{"oldText": "alpha\nbeta"…`, JSON left? true) and with the
    swap door removed the pt captions stay English.
- **The «cut off here» cue is a sibling overlay, never part of the scroller** — the
  jump list uses the same machinery (a `.navscroll` wrapper with two `.tfade`
  siblings, driven by the same `markMore()`) — and
  it is symmetric: a `.tfade` at the bottom when lines live below (`.more`) and a
  `.tfade.up` at the top when lines live above (`.moretop`, i.e. `scrollTop > 0.5`
  — the gate is open on purpose, the ramp below is what hides it near the edge) —
  both flags set by `markMore()`, and **the cue fades out instead of snapping
  off**: `markMore()` writes `--fadeb`/`--fadet` (0..1) on the wrapper, the
  overlays use `opacity: var(--fadeb, 1)`, so over the last fade-height of scroll
  (`fadeRamp()` reads the overlay's own computed height — do not hardcode 1.8em a
  second time) the cue dissolves in step with the last line sliding in. The
  classes therefore gate at `> 0.5` px, not `> 6` px: with a 6px cut-off the
  opacity at the switch was already ~0.3 and the disappearance read as a flicker
  on touch, where a flung list stops at an exact pixel. The `sep` scenario prints
  the opacity at four positions (1 → 1 → 0.46 → 0) and samples the *same* 8px
  strip at the box's bottom edge in two states (144 bright px with a full cue vs
  1078 with a half-dissolved one). The bottom rule must be
  `.tbox.more .tfade:not(.up)`: the top overlay also carries `.tfade`, so a plain
  `.tfade` selector turns it on whenever the *bottom* cue is on and it can never
  switch off (that is exactly what the user reported). The `sep` scenario now
  asserts, for each scroll position, that the painted overlays match the flags,
  and that a card rendered from a reload (closed, then opened by hand) shows the
  bottom cue only — its box starts at `scrollTop = 0`, so there is nothing above
  it to hide. Each
  box lives in a `.tbox` wrapper (`position: relative`) that holds the scrolling
  `<pre>` **and** an `<i class="tfade">` overlay pinned to the wrapper's bottom;
  `markMore()` sets `.more` on the wrapper. Two designs failed and are banned: a
  `position: sticky` `::after` (with a negative margin) *inside* the scroller, and
  a `mask-image` on the scroller or on the wrapper — both make Chromium lose the
  scroller's clip and the overflowing lines get painted **outside** the box, as a
  ghost line under its bottom edge (seen on Android Chrome with the sticky
  version, reproduced on desktop with the mask). A coloured overlay also must not
  cover the `edit` diff (its lines carry their own red/green backgrounds), hence
  `.tbox:has(.tdiff) .tfade { display: none }` — the diff's cue is its cut line
  and its own scrollbar. The `sep` scenario enforces both halves: no
  mask/filter/transform on the scroller and the overlay is an absolute sibling,
  and it decodes the pixels of the 13px strip under the box in two states (live,
  and reloaded-then-opened-by-hand) requiring **zero** bright pixels. It also
  checks the three scroll positions (top: bottom cue only; middle: both; end: top
  cue only) and that the 8px under the top overlay are dimmer than the 8px 40px
  lower (measured: 0 vs 1114 bright pixels). The reload half now asserts the lazy
  truth first: while closed that card has **0 boxes, 0 nodes in `.dbody` and 0
  cues** — there is no structure to leak from — and the structure (plus `more`
  without `moretop`) only exists after the hand roll that `materialize`es it.
- **Tool boxes are gated by content, and inset by margin**: a `.targs`/`.tres`
  that has nothing in it is not painted at all (an empty tinted strip read as a
  broken bubble). The gates `.hasargs` / `.hasres` are set in `markMore()` — the
  one place every box writer passes — and they also hide the captions (`.insep`,
  `.outsep`): a caption with nothing under it is noise. `setCaption()` renders the
  caption from `el.__lbl`, so a language swap and a box that becomes empty re-derive
  the same string. The 12px side inset of the boxes is a **margin**, not padding:
  every other `.dbody` child is inset by its own padding, but a box needs a small
  inner padding for its text, and padding would move the text away from its own
  accent bar. Horizontal margins cannot affect the roll (`slideBody` animates
  height), so the exception is safe there. `node tools/uitest.mjs --scenario sep`
  checks: a card whose tool has not produced anything paints **zero** boxes,
  command-only paints one, the result adds the divider (gap 43px), clearing the
  result hides both again, and the inset is 12px on each side.
- **The result is introduced, not stacked**: between the args box and the result
  box sits `.outsep` — a hairline plus the `result_label` word («Resultado:») —
  so the command and its output stop being neighbours. It is `display:none` until
  the result box has content: the class `.hasres` on the card is toggled inside
  `markMore()`, because *every* writer of an output box ends up there (live
  stream, final result, history) — history results ride the same rule,
  landing in the card of their call (see the merge note below).
  `node tools/uitest.mjs --scenario sep` checks the divider, the gap it creates
  (4px → 49px) and that both boxes are actually painted with their own accent.
- **Touch targets and the ⋯ menu**: the kebab toggles on `pointerdown`, not on
  `click` — on touch the click is generated ~300ms after the finger, and if the
  feed scrolled in between it lands on whatever is under the old point now
  (usually the header, so the *bubble* toggled and the menu never appeared: it
  read as "the ⋯ opens only when it feels like it"). The click handler stays for
  keyboard activation and swallows the one click that a press already served —
  **through `pressAction(el, fn)`, the shared helper** (also used by the header's
  bulk glyph), which swallows that click with a one-shot capture listener instead of
  the old boolean + 400ms window: on a busy page the compatibility click can arrive
  later than 400ms, the window expires, and the click fires the action a second time
  (see the bulk-glyph note above — measured, and it looked like a dead button).
  The glyph box is only 26x20px, so `@media (hover: none)` adds an invisible
  `::before` halo (−16/−18px) — the target, not the artwork, and `.kmenu button`
  gets `min-height: 44px` there. The `sep` scenario emulates `hover: none` +
  `pointer: coarse` and dispatches real `Input.dispatchTouchEvent` taps: glyph →
  menu opens and the bubble does NOT toggle; 12px outside the glyph (the halo) →
  same; the header label → the bubble toggles and no menu. It also fails the
  scenario on any `window.onerror`: a `ReferenceError` in the kebab's copy
  options (`e.__lbl` instead of `el.__lbl`) made `show()` abort before adding
  `.show`, so the button looked alive and did nothing on most bubbles — `node
  --check` cannot see that class of bug, only a run can.
- **Scrollbars are declared twice, on purpose**: the standard
  `scrollbar-width/-color` (Chromium ≥121, Firefox) AND the
  `::-webkit-scrollbar` pseudo-elements (older Chromium). Where the standard
  applies, Chromium ignores the pseudo-elements — they never double up, but
  deleting either half silently unstyles half the audience. Scrollers that
  hide their bar (`#lbTrack`) use the id-scoped rules, which win over the
  universal one.
- **One focus hint for every control**: `input:focus, select:focus,
  textarea:focus, button:focus-visible { outline: none; border-color:
  var(--thumb-hi) }` — the border the control already has, SAME thickness, one
  step lighter (`--border` → `--thumb-hi`, measured x1.80 luminance: 1px at
  1.30:1 becomes 1px at 2.32:1 against the page band). `#field:focus-within`
  repeats the same token so the composer matches the sidebar. A `box-shadow` ring
  to make it 2px of ink was built, measured (2px at 3.25:1) and **removed on
  request**: the thickness was not justified — do not re-add it, retune the colour
  instead if the step ever reads too faint (`--muted` is the next stop). Because
  `button.primary` (0,2,0) and `#sendBtn.amber/.danger` out-specify the focus rule,
  filled buttons need the hint written out
  (`button.primary:focus-visible, #sendBtn:focus-visible`), or a Tab landing on
  «New session here» or on the send icon would paint nothing at all. `:focus` for
  the boxes you type into (the hint must hold for a mouse click too) but
  `:focus-visible` for buttons, so a click does not leave a hint behind. The
  `transition` lives on the base `input, textarea, button, select` rule, not inside
  `:focus` — inside, only the wake-up animates and the fade-out snaps. Two traps: a
  **fatter border-width** is banned (it shifts the label a pixel the moment the caret
  lands, and the scenario compares the box before/after focus), and
  `getComputedStyle` read in the same task as `focus()` returns the transition's
  FIRST frame (the old colour) — wait ~250ms before asserting. `:focus` does not
  match at all while the *document* is unfocused: a headless page that never got a
  real `Input.dispatchMouseEvent` reports `activeElement` set and `input:focus`
  false, which is how this read like a dead rule. The composer's textarea keeps
  `outline: none; box-shadow: none` while focused — the FRAME wears the hint, never
  twice.
- **The sidebar checkboxes are drawn, not native**: the OS box is white with an
  OS-blue tick — a chip of another palette in a dark page. `.opt input[type=
  checkbox] { appearance: none }` plus `width/height: 18px` and the page's own
  tokens; the fill is `--panel2` and **never changes** when checked, the edge
  steps `--border → --muted`, and the tick is one CSS elbow (a 4x9 box with
  right+bottom borders, `rotate(45deg)`, `#fff`) — no image, no emoji, nothing
  inherited from the OS. Measured: a white tick on that fill is 15.9:1 and the
  checked hairline 4.2:1, while a tick painted in the edge's own neutral (the
  first attempt) was 2.1:1 and read as an empty box — the tick must be the one
  bright thing in the box. Two traps: do NOT declare `border` in the base rule (it
  out-specifies the focus rule and the focus hint silently disappears from the box —
  the generic control rule already gives it `1px solid var(--border)`), and
  `:checked` must come AFTER `:hover/:focus` (same specificity, so order decides:
  a checked box that is also focused keeps its checked edge and grows the ring
  instead). `appearance: none` sizes nothing by itself, only width/height do. The
  scenario compares the box against the live palette (panel2 + resting border off,
  a neutral — never the accent — hairline and a white tick on) instead of hardcoded
  triples, and asserts the box is 18px in both states.
- **The composer is a wiring harness, not just a textarea**: `#composer`
  holds `#acBox` (the `/command` popup, absolutely positioned, opens ABOVE the
  composer, aligned to the field's edges by the composer's own 12px padding), the
  framed `#field`, the file input, and `#fabBottom` anchored to the composer's top
  edge (`bottom: 100%`). The pending-chip row (`#attachBox`, shown only while
  images wait) is a sibling of #composer, between #chat and it. A composer
  relayout must keep: the iOS 16px font rule (zoom landmine below), the chip row
  between #chat and the composer, the acBox popup, the FAB anchor, and the
  send-button state machine (idle/send/steer/stop/disabled).
- **The input's height is measured in LINES, never in pixels**: the CSS carries
  `line-height: 1.5` plus `--grow-min-lines` / `--grow-max-lines` (3 on the phone
  tier, 3 on a short window, 6 wide) and `--grow-pad` (8px phone, 9px wide), and
  `autoGrow()` sets `height = lines x line-height + padding`. An EMPTY field takes
  `--grow-min-lines`, never the placeholder's wrapped lines: measuring
  `scrollHeight` of an empty box counted the two-line hint and opened a tall empty
  field. `--grow-pad` is load-bearing for the centring — ONE line plus twice the
  padding must land on the 40px button circle (22.5 + 18 = 40.5 wide, 24 + 16 = 40
  on the phone), because the row is `flex-end` and any slack there parks ABOVE the
  text, which reads as «muito espaço em baixo». Two pixel-era bugs are what this
  replaced: a px cap (160px with a 22.5px line = 7.1 lines, so half a line sat
  visible and scrolled) and the phone's `min-height: 70px` (an empty third line
  under a two-line draft). Since the hint can no longer size the box, each
  placeholder is ONE line that only LABELS the box (`Insira o prompt` / `Type your
  prompt` — the Enter chord is a sidebar option, not a placeholder lesson; see the
  i18n notes below) and the full
  sentence lives in the input's `title`/`aria-label` (`input_hint` /
  `input_hint_send`): `setHintKeys()` swaps the placeholder key AND the title key
  with the Enter-mode select so they never disagree, and `data-i18n-tt`
  re-translates the title on a language swap. `node tools/uitest.mjs --scenario
  composer` measures the box in line units at both tiers (empty/1/2/3 lines =>
  exactly 1/1/2/3, off-centre error ≤ 2px) and fails when the placeholder stops
  fitting the single line it is shown in.
- **The composer field is ONE frame, two pinned icons, and a text column that
  stays honest**: `#field` (`display: flex; align-items: flex-end`, 4px padding,
  its own border/radius/background) visually holds `#attachBtn`, the auto-growing
  `#input` and `#sendBtn`. The buttons are 40px circles in the flex row, pinned to
  its bottom, so as the textarea grows upward they stay on its **last line** — that
  is all `align-items: flex-end` does. **Banned**: absolutely positioning a button
  over the textarea (or padding the textarea to dodge it) — the text column must
  stay a real flex column *between* them: that is what keeps the last typed line
  clear of both buttons and puts the textarea's own scrollbar to the LEFT of the
  send icon (the WhatsApp arrangement the user asked for — the frame only *looks*
  wider than the textarea; the text area is what it always was, now wider, since
  the words left the send button). The textarea therefore carries
  `border: 0; background: none`; the frame is the only border and it carries the
  focus hint: `#field:focus-within { border-color: var(--thumb-hi) }` — the same
  1px hairline, one step lighter (measured 1px of rgb(75,85,104) instead of 1px of
  rgb(42,47,58); luminance x1.80, 2.32:1 against the composer band). `--thumb-hi` is deliberately the scrollbar thumb's
  hover colour: the lightest neutral of the palette, same hue family as
  `--border`. Do NOT reach for `--accent` (tried and rejected as «demasiado
  azul») nor for white, and never thicken with `border-width` — that moves the
  text a pixel the moment the caret lands, which the scenario forbids (it asserts
  the frame's box is byte-identical across focus). Those two rules are a PAIR:
  Chromium's native ring on a focused textarea is a WHITE rounded rect around the
  text column, so inside the frame it showed up as a stray white margin hugging
  the box (`#composer textarea:focus { outline: none }` is what removes it) —
  dropping the outline without lightening and thickening the frame would leave
  keyboard focus with no indicator at all (the opposite complaint: «demasiado
  discreet» when only the thickness grew). `#sendBtn` is **icon-only**: `data-state`
  (`send`/`steer`/`stop`) picks BOTH the colour class and which inline glyph shows
  (`.ic-send`/`.ic-steer`/`.ic-stop`; the viewBox must leave room for the round
  caps — the plane started as `1 1 22 22` and its ink touched the box edge at
  120px, so it is `0.5 0.5 23 23`: run the zoomed pixel test, the outer ring must
  be clean). The words live only as `title` + `aria-label`, baked by
  `updateSendBtn()` from `send`/`steer_btn`/`interrupt_btn` — those keys lost their
  🧭/⏹ emoji, because an aria-label is read aloud. That tooltip is baked at use
  time, so `langSel.onchange` must call `updateSendBtn()` (it sits next to
  `updateAttachUI()`), and `#sendBtn` must NOT carry `data-i18n`:
  `applyI18nStatic()` would paste text into the button and wipe the icons. The
  generic `button.amber`/`button.danger` rules are *text* colour rules, so a glyph
  button needs the filled-circle overrides (`#sendBtn.amber`, `#sendBtn.danger`) or
  an amber glyph sits invisibly on amber. On touch both buttons grow their TARGET
  only (the invisible `::before` halo, the kebab's trick), so the frame measures
  the same everywhere. `autoGrow()` no longer sizes the send button (fixed circles
  do not track the input). `node tools/uitest.mjs --scenario composer` drives it:
  both buttons inside the frame and hugging its bottom while the field grows
  (80px → 106px) with zero overlap of the text column, the three states'
  glyph/class/tooltip triples, the tooltip following a language swap, the `/`
  popup staying flush with the field edges, and the chat → attachBox → composer
  order.
- **Human scrolls glide, programmatic ones jump — and human scrolls that
  move AWAY from the bottom must disarm the pin first.** The FABs use
  `scrollTo(..., behavior:'smooth')`, never `forceScroll` (a teleport past
  everything the reader was glancing at reads as a glitch); jumping to an
  older turn is an *upward* move in disguise, so `stickBottom=false` before
  the animation or the `ResizeObserver`/`smartScroll` yank the reader back
  down as soon as content grows. Arrival scrolls (message deltas,
  `scrollIntoView`, rolls) stay instant on purpose.
- **Never splice `app.css` (or any file) by python line indices**: that is how
  three box rules (`background/padding/radius/font`, and the blue args / green
  result / neutral diff left accents) silently vanished — the replacement span
  swallowed the rules that sat between the two anchors. Use the edit tool with a
  short exact anchor, and let the harness catch what you removed. The same accident exists
  for a plain `str.replace`: replacing **inside a CSS comment** can leave a dangling `*/`, so
  the prose that followed became declarations and every declaration after it in that rule was
  dead — while `awk` brace counting still balanced (the scenario stayed green because the dead
  declarations were the ones I had just added). Cheap checks before declaring CSS safe: the
  `/*` and `*/` counts, and a one-pass scanner that ends with depth 0 and not inside a comment;
  then read the rule you touched.
- **History paints a body only when a bubble is first opened — and a batch
  scrolls once.** Measured with a throwaway CDP probe over a synthetic 200-turn
  session (800 bubbles, real-sized bash outputs); the redraw of that history cost
  **13.4s** and put **1.21M chars** in the DOM. After both changes: **1.13s** and
  **193k chars** at first paint (the rest arrives, 0.8s in total, only for the
  bubbles you open). Two independent causes, both fixed:
  * **Lazy bodies.** A collapsed history bubble shows its summary and nothing
    else, so painting its body is work nobody sees: **90%** of that redraw's text
    (1.08M of 1.21M chars) lived inside a CLOSED body and *all* collapsible
    bubbles were closed at paint. `renderMessage` builds the card with `args=null`
    and hangs the data on the element (`__lazy = {name,args,result}`, or
    `{kind:'thinking',text}` for reasoning); **`materialize(el)`** is the one door
    that paints it — **once**, and the body is kept afterwards: closes come from
    the automatic machinery (`toolWatcher`, the turn-end sweep), not from the
    reader losing interest, so re-rendering inside the next click would jank the
    roll and reset the box's own scroll pin (measured: `scrollTop 40` survives a
    close+open, and `applyToolArgs`/`histResult` are called **0** extra times).
    Releasing on close is the wrong trigger; an eviction, if memory ever demands
    one, is by count inside `materialize`.
    A closed history bubble carries **no body structure at all** — not an empty
    one: `bodySkeleton()` is the single source of the two boxes, the two captions
    and the four cut-off cues, written by the live path at creation and by
    `materialize` at the first open (`addThinkingMd` does the same with its
    `.md`). Measured on the same fixture with **three alternating rounds each**
    (one noisy single sample had claimed 3.3× — an order effect, it was a lie):
    **2000 fewer elements and 69 KB less HTML**, the **same** time (median 1146ms
    vs 1151ms), and byte-identical geometry (200/200 closed cards at 37px,
    `scrollHeight` 143 539px both). So the skeleton is a **footprint** win, not a
    speed one — say so when it comes up. Consequence: every read of `.targs`,
    `.tres`, `.insep`, `.outsep` or `.md` must survive its own absence (in the
    app they are already `querySelector` + guard; in the scenarios a bare
    `.textContent` on a closed card throws), and `histResult` stores
    `__fullResult` and returns when there is no box to paint.
    What must not break: the **summary carries `toolLabel`** (a closed card's only
    words — name + the command's first line / the file it touched; the live path
    always did this, the history path had not); the ⋯ answers from the **data**
    (`__fullResult` set eagerly, `__entry.args`, and the copy falls back to
    `args.command` / `JSON.stringify(args)` when the box was never painted);
    `adoptResult` on a lazy card only stores the text (it stays lazy), on a painted
    one it paints; and everything that **opens** a bubble must materialize
    **before measuring** — the summary-click listener (before `slideBody`, which
    animates to the body's natural height), `el.__openAuto()` (tool card and
    `addThinkingMd`) and `syncLiveTail`.
  * **One scroll per batch.** The 13.4s were *not* mostly painting: `smartScroll()`
    reads `chat.scrollHeight` and writes `scrollTop`, so every call forces a layout
    of the whole list, and a redraw asks ~800 times — stubbing it took a lazy
    render from **9.5s to 1.2s**. `batchScroll(fn)` raises `scrollDeferred`,
    `smartScroll()` is silent while it is set, and the batch lands the pin once.
    The owners are `sessionReady`'s redraw and each frame of `insertOlder` (the
    pager pays the same tax per chunk). Pin behaviour is unchanged (`pageGap 0`,
    `stickBottom true` after a batched redraw). Do not «simplify» `smartScroll()`
    back into a per-bubble call.
  `node tools/uitest.mjs --scenario lazy` guards it: nothing painted while closed
  (args/results/reasoning all absent, closed `.dbody`s with **0 children** and < 2%
  of the painted text), the first open rebuilding the 2 boxes and 4 cut-off cues,
  every closed summary naming its run, the full text kept for the ⋯ of a
  never-opened card (300-line output, zero paint), the open painting command +
  caption + result with the roll landing on a 310px body, close+open re-rendering
  nothing, and a late result keeping a lazy card lazy while repainting a painted
  one. `merge`, `real`, `shell` and `sep` now assert **data first, paint after
  opening** (a closed history card paints no caption and no cut-off cue).
- **Tool output boxes are windows, not balloons**: `.targs`, `.tres` and
  `.tdiff` are capped (`max-height: min(17em, 42vh)`) and scroll on their own.
  Uncapped they stretch a bubble for thousands of px: measured in the CDP
  harness, the `write` swap (streamed args JSON → the real file body) moved the
  page bottom **2070px** away in one frame and stranded the reader mid-file,
  and a 70-line `bash` stream grew the page to 6274px where it now stays at
  1726. `setOut()` writes the text and, while the tool runs, follows the box's
  own newest line; each box carries its own pin (`__stick`) with the same
  disarm/re-arm rules as the page, and `overscroll-behavior: contain` in the
  CSS is what stops a flick inside the box from scrolling the page and killing
  the page pin (drop it and the page's scroll handler reads that as «user went
  up»). Programmatic follows only ever move *down*, so the direction test in
  the box's scroll handler is enough — but a *shrink* (streamed tail replaced
  by a shorter final result) clamps scrollTop by itself and must not disarm
  (that is what `__lastSH` is for). `toolcall_end` (the swap) and `toolDone`
  call `smartScroll()`; a write/read body starts at `scrollTop = 0` because it
  is a document, not a terminal.
- **Streaming results show the TAIL**: pi's `partialResult` is "the latest
  partial result the tool supplied", and for bash that is a sliding window —
  slicing its head (the old `slice(0, 4000)`) made the visible text shift and
  the top vanish character by character, which is what the user saw. Finished
  results keep head + tail (`fullClip`, `OUT_CAP`) with an explicit
  «⋯ N earlier lines omitted» line, and the whole text lives in
  `el.__fullResult` so the ⋯ copy and the line stats never see the cap
  (verified: 18 062 chars rendered, 97 897 copied, stats «9000 lines»). A
  result that arrives from history is shown from the top — nobody is following
  its tail any more.
- Sticky bubble headers (`.who` / `details > summary`) follow the plate/panel
  design described in the landmines section below. Browsers disagree about
  IntersectionObserver vs `position:sticky` — do NOT re-add sentinel/IO
  logic for stickiness detection.

## Adding a language (i18n)

All strings live in one `I18N` object in `app.js`, one sub-object per language,
keyed by the short code (`en`, `pt`). Adding a language is two edits:

1. copy the whole `en` block and translate the **values** — keys and `{braces}`
   stay byte-identical;
2. add `['xx', 'Endonym']` to `LANGS` (the picker is built from that array;
   use the language's own name — «Português», not «Portuguese»).

Nothing else: the `<select>` refills itself, the choice persists in
`localStorage('webpi:lang')`, and an unknown code falls back to English.

- `T(key, vars)` looks in the current language, then in `en` (the reference
  dictionary every other one is copied from — English is the default language
  here), then returns the key itself — a typo therefore *shows the key on
  screen*. Loud on purpose; do not paper over it with a silent default.
- `PL(base, n, vars)` picks `base_s` / `base_p` (and hands `vars` to `T`, so a
  counted phrase can carry `{n}`), so every countable noun needs both
  forms. If a language needs more than «one / other», extend `PL`, never inline
  conditionals at the call sites.
- Static chrome is translated by attributes in `index.html`: `data-i18n`
  (textContent), `data-i18n-ph` (placeholder), `data-i18n-tt` (title **and**
  aria-label). `applyI18nStatic()` re-applies them on every switch.
- Strings baked at use time (session-row tooltips, the status line, the gallery
  button, the 📎/chip tooltips, a tool card's «Resultado:» rule) do not follow
  attributes, so a new one must also be re-rendered by
  the `langSel.onchange` handler (`updateStatus(...LAST_ST)`, `renderSessions()`,
  `updateAttachUI()`, `relabelChat()`;
  `updateGalleryBtn()` already runs inside `applyI18nStatic`). Otherwise it
  keeps speaking the old language until the page is reloaded.
- **Labels we draw inside the chat follow the language too** — the bug this rule
  covers was «Raciocínio»/«Utilizador» staying English until a reload. The rule is
  mechanical: anything written by a *label* call gets `putLbl(el, key, vars,
  lower, suffix)`, which stamps `data-lbl` on the node and remembers the vars, and
  `relabelChat()` (called from `langSel.onchange`) rewrites every `#chat
  [data-lbl]` in place. `putLblN(el, base, n)` is the same for a countable noun —
  the plural is re-derived from the **count**, never from the language the line was
  born in (so «12 linhas» and «1 linha» are both right after a swap). Covered that
  way: the `.who` header of a user/steered bubble (pass the key as the extra
  argument of `addMsg`/`addMsgMd`, not the translated text), the 💭 summary of a
  reasoning bubble (a `<span class="tlbl">`, `lower: true` keeps the old
  `.toLowerCase()`), the ⋯/«resultado» card title (`lbl_result`, `lower: true` — a
  real tool's *name* carries no key and never changes), the `.tstat` word
  (`a executar…`, `✗ erro`, `interrompida`, `✓`) written through `setStat({key,
  vars, tail})` — **numbers are a sibling span**, never concatenated into the word,
  because the 1s running ticker rewrites only `el.__statTail` and a concatenated
  string would be relabelled into dust; extra line counts go through
  `addStatCount`, the ✂️ divider through two labelled spans, the busy line's
  «a processar / a ler / em cache» through labelled spans, and `.outsep` via the
  `suffix: ':'` argument (the hand-written `.outsep` and `[data-interrupted]`
  loops in the switch handler are gone — `relabelChat()` owns them).
- **Case is part of a label, not of the language.** Chrome we draw *as a control*
  (a button, a link, a section head) starts with a capital letter, like every other
  button here — «↻ Tentar de novo», «🗜 Compactar», «Parar pi». Lowercase is
  reserved for words that sit inside a sentence we draw (`lower: true`: the 💭
  summary, a card's «resultado», the stat word). `node tools/uitest.mjs --scenario
  net` checks the offline retry button against that rule, because a lowercase
  button label is the kind of slip no one notices until it is next to the others.
- Deliberately **not** re-translated: the words **pi** wrote. Message text, tool
  output, diffs, tool names, and the path/command fragment a tool header shows
  keep the language they were born in — rewriting history mid-session reads as a
  bug (the `lang` scenario asserts those strings are byte-identical across a
  swap). The one leftover inside a code box is the «⋯ N linhas anteriores
  omitidas» line of a capped result: it sits in the clipped text, so it re-derives
  on the next render rather than in place.
- pi's **jargon is not exempt**: a label we draw is chrome, not pi's text.
  `who_user_steer` shipped as «utilizador · steer» — an English word inside a
  Portuguese sentence — and the bubble header of a steered turn said it in every
  language. It is now «utilizador · redirecionamento» (the noun of `steer_btn`).
  The `lang` scenario prints the label in both languages and fails if the bare
  word `steer` survives in a non-English value.
  The **opposite** case is equally deliberate: «prompt» stays untranslated in the
  Portuguese `input_placeholder` («Insira o prompt»). That rule bites when the
  jargon has a plain equivalent (steer → redirecionar); «prompt» has none in
  Portuguese, and it is the word the user types *into* that box — translating it
  to «pedido»/«instrução» would rename a term the user already uses. Do not
  «fix» it.
- The composer placeholder **labels** the box and is never a keyboard lesson: how
  Enter behaves is an explicit option in the sidebar, so repeating it there is
  noise, and a placeholder that wraps can no longer grow the field (it gets cut
  mid-word). «Insira o prompt» / «Type your prompt» measure 117px / 135px against
  190px of column at the tightest real viewport (320px, 16px mobile font); the
  `composer` scenario fails if the string stops fitting that single line, so a
  longer translation must be checked there before it ships.
- The emoji flags in the language picker are a **deliberate** trade-off, not an
  oversight: a flag is a *pair* of regional indicators, so Android/macOS draw a
  picture where Windows draws the country letters («GB»/«PT») — readable, just
  not identical everywhere. Do not «fix» it by deleting them. What is banned is
  anything else that is not a single codepoint (ZWJ sequences really do break).
  A flag that must be a picture on every platform is an *image*: a vendored SVG
  next to the `<select>` — an `<option>` cannot hold an image and
  `background-image` on options is ignored by Chrome and Firefox.

Check it with `node tools/check_i18n.mjs` (key parity, placeholder parity,
`_s`/`_p` pairs, dead keys; exits non-zero). The run check is `node
tools/uitest.mjs --scenario lang`: it builds bubbles with the real producers
(user, reasoning, running/error/interrupted tool cards, the ✂️ divider, the busy
line), switches the language and fails on any label left in the old language, any
raw key on screen, or any word of pi's that moved. Then switch language in the
sidebar and eyeball the tooltips (⋯ on a session row, ⋯ on a tool card), the
empty-state line and the gallery button — those are the ones that were ever
missed.

## Testing

- **Two scenarios were red only in `--scenario all`, and that was not a new bug** (measured
  2025-11-22, both with the current code AND with an older `app.js` restored from before this
  session's work — so neither was a regression from it): `order` and `net` were green alone
  and red in sequence. `order` finished with a chat holding only the frontier marker
  (`segments: []`) although its events had run — the shape of an in-flight
  `fullResync()`/`sessionReady()` from an earlier scenario wiping the page *during* the
  fixture (the harness guards a page **reload** landing mid-scenario with `pageReady`, but not
  an in-page redraw; `pi_idle` answers `get_messages` with nothing, so the wipe leaves only
  `chatTop`); setting `chatDrawn = true` in the fixture changed nothing, which is how the
  first guess — parked live bubbles — was ruled out without a guess. `net`'s single false flag
  was `okChurn`, and its own numbers named the mechanism: `notesLast 2` (want 1) — the step
  counts notice lines in the **whole chat**, so a fading moment-line an earlier scenario left
  behind counted as its own.
  **Both are green in sequence now, twice in a row, and neither cause is fixed.** What changed
  is that `reload` and `resync` gained acts that wipe the chat and then wait for their own
  redraw to settle, so the in-flight answer that used to land *during* the next scenario's
  fixture now lands inside the scenario that asked for it. That is timing absorbed, not a rule
  repaired: renumber the scenarios, add a slow act, or let a scenario return earlier, and the
  red comes back. The debt is the rule the fold work learned, and it is the one way to fix this
  properly: **a scenario counts and cleans only what it caused, never what the page happens to
  hold** — snapshot (or `clearTempMsgs()`) before driving the step and compare deltas. Do not
  fix it by loosening an assertion (a notice-line count of `>= 1` would let the real «no
  duplicate notice» rule stop meaning anything).
- **A verdict of many conjunctions must print its flags.** The `net` verdict was 17 `&&`
  terms behind one prose line: the run said PROBLEM while every prose line above it said
  `true`. Now `netFlags` (14 named flags) is printed, and for each false one the **raw object
  the flag was computed from** (`cru : okChurn={…notesLast:2,notesUnder:3…}`) — that line is
  what turned «the net scenario is red» into a reading in one look. It prints on green runs
  too (`all flags true`), which is the point: a red run is compared against a line you have
  seen green. Do the same for any future verdict that has more than a handful of terms.
- **A fixture bigger than one act does not answer.** The `resync` scenario grew three new
  acts and went silent: everything in one `ev()` runs past the CDP evaluate timeout and comes
  back **null**, which prints as «the app lost every bubble» instead of «the probe never
  answered». One `ev()` per group of acts, each re-stubbing `postCommand` for itself — which
  is also the rule that keeps an act rewriting `get_messages` from leaking into the next
  act's measurements. Second face of the same hole: `ev(expr, true)` catches the page's own
  exception into `__err`, so a typo (`SHORTLONG()` called on an array) came back as a quiet
  wall of `undefined` until the scenario printed `__err` explicitly — any act group that can
  fail that way should print it (`(a sondagem profunda rebentou na página: …)`). And the
  backtick-in-a-comment trap fired a **third time** here: a comment inside an `ev()` template
  that wrote `cut` with backticks closed the template, and `node --check` reported «missing )
  after argument list» at the `const rsDeep = await ev(` line — a template-termination error
  dressed as a syntax error, three lines from where it actually is. Inside those snippets:
  quotes, never backticks, in comments.
- Service manager: `./webpi.sh start|stop|restart|status` (idempotent,
  safe to run twice; `webpi.ps1`/`webpi.bat` are the Windows equivalents,
  best-effort and not routinely tested). Never add a blind `pkill` variant.
- If deployed as a systemd user unit (`webpi.service.example`, `run`
  verb, `Restart=on-failure`), stop/restart with `systemctl --user`, not
  `webpi.sh stop` — the unit would resurrect the process. The detached
  self-restart recipe below applies to plain `webpi.sh start` deployments.
- Logs: `webpi.sh start` rotates `webpi.log` at startup (gzip into `old_logs/`,
  keep 10). Do not rotate from outside while the server runs — it owns the
  fd and would keep writing to the old inode.
- Quick smoke: `curl -s localhost:8730/api/status`.
- **The log is an instrument.** `server.py`
  reconfigures stdout to line buffering: the manager redirects it into a file, so
  CPython held every line in an 8 KiB block and the log had not gained a single
  server line since it was created. GET/static noise is suppressed; what gets
  logged is the link and the verbs — `sse open client=<window id> built=<load|
  tick|visible> last_event_id=… gap=`, `sse close … after=Ns events=N
  pings=N died=`, `bridge launch pid=…`, `bridge exit pid=…
  code=… after=`, `pi stderr:`, POST routes, and for the push path `turn event: type=…
  turn_open=…` on every `agent*` event (the instrument that settled «the turn ended but
  no push fired» — it showed the turn was still running), `push sent/failed`,
  `push subscribe/unsubscribe`, `push ack` (the worker's own arrival stamp): ~3
  lines per turn, keep them, they turn «não avisou» into a reading, not a guess. The client POSTs `/api/beat` every 5s
  (fire-and-forget, deliberately not through `api()`: a missed beat is not an
  offline banner) and the server logs `beat resumed after Ns of silence`;
  `/api/status` exposes `beatAge`. That gap separates the two failure worlds: a
  frozen page stops beating then resumes (a link to fix), a discarded renderer
  never beats again (nothing in `app.js` could have helped — a reload is the only
  door). So read `webpi.log` *before* theorizing about reconnection: a dead link
  with a fresh `beatAge` is a link bug, a stale `beatAge` is the page being gone.
  The `client=` id is the page's own `CLIENT_ID` (the same one the multi-window
  prompt echo uses) — over the SSH tunnel every window is `127.0.0.1`, so without
  it the log cannot tell the phone from the laptop, nor a supervisor rebuild from a
  page load. **The beat carries that id too** (`{c: CLIENT_ID}`): the server keeps
  `LAST_BEATS` per window, logs `beat resumed client=<id> after Ns`, prunes ids
  quiet for 120s, and `/api/status` exposes both `beatAge` (the freshest window)
  and `beats` (the same clock per window). A single global number made a frozen
  phone and a used laptop the same line — which is also why a push may not be
  silenced by it: one decision covering every endpoint must never trust a window
  that is not the one sleeping.
  `sse close` can lag until the next 15s ping, because a vanished peer is only
  noticed by a write that fails.
- Restarting `server.py` kills the pi child (and therefore, if you are that
  pi, yourself). Restart only when the change needs it *and* the user asked
  for it or a change (server.py edits) clearly does — never casually, because
  the in-flight reply is lost (history resumes from the last saved message).
  If you must restart from inside a pi session, detach:
  `setsid nohup bash -c 'sleep 10; ./webpi.sh restart' &`, end your reply
  *before* the sleep expires, and tell the user the session will reconnect
  itself. The browser will notice, show reconnect notices and resume the
  session automatically.
- If `tools/uitest.mjs` prints nothing and hangs, a sandbox from a crashed run is
  holding its port: it now refuses to start in that case, and kills its own
  server+chromium on any exit. Clear leftovers with
  `kill $(pgrep -f 'webpi_uitest_[A-Z]')` — the `[A-Z]` matters, since a plain
  pattern matches the shell that runs the pgrep too (it kills your own command).
- i18n changes: `node tools/check_i18n.mjs` (see "Adding a language").
- Scroll/layout changes: `node tools/uitest.mjs --shots` builds a throwaway
  sandbox (copies server.py + static/ to /tmp, `pi_bin` = `tools/pi_idle.py`, a
  near-mute stand-in — it DOES answer `get_messages` with an empty list, on
  purpose: an unanswered command arms postCommand's timeout → retry →
  sessionReady's deliberate reload ~30s later, a bomb that lands mid-way
  through whichever scenario happens to run then; do not silence it again)
  and drives the *real* client by calling `handlePiEvent()` with
  synthetic pi events — deterministic, no model, no SSE replay. It prints one
  line per step with the page's distance to the bottom (`pageGap`, must stay 0
  unless the reader scrolled away), the page height and each output box's
  height/scrollTop/pin/fade. Use it for anything that grows content under the
  reader: the numbers it caught are in the "Tool output boxes" note above.
  Needs node + a headless Chromium (same requirement as `tools/make_icons.py`);
  `--keep` leaves the sandbox for eyeballing, `--tail` prints the raw event log of
  the compat-tail probe (that is how «fecha e abre-se sozinho» was settled: a tap
  re-enters the control with pointerType-mouse enter/over events ~500ms later, and
  the same log has no `mousemove` at all), `--scenario
  write|bash|lang|compact|tail|order|resume|reload|resync|lazy|sep|pin|net|merge|shell|drawer|composer|nav|side|groups|bulk|push|real` narrows it. `node --check` does NOT catch a wrong identifier, and the app is a
  classic script with no bundler to tree-shake it: the `lang` and `compact`
  scenarios exist because both regressions were a renamed/renamed-away function
  (the pager froze on «a carregar…» after `toTopOfMarker` was renamed to
  `toTop` and one call site was left behind — the scenario prints
  `PROBLEM — the pager did not progress`). **The mobile drawer swipes** (`sw`,
  `sw2` — one `bindPanelDrag` mechanism now, opened by a right drag on #chat
  and closed by a left drag with the drawer open) are guarded by `--scenario
  drawer`: real `Input.dispatchTouchEvent` on a 390px viewport, asserting the
  16px/vertical-dominant gates, the 30% snap both ways, the ✕ riding the panel
  (ghost during the opening drag, the same inline transform on both), that the
  scrim darkens WITH the pull (its inline opacity ≈ the panel's openness while
  the finger is down — it is shown from the moment the drag arms, never only at
  lock-in — and is held through the snap, switched off only when a closing
  snap lands), that no ghost or inline transform/transition/opacity survives
  the 220ms cleanup, and that
  `dragSuppress` really gates the scrim click after a drag (a scrim-click
  counter proves the click arrived while the `closeSidebar` counter stays
  frozen, plus a control tap after 400ms that MUST close — otherwise the
  check passes for the wrong reason). Do not refactor those gestures without
  it: the ghost ✕ and the inline transforms between finger-up and snap are
  the exact spot that burned several iterations before. If you touch a
  page-global function,
  run the scenario that calls it. Screenshots from `--shots` are indicative only: the headless window frame
  eats ~87px of viewport (see the icon note), so judge behaviour, not pixels.
- JS changes: `static/app.js` is a plain classic script (no modules, no
  build): syntax-check it with
  `node -e "new Function(require('fs').readFileSync('static/app.js','utf8'))"`
  before telling the user to refresh. Side effect worth knowing: its top-level
  `let`/`function` are page globals, which is exactly how `tools/uitest.mjs`
  drives it — do not wrap it in an IIFE or module without updating that tool
  (and note app.js opens with a map of the mutable globals grouped by owner:
  a new top-level mutable belongs on that map).

- **A reload in the middle of an answer has TWO sources of truth, and the session file is
  not one of them.** Measured against a real pi (a throwaway RPC probe polling
  `get_messages` every 700ms through a whole turn): the message the turn is still writing
  is NOT in `get_messages` — every answer during the turn ends with that turn's USER
  message, and the assistant one appears only at its `message_end`. And a *new* SSE
  connection gets no ring replay on purpose (see the EventHub note). So for a page opened
  mid-answer, the part the reader was already watching exists nowhere it can read: the
  answer looked like it restarted where the reload landed («a bolha onde está a ser criada
  a conversa começa a meio; a parte que já estava escrita desaparece»). The bridge is the
  only thing that has been watching the whole time, so **it folds the deltas itself**
  (`LiveFold` in `server.py`) and the page asks: `GET /api/live_turn`.
  * **The fold's rules are pi's protocol, not invented ones**: parts keyed by
    `contentIndex`; the `*_end` events carry *authoritative* content and REPLACE the
    buffered deltas; reset at the assistant `message_end` (the file has it, `get_messages`
    will too), at `agent_settled`, at `launch` and when pi exits. A closed turn answers
    `{"open": false, "parts": []}` — never a stale fold, because then the history IS the
    truth. Cap 300 000 chars, with `truncated` in the reply (the page says so with
    `live_truncated`: a cap that eats text quietly is how a quiet feature grows a weird
    bug). Tool blocks are **recorded (`hasTools`) and never replayed** — rebuilding a
    running *card* is the id machinery's job (`renderMessage`/`syncLiveTail`/`orphanOut`),
    which does it from the file plus `tool_execution_*`; so a mid-turn reload does not
    bring back a command that was still being typed, and says which blocks it skipped.
  * **The client replays the fold through the SAME live functions a delta uses**
    (`restoreLiveTurn` → `closeLiveSegment`/`appendLive`/`startThinking`/
    `appendThinking`/`endThinking`), because that is what makes the restored state
    identical to having been there: the segment count (`liveSplit`) comes out as the live
    path leaves it, so `message_end` still refuses to paste the whole message text into the
    last bubble. `liveStartTs` comes from the bridge's `startedAt` — it saw the real
    `message_start`, so the elapsed timer stops lying — and an *ended* reasoning block
    gets `el.__end = null`, because the fold knows the text but not the hour it ended: a
    `Date.now()` there would report a ~0ms reasoning block and an absurd tokens/s in the ⋯.
  * **One question per draw, one answer per draw — and NO «we already have live content»
    guard.** `restoreAsked` is reset by the redraw and by nothing else (not by
    `launch`/`fullResync`: a failed `get_messages` must not spend the question), and
    `restoreSeq` drops an answer that belongs to an older draw (the wake-lock/poll lesson).
    The first version asked «is anything live already?» before asking the bridge, and that
    guard made the whole feature do nothing in the real app while every scenario stayed
    green: on a reload the SSE reconnects and pi's ongoing deltas reach the new page
    **before** the fold answer lands, so a bubble with the tail always exists by then and
    the answer was thrown away (reported: «o texto já escrito da bolha actual continua a
    não aparecer»). It is **merged** now, block by block, keyed by `contentIndex` (live text
    bubbles carry `__idx`, stamped by `appendLive` from the delta's own `contentIndex`): the
    fold holds the whole block, this page holds its TAIL, so `foldMerge` glues the missing
    front on when the fold's text ends with ours, and if the two do not line up **ours
    stays** — taking words off the screen while pi writes them is the one thing this may not
    do. A reasoning block already being watched is merged the same way (its `raf` is
    cancelled first, or a pending frame would re-render the shorter text over the merge).
    `--scenario reload` act (6) drives exactly that order: the answer is a promise held
    open while a live delta builds the bubble, then resolved.
  * **The re-anchor has a dedupe, and it must compare RAW with RAW** (this is a regression
    I introduced on 2025-11-21 and `--scenario resync` now guards): when the link died
    mid-message but pi finished that message, the redraw paints it from the file while this
    page still holds the bubbles it was writing; re-anchoring those printed the same words
    twice and put a «raciocínio» AFTER the final text («meteste-me um raciocínio depois do
    texto final; um refresh resolveu»). The old rule compared the live **raw** deltas with
    the history bubble's **rendered markdown** — `.textContent` of `e **acabou**.` is
    `e acabou.`, so the byte-compare silently missed every answer with any markdown in it.
    Now: every text bubble carries pi's unrendered text (`__raw`, set by `renderMessage`
    and by the live path per segment; reasoning keeps it through `materialize`, which drops
    `__lazy`), and the compare is per bubble over **the whole open turn** — everything after
    this turn's own `.user` bubble, capped at `TURN_CAP` (400 children so the compare cannot
    run away on a giant turn). It used to be the LAST 12 children, justified by «a live part
    can only duplicate the message pi finished inside the gap, and that message is the last
    thing in the history». That is true of the **message** and **false of the part**: one
    message is spread over a text bubble, a reasoning bubble and a dozen tool cards, so a
    part written early in a long turn sits deeper than 12 and the file's copy of it was
    simply invisible — the phone froze mid-turn with a reasoning block still open, the push
    announced the answer, and opening the page drew the answer and then, UNDER it, the whole
    reasoning bubble the file already had 21 bubbles higher (reported 2025-11-22; «um
    thinking perdido por baixo, sem mais nada; refresh e o thinking volta umas bolhas acima»,
    which is exactly what `--scenario resync` now prints as `turno longo`). The file's own
    copy never moved — only the walk got longer, and the reasoning bubble stays where the
    file put it.
    * **Depth costs evidence, so the walk has two tiers.** The near window (`NEAR_WINDOW` =
      the last 12) keeps both strengths: exact from 4 characters, or a prefix/suffix from
      `PREFIX_FLOOR` (24). Deeper than that, EXACT from `PREFIX_FLOOR`, plus a **prefix/suffix
      only from `DEEP_FLOOR` (120)**: the freeze can land in the MIDDLE of a block, so this
      page holds its first half while the file holds it whole 19 bubbles higher — exact-only
      kept that bubble and the stray reappeared one character later (the `meio do bloco` act).
      24 characters of boilerplate can repeat inside one turn («vou reler o ficheiro…»); 120
      characters of the same words cannot be an accident, which is why the far tier needs the
      higher floor rather than a different rule. Three mutations, each red on its own act and
      green on the others: the walk back to 12 (`turno longo`), `dupDeep` removed from the
      reasoning branch (`turno longo`), `dupDeep` without the prefix branch (`meio do bloco`),
      and `dupDeep` weakened to floor-4-with-prefix (`fundo curto` — the SHORT live fragment
      is deleted, i.e. words taken off the screen). A fifth mutation was a dud and is recorded
      so nobody re-runs it: lowering `DEEP_FLOOR` alone changes nothing for the short case,
      because that act's evidence is an EXACT match gated by `PREFIX_FLOOR`, not a prefix.
    * **An empty live text bubble is dropped too** (`bolha vazia`): the page joined a turn,
      `startLive()` made the bubble, pi was still thinking, and the redraw then painted the
      whole message from the file — hanging a bubble of NOTHING under the answer is its own
      bug (the harness measured `assistant vazias 1, última=""`). «Empty» must be read from
      **both** `__raw` and `liveText`: `__raw` is written inside the rAF that renders the
      segment, so it lags one frame behind the text — the first version of this guard read
      `__raw` alone and deleted a bubble whose delta had only just landed, and `reload` went
      red exactly as `o texto continua: 1 bolha, "e continua."` (the parked bubble was gone and
      the next delta started a second one). Dropping a genuinely empty bubble costs nothing:
      the next delta runs `appendLive`, which calls `startLive` again.
    * **The same symptom, the other door: a fold that arrives after the turn closed**
      (`closeFoldTurn`). `restoreLiveTurn` used to answer «not my business» and return when the
      reply said the turn was over — but the bubbles this page already holds were left as
      *live state forever*: no `message_end` will ever reach this page to clear `turnThink` or
      finalize the segments (it was broadcast to nobody, inside the gap the link died in), and
      `reattachLiveMsg`'s `alive` set is built from those maps — so a finished message's parts
      are candidates for the END of the chat at every later redraw. So a reply whose
      `open === false` runs the two calls `message_end` would have run (`endAllThinking`,
      `finalizeLive` with the bridge's own `startedAt` as the duration, then `liveSplit = 0`,
      `liveMsgEls = []`, `turnThink = []`). **Closing needs BOTH authorities to agree**: this
      page's `streaming` says there is no turn, AND the bridge's reply says `open === false`.
      Two bugs were caught on the way to that rule, one on each side of it: closing on any
      reply that lacked the flag (an older bridge, or a route answering `{}`, says NOTHING)
      finalized the bubble pi was still writing and the next delta started a second one —
      «a escrever» twice on screen, caught by `reload` act (1) the same minute; and closing on
      the FOLD ALONE breaks the other direction, because a restarted bridge holds an EMPTY fold
      while pi's turn is genuinely open. That one only showed in sequence: `resync` is green
      alone and red in the full run (`vivo="a responder "` became `vivo=""`, the live reasoning
      map emptied), because the sandbox's fold is legitimately empty there while the fixture
      fakes `isStreaming: true` — which is also a lesson about trusting a solo green run. `reload` act (9) drives it (open turn → reply `open:false` → live maps
      clean → the following redraw re-appends nothing).
    * The two fixes are **independent layers, and each is proven only in the fixture where it
      is the one that can act**: the walk matters while the live state is legitimately open
      (the page is mid-turn and the redraw happens for another reason — a reconnect), which is
      exactly when `closeFoldTurn` can never fire; `closeFoldTurn` matters when the live state
      itself is wrong, which is when the walk's floors may refuse to delete (a short block, a
      mid-block freeze below `DEEP_FLOOR`). Measured, not assumed: in the deep fixture,
      removing the deep tier leaves the stray even with `closeFoldTurn` shipped, and in the
      late-fold fixture, removing `closeFoldTurn` leaves `turnThink`/`liveThinking` open
      (`parked 2`) even with the walk shipped.
    ever written into it). Whatever the walk drops is removed from the live maps too
    (`liveAssistantEl`/`liveText`/`liveSplit`/`lastLiveBubble`/`liveThinking`/`turnThink`/
    `liveMsgEls`) — otherwise the machinery keeps writing into a detached node, which is
    exactly how the stranded-bubble bug came back the first time.
  * **A page that JOINED a message already in flight must REBUILD that message, not patch it**
    (photos from the phone, 12:46/12:47: «dividiu a bolha em dois, ambas a começar a meio, com
    outras bolhas entre as duas» — and the user's reading was right: «o texto das duas bolhas
    … pertencia todo a mesma bolha»). When the reload lands inside a message that the stream is
    already past the beginning of, this page's bubbles are a **late block's tail**. The
    first version merged block by block, and a block the page did not have was **appended at
    the end of the chat** — so the message came out inverted: its own text appearing *after*
    the tail the page already had, one block cut **mid-word** across two bubbles, with a
    reasoning bubble between them. That is the shape in the photos, and no amount of
    dedupe/prefix tuning touches it — the content was right, the ORDER was wrong.
    * So: if the fold carries blocks **and everything this page holds is inside them**
      (`inside()`: our raw is empty or a substring of the fold's block), the page **removes
      its live text/reasoning bubbles, resets the live maps, and recreates the message's
      blocks in `idx` order** — one bubble per block, with `liveThinking`/`lastLiveBubble`/
      `liveSplit` left exactly as the live path would. If any of our content is **not** in the
      fold, the merge path stays: taking words off the screen while pi writes them is the one
      thing this machinery may not do.
    * `message_end` and the tail: a page that joined mid-message holds a copy the file knows
      better the moment the message ends (with `liveSplit > 0`, `message_end` deliberately does
      not paste the whole message text into the last bubble, so a segment's missing front is
      permanent). `startLive` stamps `liveAssistantEl.__born`; a fold reply whose `startedAt`
      predates it (`+ 2000` ms for the two clocks) sets `liveJoinedMid`, and the assistant
      `message_end` then does a **quiet `fullResync()`** — nothing went wrong for the reader,
      the file simply knows the front now. The re-anchor's dedupe gained the **SUFFIX**
      direction (our copy is the tail of the file's copy), same floor, text and reasoning.
    * Harness lesson, twice over: the first two fixtures for this were **green with the fix
      removed** — one modelled a single-block message (where `message_end` pastes the whole
      text and hides everything), the other a fold that still held the text (the merge
      restores it). A fixture for this rule must have the page holding a **late** block's tail
      (`contentIndex: 2`) while the fold carries blocks 0, 1, 2. It is now verified to bite:
      disabling the rebuild prints `assistant → assistant → thinking → assistant` with the
      first bubble `"bloco, com a frente que a pagina nunca viu."` — the photographed shape.
    * Second harness lesson: an act that mutates the shared stubbed `get_messages` (a `HIST`
      push) leaks into the **next** act's measurements, so an act that must measure only its
      own bubbles snapshots the pre-existing ones (`seenBefore`) and filters them out — and
      the act's expectation has to say so, or the verdict goes red on the previous act's rows.
  * **Guards**: `node tools/uitest.mjs --scenario resync` drives the three cases (unseen
    completion with markdown in it → one bubble of each, words once, live state clean; the
    mid-message prefix case → the live bubble goes, the history has the whole words; a short
    live fragment → KEPT, and it is verified to bite: `PREFIX_FLOOR = 4` turns it red), and
    the last act of `--scenario reload` stubs `/api/live_turn` and asserts the restored
    order (text → thinking → text after the history), the real `startedAt`, `__end === null`,
    and that the stream then continues **into the restored bubble**. The server half is
    `python3 tools/live_fold.py [porta]`: the fold object fed pi's documented events
    (order, the authoritative `*_end`, the cap, the recorded tools) and a REAL `server.py`
    over a stub pi (the sandbox pattern: server.py + static/ copied to /tmp with its own
    config.json — the repo's points at the real pi). Two lessons from writing it: the stub
    needs a shebang AND `chmod +x` (the bridge execs it), a route poll that breaks at
    «any part» only ever sees the first delta (wait for the whole text), and the reply
    shape must be the SAME when the turn is closed (`parts/startedAt/truncated/hasTools`
    always present — a log line reading `v["truncated"]` took down a sandbox server a
    minute after it was written).
  * **Harness trap, third face of the same bug** (it cost a whole round here): inside an
    `ev()` template literal a REGEX LITERAL is eaten by the template's escape rules —
    `replace(/\s+/g,' ')` arrives at the page as `replace(/s+/g,' ')` and quietly deletes
    every letter *s* from the string being measured, which reads like the APP losing
    characters. A backtick in a comment there closes the template, and a `\n` there arrives
    as a raw newline inside a quoted string (SyntaxError in the page). Inside those
    snippets: plain string methods, no backticks in comments, and
    `split(String.fromCharCode(10))` instead of splitting on a newline literal.
  * Changing `server.py` here needs a restart (which restarts this pi).

- **A tool call and its output are ONE card, live *and* after a reload.** pi's
  file stores them apart (a `toolCall` part inside the assistant message, then a
  separate `toolResult` message), and history rendering used to follow the file:
  «bash» + «resultado» side by side. Now `renderMessage` keeps `HIST_CARDS`
  (toolCallId → the card that shows the call) and `adoptResult()` writes the
  result into that card's `.tres` (and its stat: `✓ 8s`, `✓`, or `✗ erro` when
  the result says `isError`) — which also clears `[data-interrupted]`, because a
  recorded result proves the run finished. `HIST_ORPHANS` covers the reverse
  order the **pager** creates: the live window is rendered before the older turns,
  so a `toolResult` whose call has not been paged in yet keeps its own «resultado»
  card, and when the call finally appears above it, the result is adopted and the
  duplicate is removed. Both maps are cleared whenever the chat is wiped (ids must
  not cross sessions) and every lookup checks `isConnected`. `node
  tools/uitest.mjs --scenario merge` covers: call→result, result→call (paged),
  and a result with no call at all (keeps its own card).
- **Lifecycle notices fade.** `flash()`/`warnMsg()` lines stay in the chat (they
  are facts about an action: deleted, rejected, model set). Lines that describe a
  *moment* — link restarting, connection restored, resuming, session started, the
  🗜 compaction pair — go through `flashTemp()`/`warnTemp()` instead: they fade
  after 6s (`fadeMsg`: opacity first, then the box collapses, so the chat does not
  jump; `smartScroll()` + `rollQuiet` after the removal keeps the reader pinned),
  and `clearTempMsgs()` takes them out at once when the moment ends (the link came
  back). The 🗜 «running» line is the exception: it lives as long as the compaction
  (`compactNotice`, tagged `[data-kind=compact_running]`) and is faded the moment
  it ends. `fadeMsg` clears a pending timer before starting, so a later «now»
  request always wins over a scheduled one.
  **But the compaction outlives the page**, and the 🗜 line is a chat child, so the
  `get_messages` redraw (`chat.innerHTML = ''`) used to delete it while the server
  kept compacting — the user stared at a silent chat for minutes (reported and
  fixed 2025-11-17). The line therefore has ONE door, `syncCompactNotice()`:
  `compacting` is the truth of «is it running», the events set it, `refreshState()`
  sets it from `get_state().isCompacting` (the same authority that re-raises the
  busy line, and it is what a page that was never there reads), and the redraw
  calls the door after the wipe. `isConnected` makes a double raise a no-op. Two
  traps: the **poll may be older than the last event** (an async `get_state`
  answer landing after a `compaction_start` it never saw would clear a live line —
  the wake-lock lesson), so it only speaks when `sentAt >= compactEventAt`; and
  the reason word belongs to the compaction that ended (`compactTxt` is cleared
  with it), so a state-raised line uses `compact_running_state`, which has no
  `{reason}` — that is the second key of the pair, keep both. `node
  tools/uitest.mjs --scenario compact` drives it with a stubbed bridge
  (`get_state` answers `isCompacting` on demand): event → `fullResync()` (the real
  wipe+redraw) → still 1 line → end → gone → state-only page → 1 line with no
  stale reason word → state says no → 0. Without the redraw door it prints
  `wipe: 0 / get_state: 0`, so the scenario really bites.
- **A refresh in the middle of something alive parks it, and the redraw puts it back**
  (two symptoms reported from the phone, ONE body, fixed 2025-11-21: «fazendo refresh
  durante a compactação, o «a compactar» aparece sozinho e depois fica no topo»; e «ao
  fazer refresh com o agente a correr, a bolha aparece logo, depois vem o histórico e não
  aparece mais nada até à bolha seguinte»). The measured fact that carries the whole rule —
  a throwaway RPC probe (`pi --mode rpc`, a prompt, `get_messages` every 700 ms through a
  whole turn): **the message the turn is still writing is NOT in `get_messages`**; every
  answer during the turn ends with the turn's USER message, and the assistant one appears
  only at its `message_end`. So the wipe-and-repaint used to strand the partial bubble —
  `liveAssistantEl` went on pointing at a detached node, the text kept arriving into
  nothing — and the 🗜/busy lines, raised *before* the render, ended up ABOVE the history.
  * `chatDrawn` is the gate: false from boot/`launch()`/`fullResync()` until
    `sessionReady()`'s batch has painted. A live thing is BORN PARKED while it is false
    (`attachLive()` in `startLive`, `startThinking`, `makeToolEntry`) and the redraw
    attaches it **after the history, in creation order** (`reattachLiveMsg()`, called
    inside `batchScroll`). Nothing is buffered: the elements exist and receive their
    deltas while detached, which is why no text is lost and the stream just continues.
  * `attachLive` belongs to the **live call sites only**. A first version put it in
    `toolCard()` — the factory BOTH worlds use — and the redraw parked its own 28 cards and
    printed them at the END of the chat, out of order, with every `toolResult` losing the
    call it belonged to (28 tool cards instead of 14). Never park a history card.
  * `reattachLiveMsg` decides membership from the **live maps** (`turnThink`,
    `liveThinking`, `lastLiveBubble`, `liveAssistantEl`, `liveTools` by id), never from the
    accumulated list, which only gives the ORDER. A stale bubble re-anchored after the
    history lands *after* the running tool's card, the card stops being the tail, and
    `syncLiveTail`/`syncOpenBubbles` then leave it «interrompida» and shut (that is exactly
    what the first version did).
  * Two dedupe rules, because a redraw can also arrive *after* the thing finished:
    a live card whose `__toolId` is in `HIST_CARDS` is dropped (the id machinery —
    `renderMessage`/`syncLiveTail`/`orphanOut` — owns that case, and `fullResync` clears
    `liveTools` so the element is nobody's entry any more), and when the newest history
    assistant text **starts with** `liveText` the message completed inside the gap, so the
    live text/reasoning bubbles are removed (`__liveMsg` marks exactly those) instead of
    showing the words twice.
  * `fullResync` therefore **stops** clearing `liveAssistantEl`/`liveText`/`liveSplit`/
    `liveThinking` — dropping them is how an SSE blip threw away the text already streamed.
  * The moment-lines are raised **after** the render (`if (streaming) showBusy();
    syncCompactNotice();` moved below `syncOpenBubbles()`/`syncLiveTail()`): they live UNDER
    the messages, which is what `toolWatcher`/`syncLiveTail` call the tail. `showBusy()` and
    `syncCompactNotice()` return early while `!chatDrawn` (they only record the truth — the
    redraw raises them from `get_state`), and the no-redraw path (`get_messages` refused or
    dead) sets `chatDrawn = true` so nothing stays parked when no draw is ever coming.
  * `node tools/uitest.mjs --scenario reload` guards all of it with a stubbed bridge:
    deltas before any history → 0 children in #chat and the bubble born unattached; the draw
    → `user → assistant`, the live bubble attached and LAST, the moment-lines below it; more
    deltas → the SAME bubble, all the text; `message_end` → one bubble, the words once, the
    park empty; then the 🗜 line raised with nothing drawn (not painted) and after the draw
    exactly one line, the last child of #chat. It also drives the three late-fold shapes: a
    page that joined a message already in flight and then sees it END (one bubble, the whole
    text, once — `message_end` with `liveJoinedMid` redraws quietly), the same page with a
    LATE block and the bridge carrying the earlier ones (the message is REBUILT in `idx`
    order, never patched at the end — the photographed «duas bolhas a começar a meio»), and
    the fold whose reply says `open: false` (the live maps come out clean and the following
    redraw re-appends nothing). Two lessons for the harness: the fixture must
    reset the live state itself (pi_idle never answers a prompt, so the base fixture's live
    bubble never ends — it got re-anchored and invented a «the redraw shut the running card»
    regression), and `ev(expr, true)` (wrap in try/catch to keep the stack) plus the
    PAGE-ERR stack print exist because an awaited eval that rejects asynchronously comes back
    with NO call frames — «Cannot read properties of null» with nowhere to look.
  A **kind** (third argument of `flashTemp`/`warnTemp`, also `fullResync(msg,
  kind)`) makes the same moment collapse into one line: if the newest element in
  `#chat` already carries that `data-kind` and its fade has not begun, its 6s
  countdown is simply restarted instead of stacking a second copy (the resume
  storm asked for «a reiniciar a ligação» two or three times in a row). The
  newest-element condition is not decoration: once something landed under the
  line, that moment is in the past and a new line is the honest record — the `net`
  scenario checks both halves.
- **The status bar has one authority: the link.** `setOffline()` paints it and
  `clearOffline()` must **repaint from `LAST_ST`** — clearing the flag alone left
  the words «sem ligação» under a green dot until the next status change happened
  to arrive, which with pi idle can be minutes or never (that was the reported
  symptom). `updateStatus()` therefore also clears `offlineShown` (the server just
  spoke over that link, which is proof it lives), `LAST_MODEL` keeps the
  «pi ativo · model» suffix from being lost on a repaint, and a command's 15s
  no-response timeout may only paint the bar when `sseStale()` is true — otherwise
  it writes a fading chat line (`warnTemp`), because a timeout from a command sent
  *during* an outage routinely lands after the link came back healthy.
- **The SSE link is supervised, not trusted.** `connectEvents()` alone was not
  enough: recovery used to be gated on `streaming || busyEl || runningExec.size ||
  liveThinking.size`, so a stream that died **while pi was idle** (the common
  phone-sleep case) was never rebuilt — the status dot kept saying "pi ativo"
  because it had been painted before the freeze, and the page sat there looking
  fine forever. Now: the server pings every 15s, `sseStale()` treats >45s of
  silence (three missing pings) as a dead link even if `readyState` says OPEN
  (a half-open socket after a freeze never errors), and `superviseSSE()` closes
  and rebuilds the EventSource, then **defers the redraw**: it sets
  `resyncOnHello` and the `hello` event of the new link runs `fullResync()`. The
  reason is a race that looked like «nothing reloads until I refresh»: RPC command
  answers come back **over the SSE**, matched by `cmd.id` in `pending`, so asking
  for `get_messages` while the fresh EventSource is still handshaking gets its
  answer broadcast into a link nobody is listening on yet — the chat is never
  redrawn, the 15s timeout then paints an offline banner over a healthy page, and
  the log shows a perfectly good reconnect. `postCommand` now retries a timed-out
  command once, and when even the retry of `get_messages` never came back
  `offlineOrReload()` decides *who* is broken (see *the offline shell*): a server
  that answers `/api/status` means the page or its link is the broken part, so
  the app reloads itself — that is what the user does by hand, and the app is
  local — but only **once per tab**, because with the shell cached an offline
  page loads and an unconditional reload loops; a server that answers nothing
  gets the notice in the chat with a retry button. A
  failure carries a machine-readable `kind` (`'link'` = no answer at all, `'refused'`
  = the server said no, e.g. pi stopped): **never compare the translated `error`
  text**, and only `kind:'link'` may paint the status bar or reload the page — a
  refusal must never trigger a reload, or a stopped pi would loop the reload. It runs from a 8s
  interval **regardless of activity and regardless of visibility** (a hidden but
  alive page must still have a live link, or a reply that finished in the
  background never alerts anyone; a frozen page runs no timers at all, so there is
  nothing to pay there), from `visibilitychange`, from `pageshow`
  with `persisted` (Android restores a frozen tab from the back/forward cache and
  may never fire visibilitychange), and `online` just zeroes `lastEventAt` so the
  next tick notices. `superviseSSE()` is the only place that announces a rebuild
  (`resync_reconnect`) — callers must not flash it again. **A link that is still handshaking is not a
  dead link**: `EventSource` starts in `CONNECTING`, so `sseStale()` was true the
  instant after a rebuild, and on a thaw several supervisors run in the same breath
  (visibilitychange, `pageshow`, and the 8s tick whose timer expired while the page
  was frozen) — each closed the link being built and built another, which is where
  the two-or-three «a restaurar ligação…» lines came from, plus the socket churn.
  `sseStale()` only calls a `CONNECTING` link stale past `SSE_CONNECT_GRACE` (15s,
  stamped by `sseSince` in `connectEvents()`), and the notice itself carries a
  `kind` (see the notices rule). The `net` scenario also drives the **resume
  storm**: three supervisors at once must build one link, print one notice line and
  leave the handshake alone. `node
  tools/uitest.mjs --scenario net` covers both the
  resume path and the nobody-touches-the-page path. It also covers the
  **reload mid-turn**: `agent_start` was broadcast to nobody and nothing
  replays it, so the «processing» line must be re-raised from the state —
  `get_state().isStreaming` is the authority: `refreshState()` and
  `onVisibleAgain()` call `showBusy()`/`hideBusy()` with it, and the
  `get_messages` redraw re-raises the line after wiping the chat (a stale
  `busyEl` handle would make every later `showBusy()` a no-op). The timer
  restarts at 0s on reload: pi's RPC does not say when the turn began, and
  inventing a start time would lie. And **a turn that is still open keeps
  the line visible**: `message_end` and `tool_execution_end` re-raise it
  while `streaming` is true (the screen is quiet between a message and the
  next call), `agent_settled` ends it. None of this may wink: `showBusy()`
  never paints immediately — it arms `BUSY_GRACE_MS` (350ms) and any
  `hideBusy()` inside the grace CANCELS the paint, so fast turns never see
  a flash; the timer starts at the call, so the shown elapsed already
  counts the grace.
- **The screen wake lock lives ONLY inside the turn window**: `wakeHold(bool)` is
  the single door (a checkbox in the Interface section, ☀, on by default, persisted
  as `webpi:wakeLock`). It is armed by `agent_start` and by every read of
  `get_state().isStreaming` (`refreshState`, `onVisibleAgain` — a reload or a
  thaw mid-turn must re-arm it from the state, exactly like the busy line), and
  released by `agent_settled`, `process_exit`, `fullResync`, pi stopping and the
  switch itself. **The busy line is not the authority on «turn open»**: `hideBusy()`
  also fires when the first content appears while the turn continues, so the lock
  rides `streaming`, never `busyEl`. Three facts the guards encode: the UA takes
  the lock back the moment the page hides (so never ask while hidden, and re-ask
  on visible-again while the turn is still open); the request is **asynchronous**,
  so the sentinel can land AFTER the release (a short turn ending mid-request —
  caught by the scenario) and the `then()` must let go of a lock we no longer
  want, also covering two concurrent requests that would otherwise leak one;
  a system-side `release` re-arms while the turn is open, bounded by `wlRetry` so
  a policy denial cannot spin. No Wake Lock API ⇒ the row is hidden (`$('wakeRow').hidden =
  true`), no nagging; a refusal prints ONE fading line (`wake_denied`) per session.
  The accent dot (`#wakeRow.holding::after`) means a lock is held **now**, which is
  a different fact from the option being on — do not merge them. What this does
  **not** do: keep anything alive once the window is hidden (it stops the screen
  timing out under a long turn with the phone on the desk; it cannot fight the OS
  freezer of a backgrounded app). `node tools/uitest.mjs --scenario net` asserts
  row-follows-API, default on, never asked while hidden, the switch releases at
  once, and nothing held after settle — headless may refuse the lock itself, which
  must not change any of those.
- **A tool call with no result in the file is `interrupted`, not "preparing…"**:
  `/api/session_times` returns a duration per toolCallId; a missing one means pi
  never wrote the result (killed mid-run). The card says so, and the mark
  (`[data-interrupted]`) is what a language swap re-words. **Unless a turn is open
  and it is the tail bubble** — then the file has simply not written the result of a
  tool that is still running: `syncLiveTail()` turns the card back into the live one
  (see the redraw rule above). The same fact, read the other way, is how a long bash
  came out «Interrompido» with its output in another card.
## Known browser landmines

- **Names are part of the interface, not an afterthought** (the `net` scenario
  guards all of this; headless CDP does NOT print Chrome's own a11y warnings, so
  a regression here is invisible in the console of the harness — only the guard
  sees it):
  * every caption in the sidebar must actually NAME its control. «Enter key» was a
    `<label>` with no control and no `for`, so `#enterMode` had **zero** labels
    (measured: `select.labels === []`) — now `for="enterMode"`, which also lets a
    tap on the words open the picker.
  * a `<summary>`'s accessible name is its CONTENTS, and its contents include the
    ⋯ button and the decorative 🔧: the DisclosureTriangle was announced as
    «🔧 bash a executar… ⋯» (measured in the AX tree). `ariaName(sum, b, tstat)`
    points the name at the two words that ARE the label, by generated ids
    (`uidSeq`, one door) — re-computed live, so the seconds ticker keeps speaking,
    and the controls/icons stop leaking into it. The emoji sits in
    `<span class="ic" aria-hidden="true">` for the same reason.
  * the ⋯ had no name at all («⋯, button»). `ariaLbl(el, key)` is `putLbl` for a
    name that lives in an ATTRIBUTE, and `relabelChat()` re-derives every
    `#chat [data-lbl-aria]` — a language switch changes what an AT hears, like
    every other label we draw.
  * **known and accepted (2025-11-20)**: the ⋯ and its `.kmenu` are still DOM
    children of `<summary>`, which is interactive content nested inside a
    DisclosureTriangle — Chrome prints it, axe flags it as serious. It cannot be
    silenced from CSS/ARIA. The only cures are moving the ⋯ to a sticky sibling of
    the summary (it must stay `position: sticky` with the SAME `top` or it stops
    riding the pin, and its vertical place on the header line then depends on the
    header's height — the wrapping-title case is what makes that fragile), or
    giving collapsible bubbles a div header + real toggle button instead of
    `details > summary` (≈10 CSS rules of plate/veil/sticky plus most of the
    toggle state machine and the `summary`-click sites in six scenarios). Both land
    in the pin zone: measure with `--scenario pin` and `--scenario sep`, and ask
    the user first — this is the neighbourhood where a «clean» refactor cost a
    session before.
- **The install metas come in PAIRS, never one half.** `mobile-web-app-capable`
  (the standard name Chrome/Firefox read — without it Chrome prints a deprecation
  warning on every single load) and `apple-mobile-web-app-capable` (still what iOS
  below ~16.4 needs to launch installed without browser chrome) must both be in
  `index.html`. Dropping either is a silent regression: no error, just a PWA that
  stops being standalone for one audience. The `net` scenario asserts both (plus
  `manifest` and `theme-color`), and it was verified to bite — deleting the
  standard one turns the scenario red.
- **The sticky release tail is `margin-bottom + details' padding-bottom` in
  Chromium, margin-only in Firefox** (the clamp box is details' *content*
  box vs *padding* box). With `--padb: 12px` the bar released 22px late and
  a strip of box tail + half-faded glyphs parked under the pinned header
  («sobra sempre um pouco da parte de baixo da bolha»). So `--padb` is
  deliberately **2px** and 10 of the old 12px bottom room ride as
  `margin-bottom: 10px` on the last painted `.dbody` child — at rest the
  look is identical (the margin sits outside the box's background and rolls
  inside `.dbody`'s animated height), while the release tail is 12px (= the
  veil) in Chromium and 10px (= the corner top) in Firefox, never 22. The
  `:last-child` misses a `display:none` result box (running/interrupted
  tool), so `.msg.tool:not(.hasres) .tbox.args` carries the same margin.
  `--scenario pin` measures the parked frame (bar at its pin point, tail
  ≤ veil+1, box tail ≤ 1px under it, zero bright pixels painted below the
  veil) plus the 12px at-rest room on both the finished and the running
  card. This is NOT a revival of the banned fake-band: nothing is drawn
  over the seam, the release point just moved where the design meant it.
- Sticky bubble tops: `.msg` has NO padding by design (children carry it) so
  the header bar spans the full bubble width and is its own rounded top —
  do NOT add padding back to `.msg` or negative margins to the bar (the
  old patch-work — gap strips, radial corner patches — is gone for good).
  The fade veil hangs below the bar and the body's top padding is what hides
  it at rest (12px details, 3px spoken). The veil lives on the coloured
  panel (`::after`, bubble-width) and is itself inset 12px from each side
  (text padding > corner radius, so it never licks the bubble's rounded
  corners when the sticky slides down at release, yet always covers text).
  That `::after` background is **two** layers and both are load-bearing: the
  veil gradient AND a solid `var(--fade)` band sized
  `100% calc(100% - var(--veil))` — the bar itself. Drop the solid one and an
  OPEN bubble's header paints page-coloured (the plate behind it is `--bg`) while
  a collapsed bubble still looks right, because there the bubble's own background
  draws everything; the `sep` scenario now fails on it (`open bar paint: 2
  gradients` for both `.who` and `summary`).
  **Do not «fix» the seam of a bubble's own body that stays visible under a
  pinned bar.** The plate and the veil are at `z-index: -1` (they exist to hide
  *foreign* bubbles in the gutters), so no amount of veil tuning can hide it, and
  the alternative — a page-coloured cover plus a fake rounded closing band drawn
  under the pinned bar, opacity-ramped by how much body remains — was built,
  measured (f: 0 → 0.99) and shipped; the user called it «terrível … muito mau
  mesmo e buggy» and asked for a revert on 2025-11-15. The seam is **accepted**:
  leave it, and do not re-attempt it without asking first.
  The page plate (`::before`) spans the FULL list width via
  `--extL/--extR` (kept fresh by `syncMsgExtents()` + `msgRO` in app.js,
  measured through `clientWidth` — measuring to the border box overshoots
  the vertical scrollbar and summons a horizontal one). **That plate lives on the
  `summary`, and a pseudo-element's click is attributed to the element it belongs to, so
  it must keep `pointer-events: none`**: with hit testing on it, the whole side gutter of
  an OPEN bubble became a click on its own header — a hand cursor over empty margin and
  the capture handler collapsing the bubble (reported 2025-11-21). Closed bubbles hide
  that plate, which is why it only happened on expanded ones, and why collapsing worked
  from the gutter while expanding did not. (`::after`, the veil, has always been
  `pointer-events: none` for the same reason.) Guarded by `--scenario pin`: it clicks at
  `bubble.left − 24` on the pinned header's line and requires that the hit target is not
  that summary, that the computed cursor there is not `pointer`, and that the click
  changes nothing. The plate is
  page-coloured only, with a page-colour wash under its EXTENSIONS only
  (background sized `var(--extL/--extR)` — never across the bubble body,
  or it stacks under the veil and the band reads darker than the bubble);
  the wash dissolves foreign bubbles in the side gutter; at rest the whole
  plate is invisible against the page. Do not put bubble-coloured paint on
  the extensions (visible smear) and do not drop the ext vars (gutter
  leak).
- `z-index` inside a stacking context only competes locally: the kebab menu
  lifts its whole header to 50 (guard: never while the mobile drawer is open).
- **Layout math for the roll**: `overflow: clip` creates NO formatting context
  (children's outer margins escape the box — that made the roll-up stop ~4px
  short of the shut look), so `.dbody` is `display: flow-root`; and a
  `border-box` can never be shorter than its own padding, so the wrapper that
  animates to `height:0` must be padding-free (the 12px inset lives on the
  children). `rollQuiet` (150ms after a roll ends) keeps the browser's
  scroll-clamp from re-arming the bottom pin.
- Textarea auto-grow keeps `font-size: 16px` — anything smaller makes iOS
  Safari zoom on focus.

---

# Decisions (records of rules that changed, newest first)

## 2026-11-23 — one date rule for every tier (A1)

**What changed.** `fmtTs(ts)` lost its `opts.withYear` parameter and `updateNav()` stopped
passing `{ withYear: navWide() }`. Every door that prints a date now says the same thing in
every tier: a time alone for today, `dd/mm` + time inside this year, and the date **with its
year** when the year is another one.

**Why.** A desktop-only whole-date variant had been shipped for the 2025-11-22 report («Mete
a data por extenso, com ano»). It made the app's ONE formatter print two different facts
depending on the window width, which is precisely the failure the formatter exists to
prevent («18/11 22:42» in a list beside «18/11/2026, 22:42:00» in the sidebar). The user
decided the desktop rule is the phone rule.

**What the change exposed — two vacuous guards, both in `--scenario nav`, both older than
the date-rule drift (found while applying A1, docs/AUDIT.md A1):**
* the desktop half of `ndDateOk` read `ndWide.dates` off the **parent** probe object
  (`const ndWide = nd || {}` where the read result lives in `nd.wide`), so it was
  `undefined` for ever, printed «[] … caixa que a contem undefined», and could only ever be
  false;
* `noYear` read `b.rows` — a `b` captured ~390 lines earlier, belonging to another fixture;
* and the step that compares the two tiers did not put the page in the wide tier (the step
  before it had called `clearDeviceMetricsOverride`, and the harness window is 520px), so
  «desktop» was a phone read agreeing with itself.

All three fixed. The guard was then **proven to bite**: forcing the year in `fmtTs`
(`(true || …)`) turns it red naming `ndDateOk`, with the wrong strings printed
(`["09:05","15/06/2026 09:05",…]`), and `app.js` was restored by exact copy and verified
byte-identical. `--scenario nav` is green and takes 33 s.

## 2026-11-23 — the notice-dedup guard counts identities, not lines (A2)

**What changed** (harness only; `app.js` untouched): `net`'s churn step now
(a) defuses `resyncOnHello` left pending by an earlier scenario,
(b) identifies the storm's own notice line and asserts that a repeat `flashTemp` returned
**that same element**, and that after something landed below it returned a **different** one
with exactly two `data-kind="resync"` lines in the chat,
(c) drops elements another scenario painted under its line and prints how many it dropped.

**Why.** It was green alone and red in any multi-scenario run: the count was of *the whole
chat*, so a moment line in flight from an earlier scenario was charged to this step — a
guard red for a year while the app behaved exactly as designed. Identity is what the app's
own rule is about («while that line is still the newest thing, the countdown restarts»), so
identity is what is asserted.

**Proven to bite:** `if (kind && false)` in `tempMsg` (dedup off) turns it red with
`{"sameLine":false,"newLine":false,"intruders":0}` printed. `--scenario core` (13 guards)
is green; the verdict line now names the false late flags instead of «see the flags above».

## 2026-11-23 — audit follow-ups: vendor, map, docs, and the harness cost printed honestly

* **DOMPurify 3.1.6 → 3.5.0** in `static/vendor/purify.min.js` (still vendored, still
  offline; the only outbound request in the app remains the push sender). Provenance was
  checked, not assumed: the installed file's SHA-256 equals the published npm artifact
  (`dompurify-3.5.0.tgz` → `package/dist/purify.min.js`). Guards run after the swap:
  `order merge lang lazy real` (the markdown doors) green, then `core`, then `all`.
  **marked stays at 12.0.2 deliberately**: the published line is at 18.x, that is six majors
  of changed output shape over a renderer whose HTML the CSS and the guards both depend on —
  not a security bump, so it is a separate decision with a visual check in front of it.
* **`tools/check.sh`** exists: the verification budget as a command (`words`,
  `area <scenario>`, `behaviour`, `server [scenario]`, `global`). It forwards
  `--port/--keep/--shots`, never restarts anything, and for the `words` class opens no
  browser at all. If it ever becomes a ritual instead of a chooser, delete it.
* **The globals map gained `LANG` and `liveJoinedMid`** and the `lb*` line now names the
  ones with rules of their own (`lbIdx`, `lbCtxOwner`, `lbStaged`, `lbTweenRaf`).
* **AGENTS.md and README now say in writing** that `/api/browse` and `/api/mkdir` are not
  confined by design, and that `GET` checks `Host` but not `Origin`.
* **Timings corrected by re-measuring** (the table had been written from batched, parallel
  runs — inflated, exactly the kind of claim this file says must stay re-runnable):
  `core` = 87 s, `all` = 224 s, one `area` scenario 6–38 s, measured sequentially.
* **A flake in `nav` (found by a full run, not by a change):** the cut-off-cue step set
  `scrollTop = scrollHeight - clientHeight - 14` and read the opacity 400 ms later. In the
  23-scenario run the list had grown under it, the distance held was ~40 px, the cue read
  opacity 1 and `rampOk` went red naming nothing. The step now re-asserts the scroll until
  the distance is the one it asked for (max 4 tries) and prints «distance actually held».
  Standalone: `0.519 / 14px`; in `all`: the same, 23 guards green in 224 s.

## 2026-11-23 — the jump list on a wide window: a caption is not a message (nav popup)

Asked from a desktop screenshot: «o header “as minhas mensagens” e o botão “conversa
compactada” não precisam de ficar tão altos. Não precisam de ficar com a altura das
mensagens. Mas devem sempre ficar com algum padding… Centra verticalmente o texto
“conversa compactada”. Aumenta um pouco o padding vertical do texto da conversa. Aumenta
também um pouco a distância entre linhas. Para haver equilíbrio, baixa um pouco o padding
vertical inferior da data e hora. … poderás aumentar um pouco o width. Diria para
expandires até 75% do width da página, mas com máximo de 650/700px. O modo mobile está
bom, não lhe mexas!»

**The token that was wrong was the shared one.** `--rowh` sized the head (`+6px`), the
pager row and the messages together, so on a wide window a two-line caption strip and a
two-line message were the same height by construction. The wide tier now declares TWO
tokens — `--rowh: 72px` for a message row and `--headh: 44px` for the chrome (the head and
`.navrow.load`). The base rule keeps `--headh: calc(var(--rowh) + 6px)`, so the phone tier
computes exactly what it computed before (rows 44, head 50) and is untouched; the wide
override is what changes. The old rule («the head is never shorter than the rows») is now
tier-conditional in `fitOf`: on the phone the head is still TALLER than a row, on a wide
window it is a 44px strip and no taller than the shortest row. Both halves of that guard
were re-run green, and the phone numbers are printed unchanged: 44/44/44, head 50.

**Measured after the change, 1200×900:** box 680 wide (`min(75vw, 680px, 100vw − 24px)` —
680 sits between the 650/700 the reader offered; the `100vw − 24px` term only binds below
~906px, where it keeps daylight off the window edges), head 44, pager 44, message rows 72,
line box 18 (was 17), row padding 8 over the words / 7 under the date (was 7/7). At 900px
the same open box measures 675 — `min()` of three terms is a function of the window, so
`wideGrowOk` samples two windows rather than trusting the token.

**«Centra verticalmente o texto «conversa compactada»» was a real bug, not taste.** The
base `.nx` carries `flex: 1`, and in the wide tier's COLUMN row that points at the
vertical axis. A message row has no leftover height to give away, so the base rule looked
harmless (measured then, still measured now: two line boxes). The pager row has no time
under its words, so it had ~37px of leftover: the words' box swallowed it (measured **43px
for one 18px line**) and the text sat at the TOP of the strip. `#navPop .navrow .nx {
flex: none }` pins the box to the text and the row's existing `justify-content: center`
centres it — now asserted for that row (the earlier pager steps all run on the phone tier,
so nothing had ever measured that row at a wide window; that is why it survived).

**Proven to bite:** with `flex: none` removed, `loadOk` goes false printing
`texto 0px do topo, 43px de linha`; with it, `texto 12px do topo, 18px de linha`. The
guard also fails if the chrome strip grows to a message's height, if it drops under a 44px
target, or if the head and the pager row stop agreeing on one height. `nav` green
standalone (35 s); mobile numbers in the same run identical to the previous run.

### 2026-11-23 (same session) — one more step of leading, and the bottom cue goes full width

«aumenta apenas um pouco o `line-spacing` do texto (conteúdo das minhas mensagens)» —
the wide tier's `.nx` line box went 1.45 → **1.6** (18px → 20px), `--rowh` 72 → **76**.
Only the words' leading moves: `.nt` stays at 1.45, so the timestamp's box does not grow
under the block. Measured: `nx h 40 = 2 × 20px de linha, row 76px`.

«existe este artefacto em baixo … dá este glitch visual quando se faz hover», and the
reader's own diagnosis: «se não se fizer padding ao gradiente, estraga a borda? Na verdade
eu diria que não porque o gradiente está *dentro* da janela, por isso a borda redonda
“vence” ao gradiente». **The diagnosis is right and it is now measured, not assumed**: the
bottom cue went full width (`left: 0; right: 0`, like the top cue and like the tool boxes),
and what protects the rounded corners is the popup clipping its own overlays — `cuesWideOk`
asserts `overflow: hidden` and a radius ≥ 10 on `#navPop`, and a pixel probe reads the
extreme corner pixel (6, the dimmed page) against the cue's panel colour (23).

**What the inset had actually bought** is the artefact: the cue is the popup's own colour
and a hovered row is `--panel2`, so with the cue inset by 11px the row kept its colour in
both gutters and only its middle washed out — a lighter rectangle inside the bottom edge.
The guard is a one-pixel-high profile of the cue's solid band across the inside of the box:
`edge` (the first 5 columns, the gutter the inset left bare) must agree with `body` within
2. Fixed: `[23 23 23 … ]`, edge 23 = body 23. With the inset restored:
`[30 30 30 30 30 30 30 23 23 …]`, edge 30 vs body 23 → `hoverWashOk`, `cuesWideOk` and
`spanOk` all go false and name themselves. Restore verified by diff (byte-identical to the
pre-mutation snapshot).

**The probe was vacuous on its first two attempts — both failures are the same lesson
(«a step that measures must establish what it measures»).** First it compared two means
that both sat on the panel colour because the hover was never asserted; the step now
samples the *same row* above the cue's band and requires it to read the hover colour
(`pré-condition hover 30`). Then it sampled the row cut by the box's bottom edge, which was
4px tall: the strip landed on the NEXT row, unhovered, and the two samples agreed for
nothing. A 40×26 ASCII map printed at the popup's bottom-left corner showed it in one look
(hover colour up to y849, panel from y850). The step now picks a row that covers the band
with ≥40px visible, nudging `scrollTop += 24` and re-reading until it has one, and prints
which row and which y it measured.

Note for the next reader: the cue is full width in **both** tiers now (the top cue already
was, and an inset one bites the pager row's full-width separator into two stubs). On the
phone this is invisible unless a row carries a non-panel background (a pressed row); the
phone numbers — rows 44, head 50, 44px targets, one cut line — are unchanged and printed
the same in every run since.

### 2026-11-23 (same session) — a row on a wide window is its content, not a height

«Faz só uma coisa, em desktop põe o `last-child` do conteúdo das mensagens com menos
padding vertical. Aliás, curiosamente nem sempre acontece — nesta sessão o padding do
último está bom, mas na sessão anterior a esta já está muito grande. Não sei a razão da
diferença.»

**The reason was the token doing double duty.** `--rowh: 76px` was the row's **min-height**,
so every wide row measured 76px whether its excerpt held one line or two: a short message
wore two lines of air and only the short rows looked wrong — which is exactly why two
sessions disagreed. The harness had already printed the crime without anyone reading it as
such: `fit: head 44px vs rows 76/76/76/76px`, four equal rows out of a fixture whose
excerpts are two long and two short.

The wide tier now declares `--headh: 44px` (the chrome strip: head + pager row) and
`--rowmin: 44px` (a floor, nothing more) and **dropped `--rowh` there entirely** — the base
token (40, 44 under `hover: none`) still owns the phone tier, and `narrowOk` now asserts
`getComputedStyle(#navPop)['--rowmin'] === ''` on the phone, so a rule that ever leaked into
the mobile tier turns a flag red instead of quietly resizing it.

**Measured at 1200×900 after the change:** a two-line row **75px**, a one-line row **55px**,
their difference **20px = exactly one line box of the excerpt**. The guard (`contentOk`)
derives the expected height from the live page's own arithmetic —
`padding 8/7 + n × 20px (words, line-height 1.6) + gap 3 + 17.4 (the time, 1.45)` — never
from a constant copied out of the CSS: 75.4 and 55.4 predicted, 75 and 55 measured.

**Proven to bite:** putting the fixed floor back (`min-height: 76px`) prints
`2 linhas 76px (quer 75.4) · 1 linha 76px (quer 55.4) · diferença 0px` and turns
`contentOk` false on its own name; restored by exact text, `nav` green again (25 flags,
36 s). The phone numbers in the same run stayed exactly what they were (rows 44, head 50,
one cut line, offsets 0.5px).

## 2026-11-23 — the desktop sidebar's collapse gets a roll (and the chat re-lays out ONCE)

Asked: «em desktop, dá para colapsar/expandir o sidebar … não tem animação, mas queria
colocar. Há duas hipóteses … (1) a janela do chat vai-se adaptando à redução do comprimento
disponível; (2) no início da animação a janela do chat fica com o comprimento total …
ao colapsar, a janela fica imediatamente do tamanho total; a transição do tamanho é feita
com um fade simultâneo. O sidebar desliza para dentro e para fora.»

**The choice was made with a number, not a preference.** A continuous width roll costs
what the chat's own machinery charges per frame: `syncMsgExtents()` re-measures every
bubble's plate extents (and writes two custom properties per bubble) on every width step.
`--scenario side` now prints that cost — it is a print, never a guard, because it is a
number and not a contract:

    30 bolhas:  frame ~9ms de média · layout forçado por passo ~1ms · um único salto 1ms
    200 bolhas: frame ~21ms de média (pior 28) · layout forçado por passo ~4ms · salto 4ms

~21ms per frame is over the ~16ms budget, and it grows with the session — which is exactly
the case one collapses the sidebar for. So option 2, and it is also the lighter one.

**The mechanism.** `rollSide()` in `app.js`: the panel is armed `aside.rolling` — which takes
it OUT of the flex row (`position: absolute`, `#layout` became its containing block) — and it
rides a `transform: translateX()` (composited, zero layout) for `SIDE_ROLL_MS` (200ms, the
same figure the drawer's transition uses). The chat therefore changes width **exactly once**
per toggle: at the START of a collapse (it is already at full width 100ms in, with the dip
running) and at the END of an expand (100ms in, it still holds the whole room and the dip has
_not_ started). The dip is `#chat.chatSwap`, a 150ms opacity pulse from .35 — a real
cross-fade would mean laying the chat out twice; the swap is one relayout, so it gets a
dissolve. `applySide()` is still the only painter of the state: the class, `aria-expanded`
and the button's verb flip FIRST and the roll is a transient on top of them, the same order
the sidebar groups roll on and for the same reason (the flip is what applies `display:none`;
a closing panel armed after it vanishes mid-flight). `#layout aside.rolling` out-specifies
`body.sideAway aside` deliberately, and says so in the CSS.

**Three guards, and each was shown to bite.**
- `rollOutOk` / `rollInOk` read the state MID-roll (100ms): the panel displayed with
  `.rolling`, ≥40px / ≥10px off home, and the chat wide / still full. Mutation: a `true ||`
  on the reduced-motion gate (no roll at all) turned both false while the geometry guards
  stayed green — an instant sidebar is precisely what those two exist to catch. Mid-roll
  positions across runs: -257/-94, -257/-63, -226/-63.
- `onceOk` counts the chat's widths per toggle with a second ResizeObserver (the print shows
  the list: `[870,1190]` collapsed, `[1200,880]` expanded). Mutation: the rejected design —
  the panel left in the row, shrinking in six steps — printed
  `[870,1190,923,976,1029,1082,1135,1190]` and turned `onceOk` false on its own name. A first
  attempt at that mutation was vacuous (it shrank an already-out-of-flow panel, so the chat
  never moved); it had to be rewritten to simulate the real alternative.
- `!/rolling/` in the end state: the resting look is CSS, not a half-state, and a second
  press mid-roll lands the first (`endSideRoll()`), as does a tier crossing
  (`reSide` → `endSideRoll(); applySide()`).

Also verified, because `#layout { position: relative }` is a page-global rule: every
absolutely-positioned thing inside `#layout` already had `main` (or `#composer`) as its
containing block, so the new one is used by the rolling panel and nothing else. `--scenario
all`: 23/23 OK in 229s (mobile numbers unchanged: rows 44, head 50, drawer untouched).
Reduced motion takes the early return in `rollSide()` — no classes added at all, so a load
and a reduced-motion user both get the instant swap.

## 2026-11-23 — second pass on the sidebar roll: the expand takes the final width at once

Follow-up on the entry above, asked by the reader: «ao expandir o sidebar coloca
imediatamente o chat na posição final, e não apenas quando termina o scroll». So the
asymmetry (room at the START of a collapse, at the END of an expand) went away: **both
directions land the chat's final box at the START of the slide**, and the panel rides after
it.

The mechanism changed shape rather than being tweaked: the collapse keeps the panel out of
the flex row (`.rolling.out` — that is where the room comes from) and an expand now **skips
`.out`**, so the panel stays IN the row, its slot occupied from the first frame, translated
off-stage and riding into it. In flow it never covers the chat; the empty slot is the page's
own background, the gutter a drawer slides through. Negative-direction overflow creates no
scroll area, so nothing widens the document (asserted: `scrollW <= innerW`).

Two things had to be learned the hard way, both now written next to the rule:

- **The transition must live on a class that survives the whole roll.** It was on
  `.rollingIn` (the offset class), and the rAF that starts the ride removes that class — so
  it removed the transition with it and the panel snapped home. Measured: `x=0` with
  `transition-duration: 0.2s` declared. Hence the split: `.rolling` carries the transition,
  `.out` the out-of-flow stage, `.rollingOut` only the offset.
- **A newly-displayed element has no BEFORE-style to transition FROM.** Forcing one reflow
  (`void as.offsetWidth`) is not enough for a box that was `display:none` until this task;
  the flip needs to land a frame *after* the from-state has been rendered — hence the nested
  `requestAnimationFrame` (both guarded by the same token). With one rAF the expand rode
  from a state that had never been painted.

The fixed 100ms sample was replaced by an **in-page series** (`armRide`: every 25ms for
320ms, `[ms, panel.left, chat offsetWidth, chat clientWidth, rolling?, dip?]`), for the
reason the harness already states: a mid-flight probe driven from CDP measures a roll that
has finished, and here the ride legitimately starts a frame or two after the press, so a
single instant cannot tell a late start from no ride (it printed `x=-7` for a panel that was
genuinely mid-transition, `transition-duration` 0.2s).

`rideRead` then asserts the contract over the whole window: inside the roll the chat held
**exactly one box width and it is the final one** (`[1200] final 1200` collapsed, `[880]
final 880` expanded), the panel was caught strictly between the two stages ≥2 times (7×
collapsed, 4× expanded — the ride exists), the dip ran, and the ResizeObserver count stays
at one jump per direction.

**The quantity is `offsetWidth`, not `clientWidth`** — the collapse printed `1190` inside the
roll and `1200` at rest: widening the chat re-wrapped the fixture so the list stopped
overflowing and its own vertical scrollbar (10px here) vanished. That is a consequence of the
new width, not a second move, so the box width is what the guard reads and the scrollbar
reserve is printed next to it (`barra do chat [10]px`) instead of asserted.

**Mutations run against the new guards** (restored by exact text, `diff` byte-identical to
the snapshot):
- no roll at all (`true ||` on the reduced-motion gate) → `0` samples inside the window,
  `rollOutOk` and `rollInOk` false, `onceOk` still true;
- the design the reader just replaced (the expand also gets `.out`, so the room returns only
  when the panel lands) → `UMA caixa e ela a final false ([1200] final 880)`, `rollInOk`
  false, with the print naming the two numbers.
- `onceOk`'s own proof (six in-flow shrink steps → `[870,1190,923,976,1029,1082,1135,1190]`)
  was run earlier the same day and still applies.

## 2026-11-23 — the ride became a keyframe animation (a batch-only flake was the proof)

The entry above shipped a `transition` + nested `requestAnimationFrame` for the panel's ride.
It was green solo and RED in a batch (`side+drawer+pin+bulk+composer`, twice in a row):
every 25ms sample of the expand read `x=0` while the classes, the dip and the single width
jump were all correct — the transition had been handed no previous painted state to ride
FROM, exactly the failure the previous entry says it fixed. One rAF of margin is not a
guarantee, and chasing frames is not a mechanism.

Replaced by `sideSlideOut` / `sideSlideIn` keyframes (`.rolling.goOut`, `.rolling.goIn`),
which carry their own from-state: the ride happens whenever the class lands, and
`rollSide()` lost the `void offsetWidth` read and both rAFs. `.out` was renamed `.lift`
(it says what it does to the flex row). Both classes are removed `SIDE_ROLL_MS + 40` after
the press, and `endSideRoll()` is the one door for a second press or a tier crossing.

Re-measured after the switch, in-page series (25ms cadence): the collapse rides `0 → -71 →
-131 → -226 → -257 → -296 → -307 → -319 → -320`, the expand `-297 → -249 → -136 → -94 → -41
→ -24 → -5 → -1 → 0`; the chat's box is at its FINAL value from the 25ms sample in both
directions. Two batched runs of the same batch that had gone red: 5/5 OK, twice.
`--scenario all`: 23/23 OK in 229s.

Mutation C re-run against the new code (the expand given `.lift` as well, i.e. the design the
reader just replaced): the ride guards stayed TRUE and only `UMA caixa e ela a final` went
false — `[1200] final 880` — which is the right division of labour: the panel can ride while
failing the thing that was asked for. Restored by exact text, `diff` byte-identical.

## 2026-11-23 — «a bolha que está a ser escrita aparece sem o texto anterior»

The report (from the running app, in Portuguese): reload the page while pi is writing an
answer and everything comes back right **except** that bubble — it starts where the reload
happened, the words written before it are missing, and they only come back with *another*
refresh, after the message has finished.

What the investigation ruled out, in order, each with a probe:

- the fold itself. A sandbox stub that streams text, thinking, a block that finished before
  the reload, and a running tool: all four shapes came back whole, with no duplicate and the
  tool card adopted by id. The client's merge path is not the bug.
- the fold having nothing to give. 45 polls of `/api/live_turn` against the REAL running
  session while pi wrote a message: 27 landed mid-block and each one carried the whole block
  (up to 580 chars at `contentIndex 1`, thinking at 0). The bridge folds correctly.
- **when** the page asks. The same log lines: `open=True parts=2 chars=246` at 12:01:16 and
  `open=True parts=0 chars=0` moments later. `grep 'live_turn:' webpi.log` on that session:
  61 of its 169 answers are `parts=0`. A page reloading into a long chat asks only AFTER its
  redraw (`restoreAsked` is armed by the redraw), and a redraw of hundreds of bubbles costs
  more seconds than the block takes to finish — and `message_end` drops the fold. So the
  answer most mid-turn reloads get is: nothing.

The client had exactly one door left and it was not being used: pi's own `text_end` carries
the *authoritative* content of the block, and the page's tail is its suffix. `thinking_end`
had always been treated that way; `text_end` never put a word on the screen. `closeLiveTextBlock`
now answers it — replacing the bubble only when `full` ends with what is on screen, and only for
the bubble whose `__idx` matches **in the same message**: `liveMsgEpoch` bumped at every
`message_start`/`message_end`, because `contentIndex` restarts at 0 per message and a bubble
left over from the previous one used to be a candidate.

The second half is knowing *this page* joined a block mid-way without a clock. pi sends the
block's `*_start` to nobody who was not there: a `text_delta`/`thinking_delta` for a
`contentIndex` whose `*_start` never arrived is the fact itself (`liveStarts` /
`liveMidBlock`), and it sets `liveJoinedMid`, whose door is the `fullResync()` that
`message_end` already owned. The 2 s `startedAt` comparison stays as the other, complementary
half (it catches a page that joined at a block boundary and missed whole blocks).

**What was tried and removed.** `liveMidBlock` also called `fullResync()` from inside the
fold answer, on the argument that `message_end` may already have happened by then (it has, in
the shape the log shows). `--scenario reload` went red and named it: the bubble came back as
**zero** bubbles — a redraw wipes the chat on the file's promise, and when the file does not
hold that message after all, the words are gone. The answer may only *claim* the fact; the
door stays `message_end`'s. Two probes were written for this and both were deleted, for the
same kind of reason: a stub that ends a block on a timer restarted its cycles under the
probe (a live bubble numbered from a cycle the measurement never joined), and a stub whose
`get_messages` sleeps invites the freeze-the-snapshot-at-request-time shortcut, which
manufactures a hole pi does not have — a probe may not manufacture the bug it is checking
for. The durable guard is `reload`'s act (10), which builds both shapes out of real
`message_update` events.

Mutation runs, each with the app restored by exact text afterwards (`cmp` byte-identical):

- `text_end` back to a no-op → `reload` red, and the print says it plainly: the bubble at the
  block's close is `"pia parte final que a pagina viu."` — the exact symptom, in a harness.
- the `liveMidBlock` signal removed → `reload` red with `flag=false`, and the two surviving
  bubbles read `"…primeiro bloco, que esta pagina nunca viu.ultimo bloco, so a cauda."`.

`--scenario reload` green; `--scenario core` 13/13 green in 92 s; `--scenario all` 23/23 green
in 234 s. The `order` red that appeared mid-way was this fix's own extra redraw, not a flake:
it went away with the redraw.

## 2026-11-23 — «Tokens:» e «Contexto:» a maiúsculo e a negrito no sidebar

Pedido: as duas linhas de números da sessão activa diziam «tokens: …» e «contexto: …%» a
minúsculo e tudo no mesmo peso; o leitor quer o rótulo destacado e o número discreto.

`paintStats` passou a construir cada linha com `statLine(lblKey, valKey, vars)` — dois nós,
um `.slbl` e um `<span>` de valor, com **um text node de espaço** entre eles (dois nós sem
ele copiam «Tokens:1.1M in»). Os dicionários perderam `stats_tokens`/`stats_context` e
ganharam quatro chaves (`…_lbl` / `…_val`) por idioma: `Tokens:`/`Tokens:` e
`Contexto:`/`Context:` — o jargão «tokens» e o «in / out» ficam como estavam, porque são
palavras que o pi escreve, não frases nossas.

O peso é o passo único da app (`#stats .slbl { font-weight: 600 }`), não o 700 do `<b>`: o
harness lê o número do `app.css` e compara-o com o peso computado, por isso uma regra que
deixe de bater ao seu próprio selector aparece como 400 e vai vermelho. Medido no `nav`:
rótulos `["Tokens:","Contexto:"]` com peso 600/600, números 400/400, espaço depois do rótulo
`true`, e no outro idioma `["Tokens:","Context:"]` também 600 — a troca de idioma re-diz as
duas linhas (`stSwap`), maiúsculas e a negrito. As linhas continuam uma linha cada
(35px = 2 × 17px): o negrito não as quebrou.

Mutação: tirar a regra do `app.css` → `stLblW=false`, `stSwap=false`, cenário `nav` vermelho;
CSS restaurada por texto exato, `cmp` byte a byte.

## 2026-11-23 — o README voltou a ser uma introdução (463 → 178 linhas)

Pedido: «demasiado verbose para algo que deverá ser uma introdução à app» e, a seguir,
o registo exato: «basta *Lista de mensagens do utilizador — carregar numa mensagem leva a
janela para lá*. Explicar como abre e fecha é mecânica, não o feature; dizer que é
diferente entre telemóvel e desktop é redundante — haver versão telemóvel já é um feature.»
O teste escolhido para cada frase: «sou um utilizador novo, porque é que isto me
interessa?»

O que passou a valer no README: **uma linha por feature, do lado de quem usa** — 20
features, 7 a 25 palavras cada (eram 142 de média). Saíram de lá a justificação, as
medições e a mecânica: modais e Esc, `margin:auto`, 420px/680px/90vh/44px, `px/frame`,
`contentIndex`, `isStreaming`, `der_to_jose`, `--grow-max-lines`, os ~21 ms/frame, os tiers
do harness e a lista anotada de 18 ficheiros em `tools/`. Ficaram as três coisas que um
README deve dizer: o que a app faz, como se corre, e o que **não** está defendido (a
secção de segurança encurtou de 721 para ~200 palavras e manteve o aviso, o túnel e a
lista do que fica de fora — isso é responsabilidade, não verbosidade).

**Nada de evidência se perdeu, e isso foi medido antes de cortar**: 19 fatos distintos do
README antigo foram procurados nos outros dois documentos e todos já lá estão — `1600px`,
`17em/42vh`, `420px`, `90vh`, `44px`, `aria-current`, wake lock, `16px` do iOS, `downscale`,
`commonpath`, `toolCallId`, `beatAge`, RFC 8291, Doze, `contentIndex`, `unlinked inode`,
«manufactures a loopback origin», a compat mouse tail e `margin:auto`. As duas exceções
ficam registadas aqui, porque não estavam em lado nenhum: **os verbos RPC por trás dos
pickers do sidebar são `get_available_models` e `set_thinking_level`**, e as duas chaves de RPC que os *pickers* do sidebar usam, **`get_available_models` e
`set_thinking_level`** — nomes que não estavam em nenhum documento e que agora ficam
neste.

Dois números saíram **por apodrecidos, não por verbosos** (a cura foi deixar de os
afirmar, não atualizá-los — foi assim que apodreceram uma vez):

- «o shell tem ~448 KB»: medido nos `ASSETS` do `sw.js`, é **~498 KB** (index 29,6 +
  app.css 84,6 + app.js 294 + vendor 83,8 KB) — o `app.js` cresceu e o número ficou
  para trás. Os «16 KB» das duas imagens da notificação estão certos.
- os tempos do harness no README («core ~2.5 min», «all ~6 min») contra os 87 s e 224 s
  medidos e escritos no AGENTS.md.

O README diz agora que muito do webpi foi escrito **dentro do webpi**. Sonda, se algum dia
se citarem contas: contar `message.role` nos JSONL de
`~/.pi/agent/sessions/--home-zepedro-Projectos-webpi--/`. Medido hoje: 15 sessões,
603 mensagens de utilizador, 6 616 do assistente, 60 MB — números que mudam na próxima
sessão, por isso continuam de fora do texto.

Verificação: zero — nenhum teste lê o README (`node --check`, `check_i18n.mjs` e o
`uitest` não o tocam). O único trabalho foi o grep de preservação acima, feito **antes** de
substituir o ficheiro.

## 2026-11-23 — o mapa de globais voltou a ser honesto; os comentários deixaram de copiar o AGENTS.md

**O mapa.** `app.js:3-97` diz «the owner is the authority» e fecha com «a new top-level
mutable belongs here, or it rots». Estavam fora **quatro**: `sideRollTok` (o token de
entrega do roll da sidebar), e três contentores mutáveis — `sliding` (os `details` a meio de
um roll: uma mudança de altura enquanto um roll decorre não é um scroll humano),
`runningExec` (as entradas cujo cronómetro o summary ainda conta; é onde `syncLiveTail`
registra a carta que um redraw recriou) e `completedIds` (os ids que o pi já terminou — o
dedupe do replay SSE, com teto, o mais velho sai). Entraram um por linha, no grupo de quem os
possui. Agora verifica-se: **66 `let` + 7 contentores mutáveis de topo, 0 fora do mapa**
(a mesma deriva que a auditoria apanhou com cinco nomes, três meses antes).

**Os comentários.** Dez blocos re-narravam regras que já vivem no `AGENTS.md` — a terceira
cópia da mesma doença que o README tinha. A regra que ficou: **o comentário leva a invariante
local mais uma seta para a secção do AGENTS; a evidência que só existe no código (as
citações do utilizador, as medições, as datas) fica no código; o que já estava nos docs
sai.** Encurtados: o mundo do hover do ⋯ (34→25 linhas), o `pressAction` (16→8), o
`restoreLiveTurn` (15→10), o `syncOpenBubbles` (11→8), o `re-anchor` (14→12), o `chatDrawn`
(13→11), o `offlineOrReload` (9→8), a velocidade dos grupos e as suas três regras
(31→20), a arte das setas do menu (10→9). O ficheiro perdeu 37 linhas; as linhas de
comentário que partilham ≥7 palavras corridas com os docs foram 266 → 244 e **nenhuma linha
é literalmente igual a uma linha dos docs**. A métrica fica acima de propósito: as citações
do utilizador continuam partilhadas de propósito, e é a duplicação de *regra* que se quis
matar, não a de *frase*.

O que saiu do código e onde está (cada bloco ficou com a seta correspondente): as duas regras
do `pressAction` (a ação corre em todo o `pointerdown` seja qual for o `pointerType`; o
engolidor arma-se no `pointerup`) → AGENTS, *the kebab (⋯) and the bulk menu*; «entrar no
botão abre, sair do botão ou do painel fecha ao fim de `BULK_HOVER_CLOSE_MS`» → a mesma
secção; os três tiers do *re-anchor* com `PREFIX_FLOOR`/`DEEP_FLOOR` → AGENTS, *re-anchor
dedupe*; as três regras dos grupos e a ordem das fatias → AGENTS, *two big groups*; o
born-parked/`chatDrawn` → AGENTS, *the live turn* / *a refresh parks live things*; o
*auto-reload* uma vez por separador → AGENTS, *the offline shell*; a grelha de meia-unidade da
seta → AGENTS, *icons and drawn glyphs*. **Risco assumido e escrito aqui: a seta só vale
enquanto a secção existir no AGENTS.md.** Se algum dia o AGENTS for encurtado, estes
comentários passam a ser a única cópia — e a ordem tem de ser encurtar o código-commentado
*depois* de mover a regra, nunca antes.

Verificação: `node --check` e `check_i18n` (182 chaves × 2, sem mortas) chegavam — foram só
comentários — mas o `uitest` **lê o texto de `app.js`** à procura de tokens
(`GROUP_MAX_PX_PER_FRAME`, `GROUP_ROLL_MAX_MS`, `GROUP_ROLL_MIN_MS`, `BULK_FADE_MS`,
`EXCERPT_WIDE/NARROW`), por isso correu `--scenario groups+bulk`: **70 s, os dois verdes**, e
os sete `const` que o harness lê continuam intactos (verificado por `grep` antes da corrida).

## 2026-11-23 — `git init`, e a pasta `tools/glyph_backups/` deixa de existir

O item B1/H1 da auditoria («Não há repositório git… recomendado antes de qualquer outra
mudança») estava **adiado pelo utilizador** desde a auditoria, no mesmo dia. Foi feito:
ramo `main`, 50 ficheiros, primeiro commit `84c043d`, `webpi.log`/`webpi.pid`/`config.json`/
`__pycache__/`/`old_logs/` verificados fora de palco antes do commit (o `.gitignore` já estava
correcto desde sempre). Consequência nas regras: **a reposição de uma mutação passa a ser
`git checkout -- <ficheiro>` depois de a commitar**, e `git diff` é a prova de que a reposição
é byte-a-byte — mas a regra do «texto exato» continua dentro da mesma corrida, porque o que a
mutação de um cenário estraga é o *trabalho da vez*, não o do commit anterior.

O `tools/glyph_backups/` ficou com **um ficheiro** (`nav-2025-11-21-antes-da-fase.svg`, o
glifo do nav antes da mudança de fase) apesar de a regra dizer que a pasta está vazia por
desenho — ficou lá porque enquanto não havia git não havia outro sítio onde guardar a arte
substituída. Com git passou a não haver razão nenhuma: o ficheiro foi apagado e a pasta
também, e a regra do AGENTS.md passou a apontar para `git show HEAD~1:static/<ficheiro>`.
Está no histórico do commit anterior, por isso é recuperável: `git show
84c043d:tools/glyph_backups/nav-2025-11-21-antes-da-fase.svg`.

## 2026-11-23 — as três portas das bolhas passam a uma (`bubbleDoors`)

O `app.js` media 5 262 linhas, **zero código morto** (funções, ids, chaves i18n — verificado
quatro vezes), e a única duplicação que era risco de *correção* eram as três portas de cada
bolha colapsável — `__closeIfHidden`, `__openAuto`, `__bulk` — escritas **três vezes** (a carta
de tool em `toolCard`, a razão vinda do ficheiro em `addThinkingMd`, a razão viva em
`startThinking`): 59 linhas, ~40 quase idênticas, e a única diferença real era *onde* morava a
bandeira do dono (as cartas de tool guardavam-na numa máquina de estados de fecho `state ∈
{initial, user, closed}`, as de razão em `det.__user`) e *se* o corpo era pintado na primeira
abertura (`materialize`).

Ficou uma porta só, `bubbleDoors(el, det, { paint, noAutoClose })`. Só dois factos diferem por
kind e são os dois que se passam: `paint` (a porta do corpo *lazy* — uma bolha nascida viva não
tem corpo *lazy*, pintou-se a streaming) e `noAutoClose` (a opção «💭 raciocínio sempre
visível», que proíbe o mundo automático por completo). A bandeira do dono passou a ser **uma
para todos**: `det.__user`, que já era escrita pela interceção central do clique no `summary`
para *todas* as bolhas — a máquina de `state` das cartas de tool lia uma segunda bandeira que
ninguém mais lia. A máquina desapareceu; o `toggle` listener fica só com o que ele sabe fazer
(um card fechado já não pode sair da janela, por isso devolve o `toolWatcher`; o `__openAuto`
de um redraw re-arma-o).

−20 linhas; e o ponto não é o tamanho, é passar a haver **um** sítio onde as regras do
`AGENTS.md` («a redraw re-opens what the live chat had open», «a bulk change is human intent»,
«o auto-fechar poupa a bolha do fundo») são escritas.

Prova de que as guardas mordem no sítio certo (a regra da casa: uma afirmação de que uma
guarda funciona vem com a mutação que o mostra): tirar só o claim partilhado
(`det.__user = true` no `__bulk`) → `bulk` vermelho em 40 s com quatro flags nomeadas, entre
elas «o auto-fechar desfez o pedido do leitor: as tools voltaram a fechar-se ao sair da
janela» — exatamente a regra que a duplicação podia desatar. Restaurado por texto exato (o git
não servia aqui: o `checkout` levar-me-ia o trabalho da vez), `grep` a dizer que a mutação não
ficou, e o `git diff` fechado em exatamente 6 *hunks* em 4 sítios (+46/−66).

Verificação: `--scenario core` **13/13 em 92 s**; `sep pin bulk groups` **4/4 em 76 s**; e com
a mutação desfeita `lazy sep groups bulk` verde em 81 s (0 linhas `PROBLEM`). O `--scenario
lazy` foi acrescentado à segunda fornada de propósito: é o que afirma que abrir materializa —
a diferença que o `bubbleDoors` passa por parâmetro, e portanto a que uma porta única tinha
mais hipóteses de esconder.

## 2026-11-23 — `--scenario windows`: a primeira guarda que fala com o SERVIDOR

O README passou a prometer as duas janelas (telemóvel ↔ PC, trocar a meio de um turno sem
refresh). A promessa é verdadeira (`server.py:1023-1032` retransmite cada `prompt`/`steer`
como `peer_prompt` marcado com o id da janela; `server.py:644` envia cada evento do pi a
**todos** os subscritores; `PiBridge` tem um só pi) mas **não tinha guarda nenhuma**: nem o
`peer_prompt` nem um segundo `EventSource` apareciam uma vez sequer em `uitest.mjs`.

`windows` (tier `area`, 19 s) é o primeiro cenário que **não injeta na página**: levanta um
segundo sandbox com `pi_bin = tools/pi_settle.py` (o único stand-in que settle) e abre uma
segunda página — um segundo target CDP com WebSocket próprio — porque injetar um evento dentro
de uma página não prova nada sobre um broadcast que ela nunca teve de atravessar. Afirma: o
prompt escrito em A aparece em B (uma bolha, com a imagem que ia com ele, `img.att` ≥ 1), A
não recebe segunda cópia da sua própria mensagem (o `data-lbl` do cabeçalho é `who_user`, lido
pela chave que o `putLbl` carimba), um `steer` ecoa em B com a chave `who_user_steer` e não
volta a aparecer em A, e o turno do pi (`agent_start`/`agent_settled`) chega às duas páginas
que nada escreveram.

Três lições de harness, todas de sítios onde a medição era cega, não a app:

- **uma sonda que não consegue ver a sua própria pré-condição lê-se como «a app perdeu
  isto»**: a primeira versão procurava `streaming === true` em B com um poll de 250 ms, mas o
  `pi_settle` emite `agent_start` e `agent_settled` seguidos — o estado transitório cabe
  fora da janela de medição e o flag ficava sempre false. O instrumento honesto passou a ser
  um contador do que o link **entregou** àquela página (um wrapper em `handlePiEvent`, que o
  ficheiro clássico permite porque o nome é global), e o `streaming` ficou informativo.
- **comparar rótulos pelo texto não os distingue**: em inglês «user · steer» **começa** por
  «user», por isso a negação «não é o rótulo normal» era sempre falsa e o cenário ficou
  vermelho com a app certa. Passou a comparar a chave carimbada (`data-lbl`), que também vale
  no outro idioma.
- **um segundo alvo CDP precisa do mesmo desembrulho que o primeiro**: a resposta CDP mete o
  resultado do `Runtime.evaluate` em `r.result.result`; ler `r.result.value` devolve
  `undefined` para **todas** as sondas e o cenário ficava a medir nada, com os «want» ao lado
  a parecerem queixas da app — a mesma família de guarda vazia que o `AUDIT.md` registou.

Prova de que a guarda morde: tirar só o auto-ignore do eco (`if (e.client === CLIENT_ID)
break;` → `if (false) break;`) → `windows` vermelho com `own=false`, `steer=false` e
`n=2` na janela emissora — exatamente a regra que o README promete. Restaurado por texto
exato, `git diff static/app.js` vazio depois.

Custo realçado na tabela do AGENTS.md: `--scenario all` passou a **247 s com 24 guardas**
(medido hoje, corrida completa, 0 PROBLEM).

## 2026-11-23 — `handlePiEvent` passa a tabela do protocolo (273 → 80 linhas)

Era o único corpo >200 linhas do `app.js`, e a análise da estrutura tinha dito que não era
esparguete: é um despachador com 12 casos, um por tipo de evento do pi. O problema era o
tamanho dos corpos — `message_update` 79, `webpi` 41, `message_end` 55, `compaction_end` 24 —
escondidos dentro de um `switch` que já ia em três ecrãs.

Saem os quatro maiores, **byte a byte**, para `onBridgeEvent` (40), `onAssistantUpdate` (78),
`onMessageEnd` (54) e `onCompactionEnd` (22). Ficam inline `agent_start`, `agent_settled`,
`message_start`, `response`, os três `tool_execution_*` e `compaction_start` — corpos de uma a
três linhas, que ganham uma moldura e nada com ela. O dispatcher fica com 80 linhas e lê-se
como o que é: a tabela dos doze tipos, com a autoridade do link à frente.

Única coisa alterada dentro dos corpos: `break` → `return`. Um `break` de `case` era o FIM
daquele corpo e não havia nada depois do `switch`, logo é a mesma instrução — dois sítios, o
`if (!am) break;` do stream e o auto-ignore do eco multi-janela (`e.client === CLIENT_ID`). A
prova de que o movimento foi movimento e não reescrita está no asserção do script: cada corpo
movido volta a aparecer no ficheiro com o texto **original** (com os `break` repostos), uma
única vez, e `node --check` passa.

O que fica no dispatcher é decisão, não resto: `clearOffline()` e `lastEventAt` são o que faz
um link contar como vivo (`sseStale` lê `lastEventAt`), por isso nenhum handler pode passar a
ser o sítio que regista a vida do link.

**A lição cara está na regra do AGENTS.md, não aqui:** para desfazer uma mutação usei
`git checkout -- static/app.js` — e o `checkout` desfaz o ficheiro **inteiro**, incluindo o
*move* da vez, que ainda não estava commitado. A mutação tinha feito o seu trabalho
(`onCompactionEnd` neutralizado → `compact` vermelho com «pager, compaction cards or fading
notices missing», a provar que a peça mordida é a certa); o reflexo é que custou o
re-trabalho. O *move* foi reaplicado por script determinístico com as mesmas asserções, o
que é uma sorte que não se deve repetir: **ou se commita antes de mutar, ou se desfaz a
mutação por texto exato.** A regra antiga («restaurar por texto exato, nunca por `cp` de
snapshot») tinha exatamente a mesma forma; voltou a ser preciso tropeçar nela uma vez.

Verificação: `node --check`; `--scenario core` corrido **duas vezes**, 0 `PROBLEM` (92 s);
`--scenario windows` 7/7 flags (19 s, e é o que atravessa o `onBridgeEvent` real, porque fala
com o bridge e não com `handlePiEvent` injectado); e `--scenario all` **24/24 em 247 s** — o
mesmo total de antes, por isso o movimento não custe nada para correr.

## 2026-11-23 — sonda de duplicação (`tools/dupprobe.py`) e o que ainda sobrepõe

**A ferramenta nasceu de um erro meu.** Para medir «quanto do comentário é o AGENTS
reescrito» escrevi um *probe* descartável que reconstruía o conjunto de *7-grams* dos docs
(≈50 000 entradas, com `norm(docs)` repetido) **dentro do ciclo por linha**. Com um
`HISTORY.md` de 3 400 linhas isto é quadrático: esteve **cinco horas** a pensar num trabalho
de 0,06 s. A versão fixa, agora em `tools/dupprobe.py`, constrói o conjunto **uma vez** e
corre em 0,064 s. Como o número está escrito neste ficheiro (266 → 247), a sonda passou a
ferramenta: é a porta para a afirmação se voltar a ser feita.

O que a sonda conta: `app.js` tem 384 blocos de comentário, **241 linhas** partilham ≥7
palavras normalizadas com os docs, 67 blocos com ≥2 dessas linhas.

O corte desta vez não foi «encurtar comentários»: foi tirar **auto-duplicação** — a mesma
regra escrita duas vezes no mesmo bloco. Três casos reais:

- `syncOpenBubbles`: «History is born CLOSED … one door after every redraw» dito e logo a
  seguir «The redraw paints history CLOSED; whatever the reader actually meets must come
  back open»;
- *hover* do ⋯: a justificação `pointerType` vs *media query* escrita **duas vezes** com
  palavras quase iguais, a 15 linhas de distância;
- o nome da sessão activa: «The active session's name is TWO things…» e logo «the NAME of the
  session is the file it is saved in, and nothing else».

9 blocos reescritos, −29 linhas, 247 → 241. **Parei aqui de propósito e digo porquê:** o que
sobra são na sua maioria **registos** (citações do utilizador, datas, «measured 0.406px»,
«1 run of 3»), que é onde a casa quer que vivam; e a métrica de 7 palavras não distingue
registo de retratamento — encurtar mais seria reescrever prosa para agradar à sonda, o que
piora o vocabulário dos comentários. A sonda imprime os blocos; quem decide é um humano.

**Nenhuma prova se perdeu, e isso foi verificado, não suposto:** do *diff*, cada citação
«…», data, *backtick*, número com unidade e `--scenario X` das linhas removidas foi procu-
rado no ficheiro actual e no `AGENTS.md`; **0** desapareceram. O verificador teve um falso
positivo meu (procurava o token **com** a pontuação de envoltura — `«💭 raciocínio sempre
visível»`, `` `restoreAsked` `` — quando no código essas menções não a têm), o que é a
lição inversa da mesma regra: uma verificação conta pelo que procura, não pelo que queria
encontrar.

Verificação: `node --check`; `net nav groups bulk composer lang` **6/6 em 126 s** — estes
seis porque são os que leem `app.js`/`app.css`/`sw.js` como TEXTO (linhas 1810/1823/3426/
4050/4659/4788/5467/5765 do harness), que é a única forma de um corte de comentário partir
algo.

## 2026-11-23 — `tools/servercheck.py`: as guardas de segurança passam a ter corrida, e a primeira apanha um buraco

**O vazio.** O harness conduz o cliente através do browser; nenhum cenário nomeia
`/api/delete_session`, `/api/browse`, `/api/mkdir`, `/api/stop` ou `/api/sessions`, e nenhum
nomeia `commonpath` nem `realpath`. É exactamente no verbo destrutivo que o `AGENTS.md`
descreve mais maquinaria (realpath dos dois lados → `commonpath` → só `*.jsonl` dentro da
raiz → symlink que resolve para fora recusado → directório recusado → `force: true` para a
sessão em curso, com o pi parado antes do unlink). Nada disso tinha sido alguma vez
executado. Forma copiada do `tools/live_fold.py`: `server.py` verdadeiro numa caixa de
 `/tmp`, conduzido por HTTP cru, sem browser.

**35 verificações verdes.** As que interessam ao desenho de segurança:

- `Host: evil.example` → 403 (anti DNS-rebinding); `Origin: https://evil.example` num POST
  → 403; `Origin` de loopback → 200, porque é o túnel que fabrica a origem de loopback e, com
  ela, o service worker e o push;
- `/static/../server.py` e `/static/../config.json` → 404 e **sem fonte no corpo**;
- `session_times`: um ficheiro fora da raiz **não vaza** (o marcador `tc-OUTSIDE-LEAK` não
  aparece na resposta), `/etc/passwd` não é `.jsonl` → nada devolvido, e o ficheiro legítimo
  responde com os seus 2000 ms — porque uma guarda que só sabe recusar nunca apanha um
  confinamento partido para o lado contrário;
- `delete_session`: não-`.jsonl`, fora da raiz, symlink para fora, directório chamado
  `adir.jsonl`, caminho absoluto → recusados, **e a vítima continua viva** em cada caso; o
  legítimo apaga; a sessão ACTIVA sem `force` → 409 `active_session` e o ficheiro fica; com
  `force` → apaga, `stopped: true`, e o bridge morre mesmo (verificado por `/api/status`);
- corpo: `Content-Length: banana` → 400; 9 MB → 400 **respondido antes de os bytes serem
  lidos** (a asserção manda só 1 MB dos 9 e mesmo assim há resposta);
- push: `http://`, literal de IP, `.local`, `[::1]` → 400; endpoint verdadeiro → 200;
- `/api/browse` e `/api/mkdir`: **abertos por desenho** — asserido, para que uma futura
  «simplificação» que os confinar seja apanhada — e o `browse` continua a exigir `Host` de
  loopback (403 com Host falso). O `name` do `mkdir` não pode levar separador: `../evil` →
  400 e nada criado fora; `já existe` → 409.

**O achado (`body_negative_length_answers`).** `Content-Length: -5` passava pelo guarda de
parse (que só apanhava o não-inteiro) e o tecto, e ia ter a `self.rfile.read(-5)`:
`ValueError: read length must be non-negative or -1` em `server.py:876`, o thread do pedido
morria, o cliente **não recebia resposta nenhuma**, e o *traceback* caía na `webpi.log` — que
é o instrumento com que se lê uma reconexão. Num POST do cliente isto arma o *timeout* de
15 s, a repetição e o resto. Não é buraco de segurança (o limite é o *bind* de loopback e o
guarda de `Host`/`Origin`); é um buraco na guarda **documentada**. Um `if length < 0:` fecha-o.
Prova de que morde: guarda removida → exatamente `35 checks, 1 failed — body_negative_length_answers`;
reposta → 35/35.

**Higiene da sonda, escrita como verificação (`probe_harmless`).** O `PushHub` guarda o
`push.json` **ao lado da chave VAPID** (`~/.config/webpi/` por omissão): uma caixa que só
sobrescrevesse `sessions_dir` teria escrito uma subscrição na instalação **real**. A caixa
sobrepõe os dois e a sonda compara o armazém real antes/depois. E não toca em nada que não
tenha lançado: três servidores de caixas `/tmp/webpi_liverace_*` de há 28 h (órfãos, `ppid=1`,
cwd apagado) estavam agarrados às portas — mortos por PID explícito, com o padrão exacto do
caminho impresso antes de cada `kill` (a mesma forma da regra do `webpi.sh stop`).

**Contagens que apodreceram (o item 4 da revisão):** `tools/check.sh` dizia «the whole suite
(all **23**)» — são 24 desde que entrou `windows`; e `docs/AUDIT.md` §H.1 ainda dizia
«`git init` — adiado pelo utilizador», quando o repositório existe desde `84c043d` nesse
mesmo dia. O `check.sh` passa também a correr `tools/servercheck.py` na classe `server`, e o
`AGENTS.md` nomeia a sonda na linha da tabela de verificação e na lista de sondas.

Verificação: `python3 -m py_compile server.py`; `tools/servercheck.py` **35/35**, mais a
mutação acima; nada foi reiniciado — a correção do `_read_body` só vale para o processo que
corre quando o `server.py` for reiniciado (e reiniciar mata o pi desta sessão, por isso fica
para o utilizador decidir a altura).

## 2026-11-23 — `marked` 12.0.2 → 18.3.0: o motivo por que estava preso revelou-se falso quando medido

O `docs/AUDIT.md` §H.3 dizia «`marked` fica em 12.0.2 **de propósito**: são seis *majors* de
mudança de forma do HTML que o CSS e as guardas leem». Era uma razão plausível nunca medida.
Medida: **não há mudança de forma que interesse aqui.**

Duas sondas, ambas ficaram em `tools/` porque as afirmações de baixo vivem nelas:

- `tools/markdiff.mjs` — um corpus de 49 blocos do que o pi realmente produz (tabelas com
  alinhamento, task lists, cercas com/sem linguagem, CRLF, escapes, HTML bruto, setext,
  listas aninhadas, referência de links, string de 400 chars, RTL) renderizado pelos dois
  builds, **bloco a bloco** (a primeira versão comparava por índice de linha e o separador de
  blocos deslocava tudo: parecia 117 linhas alteradas quando eram as mesmas deslocadas).
  Resultado: **4 de 49 blocos diferentes, zero marcas novas, zero marcas que desaparecem.**
  Os quatro: (1) `> ` + cerca de código — o **12 produzia `<pre><code class="language-js">`
  VAZIO e punha o texto a escape como `<p>` fora da citação**; o 18 mete o código dentro da
  citação, que é o comportamento certo, ou seja, o salto **conserta** uma coisa que estava
  partida neste app; (2) `&#39;` ↔ `&#x27;` e (3) `&#8212;` ↔ `—` — mesma grafia de escape,
  mesmo carácter, e o DOMPurify re-serializa de qualquer maneira; (4) espaços iniciais de uma
  continuação tabulada agora preservados, que num `<p>` colapsam na renderização.
- `tools/markshot.mjs` — a metade visual, decidida por pixels: o mesmo corpus com o **CSS real
  da app** (`app.css`) e o markup real (`.msg` / `.md`), renderizado por cada build, com o
  DOMPurify no meio, capturado em Chromium headless a 520x1400. Com o bloco 7 (a citação com
  código, o único que muda) removido do corpus: **PIXELS IDÊNTICOS**, e a contagem de tinta
  diz que a página não estava em branco (2 182 938 px, 216 linhas distintas). A prova de que
  o guarda de tinta morde: corpus esvaziado → 10 linhas distintas e o probe **recusa-se** a
  dar o veredicto (`exit 1`) — comparar pixels de duas páginas vazias seria a guarda vazia
  que o AGENTS.md proíbe.

**O que mudou no repositório, e porque o nome do ficheiro mudou:** a 18.x **já não publica
build minificado** — o tarball traz `lib/marked.umd.js` (55 534 bytes, não minificado) e
`lib/marked.esm.js`. Foi escolhido o UMD publicado, **byte a byte** (`sha256` do ficheiro em
`static/vendor/marked.umd.js` = `f8c7f128939415995e2219e8a84bec42fab27f5980d22e361339e6901da5eadf`,
igual ao extraído do tarball cujo `integrity` do registo bateu: sha512 base64
`ed8zmPXlBb3UfGXN5iHMQyMhFpdqLgoV5umUXx/Q1R+FW3q8VpqpyoKUwlENL9appo2UMvNLURDVaT3AMOryGA==`,
`shasum` `6d5806657a56567edc9e25beb436b9053b1738ea`). Não se minificou à mão: um ficheiro
de vendor que não é o artefacto publicado não se pode verificar contra o npm, e é assim que
um vendor apodrece. Os +20 KB num app de loopback com a shell em cache não são custo nenhum.
Consequências em cadeia, todas no mesmo commit: `index.html`, o `ASSETS` do `sw.js`, a lista
que o cenário `net` compara com a cache, e a linha do README que dizia «marked.js 12.0.2».
O `SHELL` passou a **v5**: a cache antiga guardava um URL (`marked.min.js`) que deixou de
existir, e a limpeza no `activate` é a porta de reforma documentada.

Não se shipu o `marked.umd.js.map` (228 KB): o `//# sourceMappingURL` no fim do UMD fica
inerte para um browser sem devtools aberto, e um `.map` sem entrada no `CACHEABLE` seria
mais um 404 offline para explicar. Escolha registada aqui de propósito.

Verificação: `net lang resync merge real` **5/5 em 43 s** logo a seguir à troca; depois
`--scenario all` **24/24 em 248 s** com `--shots` (a troca de renderizador é mudança de
forma, por isso o tier inteiro, não o `core`). O `app.js` não mudou uma linha: só usa
`marked.setOptions({breaks:true})` e `marked.parse()`, ambos vivos nas duas versões.

## 2026-11-23 — `do_POST` (156 → dispatcher + 9 handlers) e a cache dos previews de sessão

### A tabela do POST

Onze… nove rotinas dentro de um `if route ==` de 156 linhas passaram a `on_beat`,
`on_subscribe`, `on_unsubscribe`, `on_push_ack`, `on_launch`, `on_command`, `on_mkdir`,
`on_stop`, `on_delete_session`. Movimento **byte a byte**: só a indentação mudou (corpo a
12 → corpo a 8), e a contabilidade é asserção no script — as únicas linhas do original
que deixaram de existir são os nove cabeçalhos `if route == "…":` (passaram a uma linha),
e as 23 novas são todas ou tabela ou `def on_` ou comentário. Não havia um único
`break`/`continue` no meio dos corpos, por isso não houve nada a converter (ao contrário
do dispatcher do cliente, onde dois `break` de `case` tiveram de virar `return`).

A primeira tentativa estava errada e a contabilidade disse-o **antes** de correr seja o
que for: a linha final `self._json({"error": "not found"}, 404)` fazia parte do corpo da
última rota, foi desindentada para nível de `class` e duplicada; o sandbox nem subiu
(`NameError: name 'self' is not defined`, linha 1163). Refeito do snapshot com o corte
na âncora certa.

### O achado caro: `core` nunca atravessou uma rota POST

Tirei a linha de dispatch do `/api/command` e corri o `core` para provar que a verificação
morde. **Ficou 13/13 verde.** O tier `core` conduz o cliente *injentando* eventos pi no
`handlePiEvent` da página — nunca manda um prompt pelo servidor. Logo, durante todo este
tempo, um `core` verde nunca disse nada sobre as rotas POST. A mesma mutação no `windows`
(o cenário que insiste em falar com o servidor) põe-no vermelho na hora:
`flags up/echo/img/own/who/steer/stream: true/false/false/true/false/false/false` +
«echo missing/doubled, images lost…». Prova de uma rota: `tools/servercheck.py` (41, com
nome por rota) ou `--scenario windows`. Nunca o `core`. Uma linha nova no AGENTS diz isto.

### A cache dos previews (o custo, medido dentro da sonda)

`list_sessions()` lia e parseia todas as linhas de cada `*.jsonl` do directório. Neste
projecto: **196 ms por pedido** (15 ficheiros, 64 MB), pagos a cada troca de sessão e a
cada `agent_settled`. A divisão natural: o `stat` é barato e tem de estar fresco; o que
custa é o parse — `session_meta(f, st)` guarda `(mtime, size, meta)` por caminho. Correcto
porque os ficheiros de sessão do pi são **append-only**: bytes não se movem por baixo
deles; um rename ou uma volta nova são appends, movem mtime e size, e aparecem no pedido
seguinte. Um falhanço de leitura nunca é cacheado; directórios `*.jsonl` continuam
saltados; acima de 4000 entradas caem os caminhos que deixaram de existir.

Na sonda, `sessions_repeat_is_not_a_reread` imprime o custo em vez de o afirmar:
**frio 23,2 ms · quente 0,4 ms** (fixture novo de 4 MB sem preview a encontrar, que é o
pior caso). As duas verificações do contrato são **opostas exactas**, e as duas mutações
mordem cada uma na sua:

| mutação | vermelho |
|---|---|
| a cache ignora a chave (`if hit:`) | `sessions_cache_follows_an_append` |
| a cache removida (`if False:`) | `sessions_repeat_is_not_a_reread` (17,6 ms vs 31,1) **e** `sessions_cache_holds_when_bytes_dont_move` |

Dois erros de pressuposto **meus**, deixados escritos na sonda: (1) trocar «primeiro
pedido do utilizador» por «segundo pedido do utilizador» encolhia o ficheiro um byte, o
que movia a chave e tornava a leitura fresca CERTA — a verificação estava vermelha por
culpa do probe; agora muda um carácter e o comprimento é asserito; (2) tentar provar o
«follows an append» num ficheiro que já tinha nome — a varredura pára quando tem preview
E nome, portanto nada provava; passou a existir um fixture sem nome, que é também o ramo
que skimma megabytes de linhas de mensagem como texto cru.

### Aresta do harness corrigida

`--scenario core+windows` corria **um** cenário em silêncio: a selecção só expandia um
tier quando ele era a escolha inteira, mas a validação aceitava o nome do tier dentro da
lista como «conhecido» — ficava `{core, windows}`, nenhum cenário bate com `core`, e 13
guardas não corriam enquanto parecia que tinham corrido. Agora um tier dentro da lista
expande. É a regra da casa dita ao contrário: um nome errado aborta, nunca uma corrida
vazia.

Verificação de conjunto: `servercheck.py` **41/41**; `core+windows` **14/14 em 105 s**;
`windows` isolado verde com as sete flags; as quatro mutações acima, cada uma com a
verificação nomeada que mata; tudo reposto por `git checkout` com `git diff` vazio (os
dois estados anteriores estavam commitados, que é a única razão por que o `checkout` era
seguro).

### Os vendors deixam de ser uma afirmação em prosa: `tools/vendor.json` + `vendorcheck.py` (23-11-2026)

«100 % offline, três ficheiros, shipu o artefacto publicado» só existia escrito. Nada
verificava que o `static/vendor/purify.min.js` de amanhã ainda é o `purify.min.js` que a
Cure53 publicou — e editar um ficheiro minificado à mão é invisível num *diff* e deixa de se
conseguir auditar depois. O manifesto guarda, por ficheiro: pacote, versão, o ficheiro dentro
do tarball, o sha256 do que shipu, o sha512 do tarball (a forma `integrity` do npm) e a data
em que a comparação foi feita; `tools/vendorcheck.py` confirma os bytes **e** a versão
declarada dentro do ficheiro, e entra no `syntax()` do `check.sh`, por isso corre em todas as
classes, inclusive a mais barata.

**A proveniência das três foi verificada hoje contra o registo**, e as três batem byte a byte:
`dompurify@3.5.0` → `dist/purify.min.js` (`f69a4602…`), `diff@5.2.0` → `dist/diff.min.js`
(`c9bd9f74…`), `marked@18.3.0` → `lib/marked.umd.js` (`f8c7f128…`). A versão do jsdiff **não
estava escrita em lado nenhum** — a build minificada não leva banner, e o `HISTORY` só dizia
«jsdiff»; identificou-se por exclusão por *hash*: `3.5.0` ≠, `4.0.2` ≠, `4.0.4` ≠, `5.1.0` ≠,
**`5.2.0` =**, `5.2.2` ≠, `8.0.4` ≠, `9.0.0` ≠. Por isso o manifesto leva
`"version_in_file": false` nesse caso: o hash é a única prova, e é por isso que fica registado.

**O que a sonda apanhou no primeiro dia foi um erro meu**: o sha256 do `marked` que eu próprio
escrevi à mão no `HISTORY` tinha um dígito a menos (`…133e6901…` em vez de `…1339e6901…`).
Corrigido no `HISTORY`, e o manifesto passa a ser gerado a partir dos ficheiros, não do teclado.

**Prova de que morde:** um byte ao `purify.min.js` → `FAIL dompurify 3.5.0 … 949c6566…` +
esperado + exit 1; `git checkout --` restaura e o *diff* fica byte-limpo.

### O flake do `order`, pela regra e não pelo *timing* (23-11-2026)

O `AGENTS.md` dizia que a meia do `order` estava «absorvida» pelos *resets* do `reload`/
`resync` — ou seja, por *timing*, e que «renumera os cenários e volta». Agora está resolvida
pela mesma moeda do `net`: o *fixture* limpava o chat e media `chat.children` 200 ms depois;
um redraw ainda a andar de um cenário anterior insere bolhas nesse intervalo, e o cenário era
vermelho por bolhas que nunca pintou. Passa a **carimbar os elementos que a sua sequência
produziu** (synchronous, logo após o último evento) e todas as medições passam o carimbo; as
bolhas de fora são contadas e nomeadas, nunca cobradas. As conjunções do veredicto não
mexeram.

    MUTAÇÃO (prova de que a identidade faz o que digo): uma bolha `msg assistant foreign`
    plantada DEPOIS do carimbo → `DOM: assistant → thinking → tool → assistant` (4, não 5) ·
    «counted by identity: 4 bolhas deste cenário · 1 de fora (não contadas: msg assistant
    foreign)» · veredicto OK. Restaurado por git, byte-limpo.

    DEPOIS (o teste que o flake exige): `--scenario all` duas vezes seguidas →
    «harness ran 24 scenario(s) … in 247s» ×2, zero falhas, e `counted by identity: 4 … 0 de
    fora` nas duas.

### O reinício aconteceu, e o número real é mais modesto do que o do *fixture*

Com o processo novo em pé, no directório real deste projecto (15 ficheiros, **64,8 MB**):

    1º /api/sessions  10,1 ms   ·   2º  0,8 ms   ·   3º  0,6 ms

Os 196 ms que citei eram o *parse* completo, sem o corte antecipado que a cache permitiu; na
app o primeiro pedido já corta cedo e a cache do SO estava quente. A poupança visível aqui é
~12×, e maior com a cache do SO fria. Log sem *tracebacks*, nenhum ficheiro apagado.

### (c) O *handover* de roll passa a ter um dono — e a mutação mostrou que nenhuma sonda o media (23-11-2026)

`slideBody` (o corpo de uma bolha) e `rollGroup` (um grupo da barra lateral) escreviam cada
um, à sua maneira, o mesmo par de regras: um roll novo **cancela** o que está em voo (é isso
que permite inverter a meio a partir da altura onde o olho já está, em vez de saltar para uma
altura nova) e **só o mais recente pode aterrificar** o finish (uma animação cancelada corrre
na mesma o seu `finished` — rejeita, e as duas pontas do `.then` estão ligadas —, logo o roll
velho volta a chamar; se agir, desfaz o novo). Passa a existir `rollHandover(store, tokKey,
prev)`, que carimba o token, cancela o anterior e devolve a guarda `done(fn)`.

**Não é uma poupança de linhas**: +6 no saldo, com um comentário de 11 linhas. O ganho é as
regras terem um dono, porque o modo como isto se parte noutros bairros é sempre uma das duas
regras mexida num sítio e não no outro. O **painel lateral fica fora, à razão**: o roll dele é
um *transform* CSS mais um *timer*, não uma `Animation`, e `endSideRoll()` já é a porta única
dele; dobrar a ajuda até lá significava mover um global documentado (`sideRollTok`) sem ganho.

**O achado verdadeiro veio da mutação, e não é da app:** apaguei o `cancel` do *handover* e
corri `groups pin sep` — **ficaram todos verdes**. As sondas de roll medem a velocidade do
*clip*, a monotonicidade e o estado de repouso; nenhuma exercita uma inversão a meio. Cobertura
oca, descoberta pela única maneira que a descobre. Por isso o `groups` ganhou uma guarda que
**conta donos** (`getAnimations().length` por frame), que é a forma directa da invariant:

    app correcta: 0px/1a 60/1a 120/1a 180/1a 240/1a 300/1a 300/1a 258/1a 216/1a 175/1a 133/1a 91/1a 50/1a 8/1a
                  max animações simultâneas 1 · invertida em 180px · aterrou h=0 inline="" rolling=false anims=0 aria=false
    MUTAÇÃO:      … 300/1a 300/2a 258/2a 216/2a 175/2a 133/2a 92/1a 50/1a 8/1a
                  max animações simultâneas 2 → handoverOk=false, motionOk=false

Repare-se que com a mutação a caixa continuou a mover-se e a aterrar bem — o *loop* velho
morria ao fim de cinco frames. É exactamente por isso que as sondas de velocidade e de
repouso nada viram: o dano era uma segunda dona viva a escrever a mesma propriedade, e só se
vê contando donas.

**Verificação:** app mudada → suite completa, **24/24 em 247 s**. *Harness* mudado →
`groups side net bulk`, **4/4 em 101 s** (o passo novo abre e fecha grupos a meio do cenário;
não contamina os vizinhos). A app restaurada por git após a mutação, *diff* byte-limpo.

### As compactações de uma sessão passam a dizer-se na barra lateral (23-11-2026)

Pergunta do utilizador: «é fácil saber as compactações que uma sessão já teve?» — medido nos
ficheiros reais, é trivial: cada sessão guarda entradas `type: "compaction"` com `timestamp`,
`tokensBefore`, `firstKeptEntryId`, `summary`, `usage` e `details`. Nos ficheiros deste
projecto: 5 compactações na sessão de 19-11, 4 na de 20-11, 2 nesta conversa. O que não
existia era dizê-lo na app.

Pedido: `Contexto: X% de 262k (1 compactação / N compactações)`, **sem parêntesis quando não
há nenhuma**. Feito assim:

- **servidor** — a contagem vai na varredura que *já existe*. `session_times()` é a única coisa
  que lê o ficheiro todo em cada redraw, e a entrada `compaction` está no caminho: uma
  comparação por linha. Uma rota nova custaria um segundo parse de vários megabytes.
- **cliente** — `LAST_COMP = {key, n}`, pintado por `paintStats`, o único dono da linha. A
  resposta pertence ao **ficheiro varrido**, não ao que está aberto nesse instante, por isso a
  chave é comparada antes de pintar; `launch()` limpa-a. O parêntesis não aparece com 0, nem
  sem resposta, nem para uma resposta doutra sessão. A palavra é chrome: `PL()` escolhe a forma
  e a troca de idioma re-diz-ela, porque o swap já chama `paintStats`.

    nav (35 s): "Contexto: 50.28% de 262.1k (2 compactações)" · 1: "(1 compactação)" ·
                zero / sem resposta / doutro ficheiro: "Contexto: 50.28% de 262.1k"
                idioma: "…(12 compactações)" → "Context: 50.28% of 262.1k (12 compactions)"
    core (92 s): 13/13, com o consumidor de /api/session_times a passar três valores
    servercheck (44 verificações): fixture compactado duas vezes dá 2; sem compactações dá 0;
                as durações à volta de uma compactação continuam a aparecer

**As duas mutações oponentes**, cada uma a matar a sua verificação nomeada:

    MUTAÇÃO A (o contador nunca se mexe): FAIL compactions_counted — comp=0
    MUTAÇÃO B (conta tudo o que é linha): FAIL compactions_none_says_zero — comp=3
                                          FAIL compactions_counted — comp=5

Um contador que nunca se move e um que conta tudo parecem ambos razoáveis numa verificação só;
só o par os separa. Reposto por git, *diff* byte-limpo.

**Nota honesta sobre o número do rodapé:** o parêntesis só aparece quando o `server.py` for
reiniciado — o processo em curso ainda executa o código anterior, e reiniciá-lo mata esta
sessão. Os dados do topo desta entrada vêm dos ficheiros, lidos com `python3` directamente:
`grep -c '"type": "compaction"' <ficheiro.jsonl>` continua a ser a porta de linha de comandos.

### Três coisas fechadas como decisões, não como pendentes (23-11-2026)

Ao fechar o dia perguntou-se «falta alguma coisa?» e ficaram três itens em aberto que agora
estão lavrados como **decididos**, que é a diferença entre uma nota e uma decisão:

1. **O `⋯` dentro do `<summary>`** — fica. Não há um único defeito de utilizador registado no
   `HISTORY` atribuível à aninhamento; trocar `<button>` por `<span role="button">` não cala o
   axe (a regra lê *roles*, não etiquetas); e as duas curas reais (irmão `sticky` com o mesmo
   `top`, ou abandoning `details > summary`) obrigariam a **dividir a pintura da barra** —
   chapa, véu, raio e o `z-index: 50` do `.kebab.open` pertencem aos pseudo-elementos de *um*
   elemento. É o bairro onde um «refactor limpo» já custou uma sessão.
2. **A costura do topo de uma bolha aberta** — estava mal escrita por mim: a regra proíbe uma
   *técnica* (a cobertura cor-de-página com banda redonda falsa, revertida a 2025-11-15), não
   descreve um defeito aberto. O que o olho apanhava foi respondido de outra forma: o **ponto
   de libertação moveu-se** (`--padb` 2 px + a cauda em `margin-bottom`) e o véu ganhou depois a
   segunda camada, sólida. O `HISTORY` já o dizia com clareza («nothing is drawn over the seam,
   the release point just moved where the design meant it») — o `AGENTS.md` é que tinha ficado a
   soar a assunto pendente.
3. **O `marked.umd.js.map`** — não se shipua. Medido: o mapa está no tarball publicado
   (228 951 bytes, com `sourcesContent`), por isso shipuar-mo seria verificável; mas o UMD que
   shipu **não é minificado** (a linha 18 não publica *build* minificada — foi o preço dos
   +20 KB), o trailer só custa uma linha de consola **quando o devtools está aberto**, e o mapa
   na cache do *service worker* poria um ficheiro de programador no *shell* offline. O remédio
   alternativo — arrancar o trailer — faria do nosso ficheiro algo que **não é** o artefacto
   publicado, que é precisamente a propriedade que o `vendorcheck.py` existe para guardar.

Fecho do dia: árvore limpa, **28 commits** no dia (o repositório começou hoje; `git log` é o registo, não esta linha), suite completa **24/24 em 249 s**, `servercheck.py`
44/44, `vendorcheck` 3/3, `check_i18n` 184/184. Uma única coisa viva fica à espera de um
reinício do `server.py`: a contagem de compactações na barra lateral.

## 2026-11-26 — duas queixas: «(nova)» para sempre, e tabelas espremidas

Duas coisas pedidas pelo utilizador, cada uma com o seu cenário novo no *harness*.

### A sessão nova diz o nome do ficheiro no instante em que pi o escolhe

Queixa: «numa nova sessão, dá para associar logo o nome do ficheiro da sessão? Fica a
aparecer como `(novo)` até reabrir a sessão». O sítio é o `#activeInfo`, que só tem o que a
página sabe: para uma sessão nova, o `POST /api/launch` respondeu `sessionPath: null` e o
`hello` diz o mesmo, porque o `PiBridge` só conhece o caminho que **ele** passou a
`pi --session` — que é nada.

**O que pi sabe, medido** (a sonda fica executável: `mkdir /tmp/pitest` e corre-la):

    cd /tmp/pitest && printf '{"type":"get_state","id":"a"}\n' | timeout 20 pi --mode rpc \
      | grep -o '"sessionFile":"[^"]*"'
    # → "sessionFile":"/home/…/sessions/--tmp-pitest--/2026-11-26T17-07-48-155Z_01a218d3-….jsonl"
    ls ~/.pi/agent/sessions/--tmp-pitest--/     # → vazio

Ou seja: pi **escolhe o nome logo no arranque**, mas só escreve o ficheiro à primeira volta
(o `get_state` responde um caminho que ainda não existe em disco). Portanto a resposta já
está no sítio em que a página pergunta — `refreshState()`, que é um `get_state` — e não há
nada a inventar no servidor.

**A regra**: `refreshState()` adopta `st.sessionFile` **só quando a página não tem
identidade nenhuma** (`!activeSession`). A identidade que o *bridge* escolheu (o caminho que
foi ao `--session`) é exactamente o `data.path` da linha da barra lateral; uma grafia
diferente entre os dois — `sessions_dir` por baixo de um *symlink*, por exemplo —
des-ligaria o `.live` da linha que está a correr. Um `get_state` seguinte com outro caminho
não reescreve nada, e isso também é verificação.

**O design rejeitado, e o motivo exacto**: fazer o *bridge* autoridade (capturar o
`sessionFile` do `get_state` que passa pelo `_read_stdout` e reportá-lo em `/api/status` e no
`launched`). Com isso a linha 1042 de `app.js` passaria a gravar em `localStorage` o caminho
de uma sessão que o utilizador pode nunca ter usado — e o auto-*resume* do `hello` iria
bater numa recusa «nonexistent session» em cada abertura, sem porta de saída. A sonda acima é
o que prova que esse estado é comum (sessão nova, nada digitado, *tab* fechada). Se alguém
quiser essa variante outra vez, tem de levar consigo uma resposta para «o ficheiro nunca
existiu» — é isso que falta nela.

**Sonda nova: `named`** (tier `core`, ~6 s). Deixa a página no estado de «Nova sessão»
(`updateStatus(true, cwd, null)`), mede o *placeholder* (tem de ser `'(' + T('new_file') + ')'`,
não uma string fixa), responde um `get_state` com `sessionFile`, e exige:
o nome-base no `#activeInfo`, a mesma path em `activeSession` e em `LAST_ST[2]` (é o que uma
troca de idioma volta a reproduzir), e `activeSession` inalterada por uma resposta seguinte
com outro caminho. No fim repõe `activeCwd`, `activeSession` e `LAST_ST` exactamente como
os apanhou.

    MUTAÇÃO (a adopção desligada: `if (false && !activeSession && st.sessionFile)`)
      → named vermelho: «after get_state: "(new)" — identity null»
    RESTAURO por texto exacto; `git diff` mostra só os dois blocos acrescentados.

### Uma tabela *markdown* deixa de ser espremida: o *wrapper* é que faz de *scrollbar*

Queixa: «em *mobile*, o formatador *marked* para tabelas torna-as muito estreitas. Dá para
criar um *scrollbar* horizontal e alargar as tabelas?»

A regra que estava no `app.css` já **pedia** o *scrollbar* e era justamente o problema:

    .md table { … display: inline-block; max-width: 100%; overflow-x: auto; }

`display:inline-block` põe a própria tabela como caixa *shrink-to-fit*: a fórmula
`min(max(preferred-minimum, available), preferred)` **capa** essa caixa pela largura do
*container*, por dentro da qual o *table layout* então encolhe as colunas. Ou seja, a tabela
nunca chegava a exceder a caixa — o `overflow-x` nunca tinha nada para mostrar. Medido com a
regra antiga, janela de 390 px, tabela de 6 colunas: `tableW=313`, `wrapSW=337`,
`room=0 px`, `scrolled=0`, e o cabeçalho com **76 px de texto** (4 linhas embrulhadas) — o
`oneLine` é `false`. Uma tabela de 2 colunas ficava com **55 px**: um selo no meio do *bubble*.

A regra nova faz o que `.md pre` já fazia: **um *wrapper* é o *scroll*-box** (`wrapTables()`
em `renderMd`, depois do `sanitize`, porque o `marked` escreve a tabela e o DOMPurify nunca
tem de preservar uma caixa que nós inventámos), e a tabela fica com `width: max-content` com
`min-width: 100%` — natural quando é larga, cheia quando é pequena. Depois:

    wide  : wrapW=313 wrapSW=1075 tableW=1075 room=762 scrolled=762 oneLine=true textH=20
    narrow: wrapW=313 tableW=313 (enchente) scrolled=0
    re-render do mesmo .md: 1 wrapper, 1 wrapper (um texto vivo é re-renderizado a cada delta)
    página: chatX=0 docX=0 (o documento nunca cresce para o lado)

As margens saem do `table` para o `wrapper`, e não se somam duas vezes: com
`overflow-x:auto` o eixo `y` computa para `auto`, o *wrapper* é um *scroll container* (BFC) e
as margens do filho deixam de atravessá-lo — por isso o `table` fica com `margin: 0`.

**Sonda nova: `tables`** (tier `area`, ~7 s, com `--shots` recortado para o *bubble* da
própria fixture). Mede as duas tabelas, exige `tableW > wrapW·1,5`, `scrolled == room`,
célula de cabeçalho de uma linha, `|tableW − wrapW| ≤ 1` na pequena, `reW === 1`, e
`chatX/docX ≤ 0`. O `read()` **cai para o `.md`** quando não há `wrapper`, para que a mutação
mostre o aperto em vez de um buraco na medição.

    MUTAÇÃO (o `wrapTables(el)` retirado de `renderMd`)
      → tables vermelho: wrapped=false, room 0px, textH=76, tableW=313
    RESTAURO por texto exacto; o CSS foi comparado byte a byte com o instantâneo
    pré-mutação (`diff /tmp/app.css.new static/app.css` → sem diferença), porque
    `git checkout` comes os dois blocos novos que ainda não iam commitados.

### O *harness*: números re-medidos na mesma altura

Dois cenários novos entraram nas tabelas do `AGENTS.md`, e as custas foram re-medidas
sequencialmente hoje, não estimadas: **`core` = 93 s (14 cenários)**, **`all` = 251 s
(26 cenários, 0 PROBLEM)**, `named` 6 s, `tables` 7 s. A linha de rodapé do `uitest.mjs`
dizia «core ~90s · one area ~10s · all ~220s» — os ~220 já estavam a contradizer os 249 s do
`AGENTS.md`; passou a citar os números medidos hoje (93 / 6–38 / 251) e a data.

### O *scrollbar* novo comeu o gesto do *drawer* (26-11-2026)

Queixa no mesmo dia das tabelas: «no *mobile*, ao fazer *scroll* com *touch* na tabela, ele
assume a abertura do *sidebar*». Tinha toda a razão e a causa é a do parágrafo anterior: o
*lock* do `bindPanelDrag` só distinguia «horizontal» de «vertical» (`push ≥ 16` e
`push ≥ dy·1.3`), e a partir daí `preventDefault()` roubava a sequência ao *browser*. Um
deslizar de lado sobre uma tabela passou a ser um *swipe* de abertura.

**A regra** (`scrollerWants()` na *lock*, uma linha no `AGENTS.md`): a sequência vai para a
**caixa horizontal mais próxima do dedo que tenha para onde ir naquela direcção** — a mesma
regra que o *browser* usa no *scroll chaining*. Consequências deliberadas:

- à **beira** da caixa, sem quarto para esse lado, o mesmo gesto **é** o *swipe* outra vez
  (abre o *drawer*); é o lado que impede a regra de matar o gesto, e por isso também é verificação;
- a decisão é tomada **uma vez por dedo** (`st.owned`): uma caixa que fica sem quarto a meio
  do gesto não entrega o dedo ao *drawer* a meio caminho;
- dentro da caixa não se chama `preventDefault()`, por isso é o *browser* que a rola;
- o *walk* pára na primeira caixa que sabe rodar: são também `.md pre` (blocos de código), e
  qualquer `overflow-x:auto` que venha a existir — a regra não é «a tabela», é «a caixa sob o
  dedo».

**Medido, com o mesmo dedo nas duas metades** (janela 390×700, tabela com 762 px de quarto,
puxão de 160 px para a direita):

    a meio da caixa   → o painel não se mexeu (""), o scrim nem apareceu, e a tabela
                        percorreu 145 px dos 160 do dedo (762 → 617)
    na beira esquerda → o painel foi atrás do dedo (translateX(-172px)) e abriu; a tabela
                        ficou em 0 (não lhe pertencia)

**As duas mutações oponentes** (cada uma mata a sua metade nomeada, e só ela):

    MUTAÇÃO A (o `scrollerWants` retirado do lock)
      → «com quarto: drawer OPENED?!, scrim shown?!, painel translateX(-172px)»
         — exactamente a queixa do utilizador, reproduzida
    MUTAÇÃO B (`return true` — a caixa ganha sempre, o quarto ignorado)
      → «na beira: drawer STILL SHUT?!» — o *swipe* deixava de existir junto a uma tabela
    Repostas por texto exacto; `grep` confirma as duas linhas no sítio.

**A lição do *harness* (fica como regra de sonda, não como nota):** a primeira versão desta
metade estava **verde sem medir nada** — o *bubble* novo tinha ficado **abaixo da dobra**
(`y=750` numa janela de 700), logo os `Input.dispatchTouchEvent` caiam num ponto onde não
havia nada e «o *drawer* não abriu» era verdade por acaso. Foi apanhado por um
`document.elementFromPoint` pedido para outro motivo. Agora o *fixture* **estabelece e
afirma a sua própria posição** (`chat.scrollTop = chat.scrollHeight`, depois
`hit`/`inChat` do ponto do dedo, e `room > 200`), imprimindo o que apanhou
(`hit: "TD." dentro de #chat`). É o mesmo par `setGroupTo` / «distance actually held»:
**uma sonda de posição tem de afirmar a posição que mede.** E o *contraste* entre as duas
metades é o que prova que a sequência chega mesmo à aplicação naquele sítio — uma primeira
metade que só passa porque o ponto falhou é uma verificação vazia.

**Custas re-medidas no mesmo dia** (a regra exige): `drawer` **13 → 16 s**; `all`
**251 → 253 s** (26 cenários, 0 `PROBLEM`), número atualizado no `AGENTS.md` e no rodapé do
`uitest.mjs`.

---

## 2026-11-26 — onde se navega é onde se olha: o título «Diretórios» no cimo do painel

Pedido: «quando mudamos de pasta, alinhava o scroll do sidebar de modo a que o título
«Diretórios» fique no cimo da janela (pelo menos no telemóvel)».

**O desenho.** O *scroller* é o `aside` nos dois *tiers* (no telemóvel a gaveta **é** o
`aside`), e o cabeçalho mora em `#grpSessions > section > h2`. A função é
`revealDirPanel()`: `sc.scrollTop += head.top - aside.top`, com o *early return* quando o
grupo está fechado (`height === 0` — não há nada para alinhar). Duas decisões que não são
decorativas:

- **`fromUser`, e não uma regra de `browse()`**: `browse()` também redesenha **a mesma**
  pasta (no *boot* e a cada resposta de `/api/status`), e aí arrastar o *scroll* do leitor
  estragaria o que ele já estava a ler. As três portas que **são** navegação passam
  `true`: uma linha de pasta, «Ir»/Enter, e uma pasta recém-criada.
- **a linha do caminho fica abaixo do cabeçalho** por desenho do HTML, e o alinhamento vem
  **depois de `await loadSessions()`**: a lista de sessões mora ACIMA da secção de
  diretórios, por isso redesenhá-la mexe no topo que se estava a tentar alinhar.

**O ✕ que já lá estava.** Pôr a linha do caminho no cimo da gaveta descobriu uma colisão
que não era minha mas passou a ser: `#closeMenu` é `position: fixed`, ancorado ao painel e
**sem ocupar espaço**, por isso flutua sobre o que quer que o tope segure — e o tope passou
a ser a linha do caminho, cujo verbo «Ir» ficava debaixo de um círculo de 38 px
(meço a 390 px: ✕ em x 280..318, botão em 269..316). A cura é `.pathrow` ceder 46 px
enquanto a gaveta está aberta.

**O `flex:1` não chegava, e isto é uma lição que se paga caro.** Com o `padding-right`
aplicado (`getComputedStyle` dizia `0px 46px 0px 0px`), o botão **não se mexeu**: os *items*
de um *flex* têm mínimo baseado no conteúdo, um `<input type=text>` recusa-se a encolher, e
a transbordo vai parar **para além do tope com padding** do contentor. O que resolveu foi
`min-width: 0` na regra base (`.pathrow input { flex: 1; min-width: 0 }`) — general, e
servia também para um caminho comprido no *tier* largo. A sonda imprimiu a geometria crua
(`row [12,319]`, `input [12,219]`, `go [225,273]`, ✕ a 280) e foi isso que transformou
«não funcionou» em diagnóstico numa leitura.

**O *tier* largo tem um fim legítimo.** Aí o `aside` fica sem *scroll* antes de o cabeçalho
chegar ao tope (as listas têm tetos próprios de 26vh): ficou a 19 px, com `st 333 de 333`.
A sentença honesta é «tão alto quanto o painel consegue ir», afirmada por `st >= max`, e não
um `head <= 2` que teria obrigado a *fixture*.

**Mutação tripla, cada uma com a sua bandeira nomeada** (`side`, 22 s):

    A  `if (fromUser) revealDirPanel();` apagada
       → alignOk=false; «antes 356px …, depois 356px (painel a 0 de 713, 7/13 linhas à vista)»
    B  alinhamento em TODO o `browse()` (o portão `fromUser` fora)
       → redrawOk=false; «painel deixado em 60px → 356px»
    C  o `padding-right` dos 46 px fora
       → noCollide=false; «botao acaba em 319, ✕ começa em 280»
    A+C juntas numa corrida, B noutra; repostas por texto exacto e `cmp` com o *snapshot*
    feito antes da mutação (`restore byte-clean`).

**A sonda tem de estabelecer o que mede, outra vez.** A primeira versão do passo media o
ponto da linha **antes** de repor o `scrollTop = 0`, por isso o toque caía noutro sítio
nenhum: «o *scroll* não se mexeu» era verdade por acidente, e `alignOk` estava **falso por
razão certa ao contrário**. Agora lê o retângulo da linha **no estado já estabelecido** e
exige que ela esteja dentro do painel. O *fixture* é um sistema de ficheiros real no
*sandbox* (12 pastas, e a pasta tocada tem 12 filhas — uma pasta vazia encolhe a lista para
menos que a janela e a guarda estaria a ler o *clamp*, não o alinhamento), e a primeira
linha da lista nova tem de ser `..`.

**Custas re-medidas no mesmo dia** (a regra exige): `side` **12 → 22 s** (passou a cobrir os
dois *tiers* e a colisão do ✕), `all` **253 → 260 s** — número atualizado no `AGENTS.md` e
no rodapé do `uitest.mjs`.

**Um *flaky* novo, registado em vez de silenciado.** Em `--scenario all` (260 s) o
`motionOk` de `groups` ficou vermelho: o termo `trA.peak <= GROUP_PEAK_MAX` leu **83** com
tolerância 81. Verde sozinho (38 s) e verde **duas vezes** com `side` logo antes (55 s). A
área não está no *diff*, por isso ficou como está; a referência pendente «known soft spots»
no `AGENTS.md` (apontava para uma secção que deixou de existir) passou a listar os três
cenários dependentes de carga. Não se alarga a tolerância por causa de uma corrida carregada.

---

## 2026-11-26 — o bloco de código embrulhava-se a si próprio (e a faixa que avisa que a linha continua)

Pergunta do utilizador (com fotografia do telemóvel): *«que achas de um scroll para o `pre`,
em mobile tal como as tabelas? E ter cuidado para não deslizar o sidebar»* — a fotografia era
um esquema meu, desenhado em texto dentro de uma cerca, e o telefone tinha-o transformado em
dez linhas ilegíveis.

**A medição antes da mudança** (probe temporário dentro do `tables`, apagado depois; as
números ficam aqui porque a regra exige que uma medição se possa voltar a fazer): janela de
390 px, caixa de conteúdo do `pre` com 311 px, bloco de 3 linhas de código:

    HOJE (pre-wrap): scrollWidth == clientWidth == 311 → zero quarto; 3 linhas = 167px de caixa
    com `pre`      : scrollWidth 1353, clientWidth 311 → 1042px de quarto; a caixa volta a 75px
    página sideways: 0 nos dois casos
    scrollerWants (com quarto): no tope esquerdo → direita false (o drawer abre, e é o correcto)
                               ← esquerda true; a meio, ambos true

Ou seja: o scroller **já lá estava** (`.md pre` tem `overflow-x: auto` desde sempre); o que o
impedia era o `white-space: pre-wrap` de `.msg pre`, herdado porque `.md pre` nunca declarou
`white-space`. E o «ter cuidado com o sidebar» já estava tratado — a regra do `scrollerWants()`
não é «a tabela», é «a caixa sob o dedo que tem quarto na direção do puxão».

**A ideia que ficou fechada, e porquê.** Foi o próprio utilizador que a levantou: «não dá para
criar dois `pre` distintos, um com wrap e outro com scroll?» O mecanismo é trivial (`marked`
põe o info string da cerca numa classe `language-…` — verificado no ficheiro vendored: a string
`language-` só aparece uma vez, no `Renderer` default), o problema é a **política**: passaria a
depender de quem escreve se lembrar da convenção. Sessão nova → não sabe; modelo diferente (na
fotografia era `qwen3.8-flash`) → não sabe; texto colado pelo utilizador → não sabe. E falha em
silêncio: duas cercas iguais com comportamentos diferentes é pior do que uma regra má mas
constante. O eixo fiável é **quem produziu** o bloco (prosa do pi vs output das tools), e essa
distinção já existe no CSS — vem do *evento*, não da cooperação do modelo. Se um dia fizer falta
um segundo comportamento, o discrimador aceito é **lido por nós no conteúdo** (caixa de desenho
`U+2500`–`U+259F`, prefixos de diff): não precisa que ninguém coopere e falha de forma legível
(faz o que faz hoje). Um diff do pi, porém, não tem caractere de caixa — é a razão pela qual o
critério não começou como regra.

**O desenho.** Uma declaração no CSS + a mesma anatomia das caixas das tools: `wrapPres()` põe o
`<pre>` dentro de `.prebox` com duas faixas irmãs (`.tfade`, `.tfade.l`), `markMoreX()` é o gémeo
de lado de `markMore()` (portas a `> 0.5px`, `--fader`/`--fadel` com a rampa lida da **largura da
própria faixa** por `fadeRampX()` — CSS e JS não podem derivar), `outPinX()` só liga o `scroll`
do bloco ao aviso (não há «cauda» para seguir, logo não há `__stick`), e `fadeBand(which)` cria as
faixas com `aria-hidden`. Cinco portas marcam: o microtask dentro de `wrapPres` (depois de o
*caller* anexar a bolha), a mesma porta do `MutationObserver` que já marca as caixas das tools
(medir desanexado dá `scrollWidth == clientWidth == 0`), a porta do `toggle` (corpos *lazy*), e um
`ResizeObserver` sobre o `#chat` que só re-decide quando a **largura** muda (colapsar o sidebar
não é um `resize` da janela; a altura muda a cada linha em *streaming* e não interessa aqui).

**O pormenor que custa caro:** o wrapper faz do `<pre>` um **neto** da caixa de markdown. Todas as
portas de marcação têm de pedir `.prebox > pre`; com `.md > pre` a sonda devolvia `{}` e parecia
que a app não fazia nada.

**Medido, na app já mudada** (janela 390 px, bloco de 5 linhas — 3 de diagrama + uma de 90+120
chars):

    paint    : sw 2057 / cw 311 (quarto 1746), caixa 112px, padding+borda 20px → conteúdo 92px
               para 5 linhas de lh 17.4 (limite 97); banda direita lida a 337px = tope da caixa,
               altura 112 = altura da caixa, opacidade 1; banda esquerda display:none, --fadel 0
    arrastado: scrollLeft 1746 = quarto; --fader 0 e a banda direita desaparece;
               --fadel 1 e a banda esquerda aparece (24..51px, opacidade 1)
    wrappers depois de dois re-renders: 1/1 (não se empilham)
    página sideways: 0

**As quatro mutações, cada uma com a sua leitura nomeada:**

    1  `.md pre` devolvido a `pre-wrap`
       → «ws=pre-wrap, sw=311 cw=311 room=0, caixa 241px, conteúdo 221px para 5 linhas (limite 97),
          banda a 0px com o tope da caixa a 337px» — é exactamente a fotografia do telefone
    3  `outPinX(p)` fora
       → «arrastado ate ao fim: --fader 1.000, banda block» — o aviso gritaria «continua» para sempre
    2  corpo de `markMoreX()` no-op
       → «mr=false, --fader/--fadel em branco, banda display:none» com quarto 1746: bloco rola mas
          a cauda é silenciosa
    4  `scrollerWants()` a devolver sempre false
       → «com quarto: drawer ABRIU?!, scrim visivel?!» (e o da tabela também) — a queixa original,
         reproduzida
    Repostas por texto exacto; `cmp` com o snapshot pré-mutação nas três vezes («reposta
    byte-clean»).

**Duas lições de *harness* que saíram daqui, e uma vermelho velho que se apagou.**

1. *Uma fixture criada no meio de uma sonda de posição invalida o ponto da sonda anterior.* A
   minha fixture de código tinha ficado **entre** a medição da tabela e os arrastamentos da
   tabela; a tabela subiu, o ponto passou a bater no novo elemento `CODE`, e a tabela passou a
   ler «não rolou» — dez minutos a procurar uma regressão da app que não existia (`git stash`:
   HEAD faz o mesmo). As fixtures entram **antes** das sondas que as tocam, ou depois de todas.
2. *Afirmar o par, não o instantâneo.* O vermelho da tabela vinha de `scrimClose`, que pedia
   `opacidade do scrim ∈ (0.2, 0.5)`; com `tables` antes de `drawer` a amostra (tirada do *Node*,
   entre dois `touchmove`) apanhava o **penúltimo** passo: painel a `-166px` de `-332px` → o scrim
   lê 0.5 exactamente. Não era a app, era a fase. Agora afirma-se o par — `opacidade ==
   (w + translateX) / w ± 0.03`, `pushPx <= -0.2w` — que é **mais forte** e independente da fase:
   «scrim ESPERADO 0.500 e lido 0.5». Verde em `drawer` sozinho e em `drawer+tables`, duas vezes
   cada. Não se alargou nenhuma banda de tolerância; trocou-se o que se media.

**Custas re-medidas no mesmo dia:** `tables` **7 s** (a metade nova não custou tempo: os *waits*
sobrepõem-se), `drawer` **16 → 17 s**, `core` **93 s** (sem mudança), `all` **260 → 262 s** (26
cenários: 24 OK e os dois vermelhos já conhecidos de corridas carregadas — `groups` com o pico
83 contra a tolerância 81, e `push`; nenhuma das duas áreas está neste diff).

## 2026-11-26 — uma sessão inteira desaparecia a meio: o *wrapper* ancorado no sítio errado

A queixa: «esta sessão está avariada no webpi, não mostra tudo e acaba a meio; no pi
funciona», e depois, mais preciso: «acaba com o *thinking* ’Let me start with the CSS.’;
é como se se tivesse corrompido, mais nada aparece. Sessões novas parecem funcionar».

**A avaria não era nem o *pager* nem o link — era uma exceção no meio do redesenho.**
Primeiro o terreno, sem conjeturas: `~/.pi/agent/sessions/--home-…webpi--/` tinha o
ficheiro dessa sessão com 2 846 203 bytes, 709 entradas, **duas** compactações e **três**
*folhas* (uma segunda variante de 21 entradas, terminada às 22:05, que não está no ramo
atual). Depois medi o que o *bridge* entrega de verdade, com um `curl` do SSE do servidor a
viver + um `POST /api/command {"type":"get_messages"}` (só leitura; ficou em
`/tmp/sse_probe.txt`): **358 mensagens, 1 436 741 bytes numa linha só**, e dentro delas a
frase citada exatamente no **índice 208 de 358** — o `thinking` dessa mensagem acaba em
`Let me start with the CSS.`. O servidor, portanto, dava tudo; o ecrã parava ali.

Para não adivinhar, alimentei o *cliente real* com essa resposta real: *sandbox* do
`uitest` (static/ + server.py + `pi_idle`) com o `get_messages` *stubbed* com o array
verdadeiro, `Runtime.enable` a recolher `exceptionThrown`. Saída: **214 bolhas pintadas,
1 exceção sem dono** —

    Uncaught (in promise) NotFoundError: Failed to execute 'insertBefore' on 'Node':
      The node before which the new node is to be inserted is not a child of this node.
      wrapPres@app.js:821 < renderMd@app.js:780 < materialize@app.js:3162
      < addThinkingMd@app.js:3880 < renderMessage@app.js:3337 < batchScroll@app.js:452

**A causa, em dois níveis.** Ao nível do *DOM*: `marked` entrega a um `<li>` um bloco
cercado ou uma tabela indentados dois espaços debaixo de um item de lista (o pensamento
de 21:31 tinha literalmente `- resize: …` seguido de `` - `` + fence indentado). O `<pre>`
fica **neto** da caixa `.md`, não filho dela. E `wrapPres` fazia `el.insertBefore(w, p)` —
`insertBefore` exige um **filho direto** do nó onde é chamado. Ao nível do desenho: essa
exceção nascia dentro de `renderMessage`, dentro do lote de `sessionReady`, e **não havia
quem a apanhasse** — o ciclo morria ali e as 150 mensagens seguintes simplesmente nunca
eram pintadas. Daí «acaba a meio» e «no pi funciona»: o TUI tem outro desenhador.

**A regra, então:** o *wrapper* ancora-se ao **próprio pai do bloco** (`t.parentNode
.insertBefore(w, t)`, idem em `wrapPres`), nunca à caixa markdown. Corrigidos os dois
(`wrapTables` tinha a mesma forma latente desde a sessão de hoje de manhã — nunca tinha
apanhado uma tabela dentro de um item de lista).

**A prova com o instrumento que ficou no repositório** — `tools/realhistory.mjs`
(~17 s; lê só: um `get_messages` a um servidor a viver e nada mais; sai com código ≠ 0
perante qualquer exceção) — `node tools/realhistory.mjs`:

    a resposta get_messages do servidor: 358 mensagens, 1.37 MB de JSON numa linha só
    depois da correção : bolhas 369 (filhos 371) · preboxes 46 (aninhados 3)
                         última bolha: "user⋯Esta sessão está avariada no webpi…" · exceções 0
    wrapPres revertido : bolhas 214 (filhos 215) · preboxes 26 (aninhados 0)
                         última bolha: "💭 reasoningLine 2429: el.querySelector('.targs')…" · exceções 1

Ou seja: a última bolha passa a ser a última mensagem real, e a mensagem que antes era o
fim do ecrã («…Line 2429…» / o *thinking* citado) passa a ter ao lado o texto e o *tool
call* que lhe seguiam — visível também no `git`-less *probe*: `Avançando. Primeiro o CSS…`
volta a aparecer logo a seguir.

**O que a sonda nova afirma** (metade `aninhado` do `tables`, 7 → 9 s): que `marked`
aninhou mesmo (`nestedPre`/`nestedTbl`, para a guarda não ficar vacua se o *parser*
mudar), que **cada caixa** do *fixture* — percorridas todas, não «a primeira que
aparecer», que foi o primeiro erro desta sonda: a primeira correspondência era o bloco
curto e a longa ficava por medir — é `pre`, `position: relative`, banda colada ao tope da
caixa, e a que tem quarto rola até ao fim com a faixa a entregar-se à esquerda
(`--fadel > 0.98`, `--fader < 0.02`); que a tabela aninhada tem quarto 329 e chega lá; que
nenhum *wrapper* se empilha num re-render; que **um lote de 10 mensagens com esse bloco no
meio pinta as 18 bolhas e a última está no ecrã**; e zero exceções da página
(`error` + `unhandledrejection`) e zero `throws` capturados no `addMsgMd`/`renderMessage`.

**As mutações, ambas repostas por texto exato e `cmp` («byte-clean»):**

    A  `wrapPres` de volta a `el.insertBefore(w, p)`
       → «lote: pintou 11 bolhas, a última visível: false · throws capturados:
          ["pre: NotFoundError …", "lote: NotFoundError …"]» — o simtpoma do utilizador,
          reproduzido e nomeado
    B  `wrapTables` de volta a `el.insertBefore(w, t)`
       → «tabela: NotFoundError …, nestedTbl=false, tblAll=0, reTbl=0» — a mesma forma,
          no outro *wrapper*
    C  `wrapPres` revertido, desta vez em tools/realhistory.mjs sobre a sessão real
       → 214 bolhas, uma exceção com o *frame* `wrapPres@app.js:825 < renderMd < materialize
          < addThinkingMd`

**Lições de *harness*:** (1) *um `ev()` que rebenta devolve `__err` e perde todas as
bandas* — por isso os `addMsgMd`/lote do *fixture* passam a ir em `try/catch` que regista
o nome do erro: a mutação A passou a dizer «11 de 18, a última não está no ecrã» em vez de
imprimir só o `__err`. (2) *percorrer todos os elementos, não o primeiro* — medir a
primeira correspondência de `.md li .prebox` apanhou o bloco curto (`room 0`, sem faixa,
tudo legítimo) e deixou a caixa longa por aferir; a sonda boa varre e imprime **cada**
caixa com a sua cabeça de 12 caracteres.

**Não fiz (e fica perguntado):** nada no redesenho **apanha** exceções por mensagem. Uma
mensagem que rebente continua a comer tudo o que vem depois — hoje corrigido porque o
*bug* foi corrigido. Uma porta de resiliência (`try/catch` por mensagem, com uma linha
visível «não consegui mostrar esta mensagem» + o erro na consola) transformaria o cata-
clismo silencioso num relato visível; não a implementei sem o utilizador decidir, porque
esconde bugs que de outra forma se veem — e é exatamente a fronteira que o `AGENTS.md`
proíbe atravessar sem o dizer.

---

## 2026-11-27 — a seleção comia a página inteira (e as asas que ela tem)

**O relato.** «Quando quero seleccionar texto, parece que está tudo seleccionável… um
dedo do sítio errado e de repente **selecciona a página quase toda**. Parece que não
limite o texto à bolha onde comecei a seleccionar.» A primeira tentativa que se fez
no dia ainda não tinha as duas metades que seguem, e o utilizador pediu para a
reverter («parece-me bem… continua tudo seleccionável»): sem a parte do *dono do dedo*,
limite nenhum servia de nada porque o gesto que devia segurar a seleção ia abrir a
gaveta. Perguntado e confirmado antes de implementar: o limite é **o turno**, não a
bolha; a barra lateral (o caminho, o nome da sessão) **fica** selecionável; faz-se tudo.

**O que havia antes de mexer (medido, não lembrado).** Zero regras `user-select` em
todo o `app.css`. Uma seleção plantada à mão da bolha 1 à bolha 6 atravessava **6
`.msg`** e o `selectionchange` disparava. Ou seja: não havia *nada* que limitasse, e o
`#chat` é um `<div>` contínuo — uma longa-press a começar no cabeçalho de uma bolha
(«user⋯», «pi», o ⋯, o «✓ 8s», as legendas «Comando:»/«Resultado:», as faixas de
esmaecimento, o marcador «início da conversa», os avisos que se apagam) arrastava tudo
isso atrás. O rato sintético do *headless* **não selecciona nada** (0 caracteres com
`Input.dispatchMouseEvent`) e a longa-press do telemóvel não é reproduzível aqui — por
isso a sonda planta a seleção (`setBaseAndExtent`) e afere o que a guarda promete.

**A fronteira tem dois donos, e não são permutáveis.**

1. **O CSS diz O QUE é texto.** A regra é **invertida**: `#chat { user-select: none }`
   e uma *allowlist* do que é texto (`.md`, `pre`, `.tres`, `.targs`, `.tdiff`). Foi
   essa a ordem e é o ponto inteiro: uma lista de «chrome» teria de crescer com cada
   *widget* que se desenhe, a lista de texto está acabada. Consequência medida: um
   `input`/`label` de *checkbox* dentro de `.md` passa a ser texto — aceito
   deliberadamente, um *checkbox* com texto selecionável não é um defeito. As
   `.tfade` precisam do **seu** `none` (vivem dentro de uma caixa que é texto e
   herdavam `text`); a barra lateral fica `auto` de propósito (um caminho copia-se).
2. **O JS diz ONDE pára.** `clampSelToTurn()` — uma seleção nunca passa do **turno**
   (a bolha do utilizador que o abriu até ao próximo), nunca da bolha: uma mensagem do
   pi é espalhada por uma bolha de texto + bolha de raciocínio + dúzias de cartões, e um
   muro por bolha cortaria uma resposta ao meio. É a mesma noção que o *re-anchor
   dedupe* percorre (`TURN_CAP`). Escreve **só quando a seleção já está fora** do turno
   (a regra do par do `AGENTS.md`), e **só o fim**: a âncora fica onde o leitor a pôs,
   para que a asa que ele segura continue a ser a dele; `setBaseAndExtent` em vez de
   `addRange` para manter os papéis de *anchor*/*focus* (`isBackwards` continua a seguir
   a geometria); `selWriting` fecha a recusão (escrever dispara o próprio evento);
   `turnMemo` evita percorrer o chat a cada evento de um arrastar.
3. **A asa da seleção fica com o dedo.** `selectionHolds(x, y)` dentro do
   `bindPanelDrag`: o **gémeo** do `scrollerWants` (mesma forma de propósito — decidido
   **uma vez por dedo**, no ponto onde o dedo **começou**, e entrega o dedo em vez de o
   tirar de volta). Sem isto, puxar uma alça abria a gaveta — era exatamente o incómodo
   relatado. E as portas que **terminam** uma seleção: o gesto do painel (`onArm`),
   `fullResync`, `insertOlder`, `__bulk` — porque as bolhas delas podem ser exatamente
   aquelas onde a seleção aponta (um *range* num nó desanexado é o comportamento
   fantasma). Deliberadamente **não** um simples rolagem de página: seleccionar → rolar
   → copiar é um fluxo real num telemóvel, e com o corte pelo turno uma seleção que
   sobrevive à rolagem continua limitada a um turno.
4. **Dois toques dentro de uma caixa de código = UMA linha.** A dupla-press nativa
   apanha um fragmento delimitado por espaços, que dentro dum *log* não serve para
   nada; uma linha é exatamente o que se copia do output do pi. O *caret* vem como
   offset de caracteres em `box.textContent` e `pointAtOffset()` mapeia-o de volta para
   (nó, offset) — **um diff espalha o texto por `<span>`s**, por isso um offset direto
   nunca seleciona. A prosa fica com a seleção de palavra nativa **de propósito**: é boa
   e esta porta só a combateria.

**Custo novo:** `--scenario sel` **13 s** (tier `area`); `all` **263 → 270 s**, 26 → **27**
guardas. Corridas de confirmação: `sel` sozinho (13 s, verde), `tables+sel`, `bulk+sel`,
`composer+drawer+windows+tables+sel`, e `nav+groups+bulk+composer+drawer+windows+tables+sel`
= 8 cenários, **0 PROBLEM**, 143 s.

**As cinco mutações, cada uma a mostrar a bandeira com nome (todas repostas byte-clean com `cmp`):**

    M1 a regra do `#chat` comentada
       → css=false; chrome lido `auto` em who/kebab/tstat/insep/outsep/front/notice
         (só o `.tfade` fica `none` — tem regra própria, como se documentou)
    M2 `clampSelToTurn` a devolver logo
       → corte=false e o C) da sonda a queixa reproduzida: «parou no índice 11 (queria 4)
          · atravessa 10 bolhas · 901 chars»
    M3 `selectionHolds` a devolver `false`
       → asa=false: «arrasto a começar NA asa: aberto **true** · seleção ainda com 0 chars»
         — abrir a gaveta a puxar a asa, o incómodo relatado, preto no branco
    M4 porta dos dois toques desligada
       → linha=false: «"" queria "saida 1-L3 zzzzz…" · 0 chars duma caixa de 143»
    M5 os cinco `dropChatSelection()` desligados
       → portas=false: «depois de __bulk: rangeCount **1**, 143 chars» e asa=false (a
         porta do gesto é a mesma função)

**O que só a corrida carregada ensinou** (sozinha, `sel` estava verde; em `--scenario all`
rebentava — três armadilhas diferentes na mesma sonda):

- `.chatTop` **não existe em todos os chats**: passou a leitura obrigatória para
  `.compactCard summary` (o divisor é chrome e está sempre lá) e `.chatTop` ficou opcional,
  impresso. Uma leitura que pode faltar tem de ser tratada como tal, não como falha.
- **«a última bolha com `.md p`» era o divisor de compactação**: o `summary` dele é
  *markdown*, e é `details.compactCard` sem ancestral `.msg`. Marca-se o *fixture*
  (`el.dataset.selfix`) e leem-se **as nossas** bolhas nos actos seguintes.
- **Estacionar uma posição não é escrever `scrollTop` uma vez**: o `stickBottom` do app
  repõe o fundo por baixo do passo. O laço de até 6 escritas, com a rect **daquilo que se
  mede** (a primeira rect da plantação), não a da bolha — uma bolha mais alta que a janela
  do chat nunca pode «caber» nela. Imprime `tries`/`lineTop` para se poder ler.

**Um vermelho que não era meu, provado.** `bulk` fica vermelho quando `nav` corre mesmo
antes (a linha de contagem diz `4 fechadas` com o chat real em `2/6 abertas`); verde
sozinho, verde depois de `groups`, verde depois de `sel`. Provado **pré-existente** a
correr `nav+bulk` de um HEAD limpo extraído com `git archive HEAD | tar -x -C
/tmp/webpi_head` (nada do meu diff lá) — mesma linha de PROBLEM. Esse *archive* é a porta
barata para responder «é meu?» sem tocar numa árvore suja (a alternativa seria *stash* com
trabalho por commitar, exatamente o que a regra do `AGENTS.md` proíbe). Fica registado no
`AGENTS.md` como *soft spot* com predecessor; a diferença real observada (2/6 vs 4/6
fechadas) é a linha de contagem do menu atrasada, não as bolhas — não mexi, e fica dito.

**Não foi feito (deliberado):** nada de duplo-toque na prosa (a palavra nativa fica); nada
de limpar seleção numa rolagem simples; `realhistory.mjs` não cobre seleções (é um
instrumento de pintura de histórico, lê e não escreve).

---

## 2026-11-27 — a faixa do «a linha continua» era larga de mais (e escondia o que avisava)

**O relato, com a imagem.** «O novo *fade* vertical é muito largo, sobretudo na parte que
fica totalmente sem ver o texto. Dá para estreitar um pouco essa parte?» — o *fade*
**de lado** (as bandas `.tfade` do `.prebox`, as mesmas que o `markMoreX()` acende). Na
captura do utilizador via-se a razão: a banda direita era uma barra sólida que tapava
uma dezena de caracteres de código.

**A geometria, medida antes de mexer** (e é a conta que explica a queixa, não o gosto):
o token era `width: 1.8em` com a rampa do gradiente a terminar aos **30%**. O `em` da
banda **não é** o do código (12 px) — é o do *wrapper* (a fonte do chat, 15 px), porque a
banda é uma irmã do `<pre>`, não um filho. Logo: **27 px** de banda, dos quais
**18,9 px** (70%) totalmente sólidos. Estava tudo certo na regra e errado no desenho: o
`AGENTS.md` dizia bem («a rampa é lida da própria largura da banda, CSS e JS não podem
derivar») — ninguém tinha reparado que essa largura era grande de propósito acidental.

**O que mudou (uma peça só, o par largura+ponto do gradiente):** `width: 1.2em` com o
gradiente sólido aos **72%** → **18 px** de banda, **5 px** sólidos (28%). A rampa passa
a correr quase toda a banda, por isso o corte lê-se como texto a dissolver-se e a parte
opaca é uma franja de meia linha, não uma parede. Em `app.js` só o comentário e o
*fallback* do `fadeRampX()`: o valor usado quando as duas bandas estão escondidas
(`display:none` → `width:auto` → `NaN`) passou de 22 para **18**, para continuar perto do
token — e a leitura passou a percorrer **todas** as bandas e a usar a primeira que esteja
pintada, porque a primeira do DOM é a esquerda e, quando ela está escondida, a largura lida
era `auto` e o *ramp* caía no *fallback* (medido: banda pintada 18 px, *ramp* 14 px).

**A guarda nova (metade do `--scenario tables`, 9 s, custo não se mexeu):** duas bandeiras
com nome, ambas medidas na página real:
`banda estreita` — o **solido** é no máximo metade da banda e no máximo 8 px (a relação,
não um número de gosto), lida do token e do ponto do gradiente **no CSS expedido** mais os
px que a página pinta; `css/js do ramp de acordo` — a largura que a página pinta é a
largura que o `markMoreX()` usa para dividir, e é o token `em` × a fonte da banda. **O
`AGENTS.md` afirmava que «CSS e JS não podem derivar» sem ter dono** — passou a ter.

**As duas mutações (repostas byte-clean com `cmp`):**

    A  o CSS de volta a `1.8em` + gradiente a 30% (a geometria antiga, tal e qual)
       → «27px pintados · rampa ate 30% => SOLIDOS 18.9px (70% da banda)» e
         «banda estreita false» — a queixa do utilizador, em números
    B  `fadeRampX()` a devolver a constante 22 em vez de ler o CSS
       → «css/js do ramp de acordo false» — a deriva que a nota do `AGENTS.md` jurava
         impossível, nomeada

Corridas: `tables` sozinho 9 s (verde), `tables+drawer` 20 s (verde — o passo do *drag* do
bloco de código na gaveta não se importa com a largura, as bandas são
`pointer-events: none`), e a captura `--shots` do mesmo cenário mostra o bloco com o corte
a dissolver-se em ~18 px.

---

## 2026-11-27 — favouritas: a lista é do servidor, e o cenário apanhou um bug no primeiro dia

**O pedido.** «Avancemos agora para os favoritos» — pastas marcadas pelo leitor, para não
andar sempre a escrever caminhos. O esboço do utilizador propunha *localStorage* «com um
token, para não andar à mistura de outros *localStorages*». O token não ficou: *localStorage*
já é isolado por origem, por isso o valor já não se mistura com o de nenhum outro site; e
qualquer coisa que consiga ler esse valor já tem o `app.js` e o `server.py` à frente. O que
importava era outra coisa: **o pedido era «o mesmo utilizador em vários aparelhos»**, e o
telemóvel e o portátil batem no MESMO processo — uma lista em cada browser seria duas listas.
Ficou em `config.json → "favs"` (uma chave ao lado das outras, não um ficheiro novo, não
*localStorage*).

**As portas.** `POST /api/favs` com `{path, want}`; a lista volta por onde a página já
pergunta — `/api/status` —, por isso `adoptFavs()` corre no mesmo sítio onde o estado já era
adoptado e não há `GET /api/favs` (o `servercheck` exige o 404). A escrita é
leitura-modificação-escrita do ficheiro com `os.replace`; a leitura tem cache pelo *mtime*,
por isso editar o `config.json` à mão funciona e é lido na volta seguinte.

**O bug que o cenário apanhou na primeira corrida, antes de eu o ter escrito como regra.**
A guarda «isto é uma pasta?» estava à frente dos DOIS verbos. Resultado medido no `--scenario
favs`: depois de tirar a pasta do disco, o ✕ da sua linha respondia 400 e a linha ficava
`{"rows": 2}` — **a estrela de uma pasta que já não existe tornava-se impossível de remover
de um telefone**, que era exatamente o caso que o desenho tinha prometido guardar («a linha
fica, é a única porta para a limpar»). O `isdir` passou a guardar só quem *ganha* estrela;
`favs_remove_needs_no_folder` e `favs_gone_cannot_be_re_earned` são hoje as duas verificações
que o dizem. O `--scenario favs` imprime o caso: a linha de `sumiu` continua, e a recusa é
dita na língua da página («that directory does not exist» → «essa pasta não existe»).

**A armadilha do esboço, que o `AGENTS.md` agora proíbe:** renderizar as favoritas dentro de
`#dirList`. `browse()` faz `list.innerHTML = ''` à lista de pastas em TODA a navegação — as
favoritas desapareciam do ecrã enquanto o servidor as continuava a ter. `#favList` é uma
lista separada, e a mutação U-C (um só `innerHTML = ''` para as duas) foi corrida para que
essa proibição tenha bandeira: `persistir/navegar/desestrelar/vazio` falsos, com
`tocar numa favorita: {cur: []}` impresso.

**Instrumentos.** `tools/servercheck.py` foi de 44 para **60** verificações (~2 s, sem
browser); a sandbox passou a ter o seu próprio `config.json` e o seu próprio VAPID, e a
verificação `favs_never_touch_the_real_config` compara a config REAL da instalação antes e
depois. O cenário novo `favs` (tier `area`, **24 s**, 11 bandeiras com nome) faz toques
verdadeiros na gaveta e um `location.reload()` verdadeiro — a lista volta do disco, sem
*localStorage* — e verifica que a ordem vem do servidor, que uma favorita navega **e alinha o
painel**, que o ✕ não abre a pasta nem a apaga, e que sem favoritas não há legenda nenhuma.

**As mutações (todas repostas byte-clean, provadas com `cmp`):**

    S-A  `write_favs` a escrever a CONFIG em memória em vez do ficheiro
         → três falhas com nome: `human_key` desaparece do ficheiro, o `push.ttl`
           escrito à mão volta ao default 300, e as duas verificações da config
           partida deixam de dizer 500 (a escrita «conserta» por cima)
    S-B  o teto de 64 fora      → `favs_cap_holds`
    S-C  o `isdir` de volta aos dois verbos → `favs_remove_needs_no_folder`
    U-A  `setFav` sem POST      → estrela não chega ao disco (`config.json no sandbox: undefined`)
    U-B  a linha navega sem `true` → `alinhar false`, com o painel parado a 356 px do topo
    U-C  um wipe para as duas listas → as favoritas somem ao navegar

**A primeira versão da U-B foi vacua, e a lição fica no `AGENTS.md`:** a âncora
`el.onclick = () => browse(path, true);` existe **duas vezes** no ficheiro (na linha de pasta
`dirEntry` e na de favorita); `str.replace(..., 1)` mudou a primeira e a corrida veio verde
sobre uma aplicação que a mutação não tinha tocado. Agora: `assert count == 1` e imprimir a
linha que mudou.

**Uma bandeira vermelha que não era da aplicação.** O `--scenario side` ficou vermelho
**sozinho** no mesmo dia em que a legenda «Diretório atual» (+~30 px) entrou no painel: o
passo tocava sempre na linha chamada `pasta_3`, e com a legenda nova essa linha saiu da banda
visível da gaveta — `rowPt` vinha `null`, a sequência de toques não acontecia, e `alignOk` ia
vermelho sem nomear nada. Corrigiu-se o instrumento (toca em QUALQUER linha de pasta totalmente
à vista, e imprime quantas havia) e o *fixture* (todas as `pasta_i` passam a ter filhos: tocar
numa pasta VAZIA não pode alinhar um painel, porque não há lista suficiente para rolar).
`side` re-meedido: **22 s**, como antes.

---

## 2026-11-27 — uma guarda que cobrava à aplicação o atraso do amostrador

**O sinal.** `--scenario groups` vermelho **sozinho**, quando antes estava verde sozinho
sempre. Confirmado com o *archive*: `git archive HEAD | tar -x -C /tmp/webpi_head2` → HEAD
verde 3/3, minha árvore vermelha 2/2. Era meu, e não era ruído.

**O que a guarda dizia.** Dentro de `motionOk`, o termo «a aresta estabilizada é onde o último
quadro a pôs (`<= 1 px`)». **O que aconteceu:** com a legenda nova, o corpo de Sessões cresceu
~50 px e passou a haver mais corpo debaixo da dobra — e o troço debaixo da dobra anda a
`GROUP_TAIL_SPEEDUP`× (3×), ~180 px por quadro. Uma amostra `requestAnimationFrame` cai
legitimamente um troço antes do fim da animação. Medido na página: última amostra **623 px**,
o *keyframe* final da animação **768 px**, a caixa estabilizada **768 px**. A aplicação nunca
saltou; saltou a amostra, e o topo da primeira secção estava 2 px do lado errado de um
tolerância de 1 px por causa da fase.

**O que ficou no lugar (substituição, não afrouxamento).** A afirmação é «a entrega é
silenciosa», e ela tem uma forma que não depende de quando se amostra: **a altura que a
animação diz que vai alcançar** (o último *keyframe*, lido do efeito com
`effect.getKeyframes()`) **tem de ser a altura que a CSS dá depois** (±1 px), e mais
`getAnimations().length === 0` no repouso. O par antigo (aresta estabilizada vs última
amostra) continua **impresso** na linha do traço, para que uma deriva continue visível sem
ser cobrada à aplicação. A mutação que prova que a guarda nova morde:

    MG-1  `const to = expand ? nat : 0` → `nat - 60` (a animação acaba 60 px antes de
          onde a CSS deixa a caixa)
          → `handoffA=false (keyframe 708px vs caixa 768px)`, três dos quatro traços
            falsos (okA/okC/okD), `motionOk=false` — reproduz a classe de erro que o
            `AGENTS.md` já documenta («uma caixa presa a um pixel medido deixa de
            crescer com o conteúdo vivo»)

Também passou a imprimir as **partes** de `motionOk` (era uma conjunção longa que só dizia a
bandeira final) e o objeto cru de cada traço, que foi o que permitiu ler «okA=false» e ir
procurar o termo exato em vez de adivinhar qual.

**O par `groups+favs`, e o que dele se sabe (medido, sem hipótese escrita como facto).** Em
parelha, `groups` ficou vermelho com `okA..okD` todos verdadeiros — o termo que caiu não é o
da entrega, é outro de `motionOk` (a caixa de Sessões está mais alta num sandbox onde outro
cenário já mexeu nas pastas partilhadas do *fixture*: os *mkdir* e `rmSync` de um cenário são
o *fixture* do seguinte). Prove-se que **não é do meu diff** com o *archive* de HEAD limpo:
mesma parelha, mesma bandeira (16/17) com zero do diff lá. Com a guarda da entrega trocada, o
`--scenario all` (onde `bulk` corre mesmo antes de `groups`) veio 28/28 — uma corrida, não
três; fica dito como *soft spot* com predecessor, tal como a linha de contagem do `bulk`.

**Corridas do registo:** `groups` sozinho **38 s** verde com a guarda nova;
`--scenario all` **291 s, 28 bandeiras, 0 PROBLEM** (2026-11-27) — o `groups` carregado que
costumava cair pela tolerância do pico não caiu nessa corrida, e o pico continua 63/60 contra
o teto declarado de 60 e a tolerância de 81. O termo do pico (`trA.peak <= GROUP_PEAK_MAX`)
não foi tocado.

---

## 2026-11-27 — «nunca é re-rolada» tinha dono só para uma das metades

**O que se foi procurar.** A frase final do `--scenario groups` diz que *a lista interior
nunca é re-rolada* enquanto o *roll* de um grupo manda a caixa por cima dela. Essa palavra —
«nunca» — cobre dois instantes: **durante** o *roll* e **depois** de a caixa aterrar. O
durante tinha dono (`rollDown` afirma `parked.top > 0 && rMid.sb.dl === parked.top`, e o
*park* é um *scroll* a sério: o *fixture* do `side` deixava a lista curta, por isso o próprio
`groups` empresta um `#gScrollPad` de 400 px ao `#dirList` e tira-o no fim — sem o pad, o
*park* pedido era 0, `parked=0` e a comparação `30 === 0` era verdade porque nenhum dos dois
veio de um *scroll*). O depois era **impresso e nada mais**.

**A mutação que o mostrou (MUT GB, com a árvore de HEAD intacta):** no `finish` do *roll*,
`if (expand) { const dl = $('dirList'); if (dl) dl.scrollTop = 0; }` — exatamente o gesto
que a frase proíbe, no instante em que a caixa volta a ser CSS. Resultado: **todas as
bandeiras verdadeiras** e a linha impressa a dizer «scroll da lista `30/202px -> 30 durante,
0 reaberta`». A aplicação estava a fazer a coisa certa; a asserção não estava lá.

**O que ficou (`fbb5961`):** `rollEnds` passa a afirmar `rOpen.sb.dl === parked.top`. Com a
asserção nova, a mesma MUT GB fecha `rollEnds` e o cenário fica PROBLEM; limpo, 38 s verde
(com `30 === 30`).

**Uma suspeita minha que estava errada, e fica dito para ninguém a repetir.** A meio do
trabalho afirmei que `pinOk` era vacua («a caixa cresce com o filho plantado em qualquer
das situações, o `grew >= box` é sempre verdade»). É falsa: com MUT GA — deixar a caixa
presa ao pixel medido no fim do *roll* (`body.style.height = scrollHeight + 'px'`) — a
corrida veio `pinOk=false`, `rollEnds=false`, `motionOk=false`, com `fechada none/"719px"`
impresso. O `grow` planta um filho **dentro** da caixa, por isso um pino de altura não a
deixa crescer: a alegação do pino já tinha dono desde antes. O que não tinha dono era a
outra metade, a do *scroll*.

## 2026-11-27 — «não era suposto a estrela ficar na mesma linha?» era, e não estava

A pergunta do utilizador, com uma fotografia em que a primeira linha das favoritas
parecia não ter nada: **«Não era suposto a estrela ficar na mesma linha dos
directórios?»** A minha resposta anterior, dita *sem medir* e apoiada só no comentário
do CSS («the path on ONE line»), tinha sido «está na mesma linha, é deliberado».
Estava errado; fica escrito aqui como ficou errado.

O que a sonda nova (`lineGeo`, a pedir `getBoundingClientRect()` dos três elementos de
`#favList .entry.fav`) mostrou na gaveta a 390 px, **antes** do reparo:

```
rowDisplay block · rowH 56 · estrela t102–122 (centro y 112) · caminho t125–143 (centro y 134)
✕ centro y 123 · sameLine false
```

Ou seja: a estrela sozinha numa linha e o caminho na linha de baixo — que é exatamente
o que a fotografia mostrava («linha vazia»: a estrela em cima, o texto abaixo do recorte).
O comentário dizia uma coisa e a cascata outra: `.entry.fav` era um **bloco** e
`<div class="nm">` herda `display: block` de `.entry .nm` (as linhas de sessão), que é o
que faz um elemento de linha cair para a linha seguinte. A ellipsis (`text-overflow`,
herdada de `.entry .nm`) nunca chegava a morder, porque a caixa do caminho era *mais
larga* do que a linha, não mais estreita.

O reparo é o de sempre nestas situações: **um flex row** (`display: flex;
align-items: center; gap: 6px`), marcador `flex: none` (centrado no eixo da linha, não na
baseline — a mesma lição do menu ⋯), caminho `flex: 1; min-width: 0` (a mesma minimum que
o input da linha do caminho precisou). Medido depois: `rowH 34`, estrela/caminho/✕ com os
três centros em **y 112**, `sameLine true` nos três níveis (390, 320, 1200).

**A mutação que prova que a bandeira morde (MCSS):** tirar a regra do flex e deixar
outra vez o bloco → `rowDisplay block`, `rowH 59`, estrela t106–126, caminho t128–146,
`sameLine false`, `mesmaLinha=false`, cenário `PROBLEM`. Reposta com `cp` e `cmp`
(byte-clean). Sem esta bandeira, o cenário das favoritas tinha 11 flags todas verdadeiras
com a linha partida ao meio — `geomOk` media a *linha do caminho* (input, «Ir», ✕), nunca
as linhas da lista.

Duas coisas que este bug também mostrou, e que valem mais do que o reparo:

- **Um comentário de CSS que descreve geometria não é prova.** Estava escrito «the path on
  ONE line» acima da regra que a partia em duas. A prova é um par de rects por nível — foi
  isso que passou a ser `mesmaLinha`.
- **A sonda que lê a geometria tem de a ler enquanto o alvo existe.** Tirada depois dos
  passos do ✕, a leitura do nível estreito devolvia `null` (a lista já estava vazia) e um
  `null` numa bandeira lê-se como «a aplicação partiu», não como «a sonda foi tarde». As
  três leituras (390 / 320 / 1200) passam agora *seguidas*, com a lista ainda a ter linha.

Custo: `favs` 24→25 s; `all` re-medido a 291 s (28 bandeiras). Uma corrida carregada do
`all` voltou a vermelho no termo do pico do `groups` (`peakA=91` contra a tolerância de 81
— a fragilidade já escrita acima); o `groups` sozinho ficou verde três vezes seguidas
(`peakA=63`), e nada neste diff toca o rolamento da barra lateral.

## 2026-11-27 — o ✕ da gaveta: a largura que se lhe cedia era a resposta errada

A pergunta encadeou-se, e foi a objeção do utilizador — não uma sonda minha — que
desmontou o desenho:

1. «em mobile o form não ocupa o width todo do sidebar; em desktop ocupa, como devia».
   Medido: o `.pathrow` vai de 12 a 319, exatamente a caixa de conteúdo do `section`
   (`sec [0…331]`, `secPad 10×12`) — o *recipiente* não estava curto; o buraco era
   *dentro* dele, os 46 px de `padding-right` que a linha cedia ao ✕ da gaveta.
2. «Não dá para simplesmente ignorar o X no cálculo. O X só lá passa numa zona muito
   específica do scroll, e noutros botões esse X nem sequer é considerado.»
3. A regra que ficou: «por mim o conteúdo do sidebar todo pode ficar à largura total, a
   única exigência é que um press no X tenha sempre prioridade sobre o que está por baixo».

**A medição que matou a cessão.** O ✕ é `position: fixed`, por isso não se mexe com o
painel; perguntei à pilha `elementsFromPoint` no centro dele, em três posições do
`scrollTop` do `aside`:

```
painel a    0px: primeiro o ✕, por baixo → #grpSessionsHead  (cabeçalho clicável)
painel a  206px: primeiro o ✕, por baixo → section
painel a  458px: primeiro o ✕, por baixo → div.entry         (uma fileira de pastas!)
0 das 3 posições com a linha do caminho debaixo do ✕
```

A cessão pagava 46 px a **todo** o scroll por uma janela estreita (medida alinhada: linha
y 24…63, círculo y 12…50 → 26 px de altura em comum), e nos dois sítios onde o ✕ passa
mesmo sobre controlos ela não protegia nada. Pior: o terceiro caso é uma fileira de
pastas — um toque naquele ponto fecha a gaveta em vez de abrir a pasta, e nenhuma guarda
o via, porque o `side` sempre escolheu fileiras no *meio* do painel.

**O que aconteceu quando a cessão saiu (apanhado pelo cenário, não por mim):** sem os
46 px, a ☆ passou para o fim da linha (283…319) exatamente por baixo do círculo
(280…318) — e o ✕ ganhou o toque, como a regra diz. O toque em *estrelar* passou a fechar
a gaveta: 11 das 13 bandeiras do `favs` caíram de uma vez. Estava certo segundo a regra, e
continuava inaceitável: naquela janela não havia como estrelar a pasta.

**O reparo coerente** é o estado de aterragem nunca deixar um controlo debaixo do círculo.
`revealDirPanel()` já alinhava o cabeçalho «Diretórios» pelo topo do painel; passa depois a
empurrar até o fundo do círculo ficar acima do topo da linha do caminho. Empurrar para
baixo é **menos scroll** — a primeira versão fez `scrollTop += need` e o `side` mostrou-o
na hora (`align −25`, `st` colado no `max`, a cabeça *acima* do topo): a bandeira imprimia
os números, e o erro passou de uma hora para um minuto. Corrigido: `Math.max(0, st − need)`.
Medido a 390 px: cabeçalho 33 px abaixo do topo do painel, linha a começar 6 px abaixo do
fundo do círculo, e a ☆ outra vez tocável.

**Guardas, cada metade com dona** (`side`, mais uma no `favs`):

- `stackOk` — nas três posições, o primeiro elemento no centro do ✕ é o ✕;
- `pressOk` — **toque real** no centro do ✕ com uma fileira por baixo: fecha a gaveta
  (`true`) e não abre a pasta (`navegou false`). A pilha sozinha não prova um toque;
- `fillOk` / `larguraTotal` — `padding-right: 0px` e o fim da linha = direita do
  `section` − 12, nos dois níveis, com `docX<=0`: é o travão a quem «repor» a cessão;
- `alignOk` — passou a **par**: cabeçalho ao/abaixo do topo **e** linha desimpedida do ✕.
  A palavra «alinhar» já não queria dizer só «colado no topo», e a frase do veredicto
  dizia mais do que as asserções detrás.

**As três mutações** (todas repostas com `cmp`, byte-clean): M-D tirar o empurrão →
`alignOk=false` e o `favs` desaba (o toque na estrela vira toque no ✕ — a cena inteira
cai, exatamente como prevíamos); M-E `#closeMenu { pointer-events: none }` → `stackOk` e
`pressOk` falsas; M-F a cessão de 46 px de volta → `fillOk` falsa e no `favs`
`larguraTotal`/`geomOk` falsas.

Custos re-medidos: `side` 22→24 s, `favs` 24→26 s, `all` 291→294 s (28 bandeiras). Na
corrida carregada das 28, o `bulk` ficou vermelho num termo diferente do já escrito
(«expandir todas» abriu 3/6): verde sozinho (40 s), verde em `side+bulk` duas vezes, verde
em `groups+bulk` na árvore suja **e** num `git archive HEAD~2` limpo — o diff em questão
era o ✕ da gaveta, a anos-luz das cards do chat. Fica anotado no sítio da outra
observação do `bulk`.

Duas notas de honestidade: primeiro, defendi um desenho que estava errado com números
certos («a linha ocupa tudo; o buraco é a faixa reservada») — a objeção do utilizador é
que encontrou o erro, não a minha sonda. Segundo, citei nesta linha duas vezes valores que
não tinha medido naquele momento; o remédio foi ir medi-los, e é o que está acima.

## 2026-11-27 — alinhar o painel só quando os Diretórios não cabem na janela

O pedido de 2026-11-26 («ao mudar de directório, alinhar o sidebar pelo título
«Diretórios») recebeu um recorte: «apenas fazer scroll se a parte dos directórios não
couber toda verticalmente na janela. Se couber, deixar o scroll quieto e sossegado», com
duas notas que vieram antes do código: o cálculo tem de ser feito **depois** de carregar o
directório novo («só aí se sabe o tamanho»), e a altura que conta é a do `div` em pixeis
pintados, não `nº de directórios × altura da linha` — «se apenas forem visíveis 5 mas
existirem 20, a altura deve reflectir os 5 visíveis, não os 20» (no desktop a lista traz
barra autónoma).

**O que a medição mostrou (a 390×700, painel = `aside` inteiro, janela 700px):**

```
secção «Diretórios» com 21 fileiras listadas (aa_cheia): 912px  > 700 → não cabe → alinha
secção com 5 fileiras (pasta_0):                         340px ≤ 700 → cabe → fica quieto
a MESMA aa_cheia a 1200×900 (lista capped a 26vh):       393px ≤ 847 → cabe → fica quieto
```

Geometria retirada destes números: linha ≈36px, secção sem linhas ≈160px → a pontos de
cruzamento a 700px de janela são ~16 fileiras. É por isso que os *fixtures* do `side`
foram dimensionados (20 filhos onde tem de não caber, 4 onde tem de caber) e não o
contrário: sem tamanhos conhecidos, a bandeira «cabe/não cabe» fica a depender do acaso
de quantas pastas o sandbox tem.

A nota do utilizador sobre o desktop é a que faz o `getBoundingClientRect()` ser o único
modo honesto de medir: uma lista capped a 26vh **pinta** a altura visível (234px), e é
essa a altura que a decisão precisa — o `scrollHeight` do `div` (os 20 directórios todos)
daria 750px e faria o desktop alinhar sempre, outra vez. Assim, a largo o painel
praticamente nunca se mexe: a janela é alta e as listas têm barra própria.

**As três guardas novas, cada metade com dona** (`side`):

- `alignOk` — pediu-se-lhe a metade que faltava: `atGo.fits === false` e
  `afterTap.fits === false`, ou seja, a aterragem alinhada foi medida num instante em que
  alinhar **era** obrigatório (antes bastava «colado no topo», o que também é verdade
  quando a aplicação não tinha nada para alinhar);
- `quietOk` — a pasta que cabe: painel estacionado a 0, o título a 356px abaixo do topo,
  e depois do «Ir» → `st` continua 0, o título continua a 356px. Não-vácuo por três
  termos: `max = 458px` (havia para onde ir), o título continua longe do topo (a
  aplicação teria colado lá), e é a mesma porta (o «Ir») que alinhou no passo anterior;
- `wideQuietOk` — a mesma pasta de 20 filhos ao nível largo: 21 fileiras no `#dirList`,
  secção pintada 393px contra uma janela de 847px → cabe → o scroll não se mexe (0→0, com
  365px de scroll disponível). Esta é a frase do pedido toda ela.

**A mutação que prova as duas metades novas** (M-G, `if (false && …)` na cláusula «cabe»,
reposta com `git checkout --` e `git diff` vazio a prová-lo): `quietOk=false`
(«painel 0px → 323px, título a 33px») e `wideQuietOk=false`, com `alignOk=true` — exacto:
tirar a regra não estraga o alinhar, só deixa de perguntar se valia a pena. Correu a
metade errada primeiro: escrevi `&& false` no FIM da condição e o `||`/`&&` do resto
anulava a mutação (silenciosa, verde); a mutação tinha de desligar a cláusula inteira.

**O `favs` caiu 11 bandeiras de 12, e a culpa foi do *helper* do cenário, não da
aplicação.** `tapEl`/`tapRow` traziam a linha para cima com `revealDirPanel()`; no
momento em que essa porta passou a poder não fazer nada (uma favorita vazia cabe toda), o
parque não alinhava, o toque ia ter a y=43 — dentro do círculo do ✕ da gaveta, que ganha
sempre — e a gaveta fechava-se. Estacionar o painel passou a ser trabalho do cenário
(`parkFor`: alinhar e depois empurrar para baixo até o controlo começar abaixo do fundo do
✕, os mesmos dois gestos, escritos onde são necessários) e imprime o que fez. A lição vai
na regra do harness: um *helper* que alinha não pode chamar a porta que o passo vai testar.

**Custos:** `side` 24→26 s (uma navegação e um parque por nível), `favs` mantém-se 25–26 s
(só o *fixture* cresceu: 6→20 filhos, para que a metade «alinha» continue a ter de
alinhar), `all` re-medido **294 s, 28/28 verde** — a mesma banda de antes.

## 2026-11-27 — a âncora do painel passou do título «Diretórios» para a legenda «Diretório atual»

O corte anterior («só alinha se não couber») não bastou: «vamos alinhar pelo \"diretório
atual\"», com três regras e a razão nelas mesmas — «a ideia é permitir uma navegação rápida
dos directórios, o que não acontece porque o sidebar está sempre a fazer scroll para trás e
para a frente».

1. a categoria estiver **acima** do topo do painel → alinha o topo por ela;
2. não estando acima:
   2a. se a lista nova **não couber** toda → alinha o topo por ela;
   2b. se couber → a legenda fica **exactamente ao mesmo píxel do ecrã**, nem que para isso
       tenha de se fazer scroll à janela.

**O desenho.** Em `browse()`, antes de qualquer repintura, captura-se `dirNowPixel()` (o píxel
da legenda medido contra a borda de topo do `aside`, por isso a altura do cabeçalho nunca
entra no número); `revealDirPanel(anchor)` decide depois da pasta nova estar pintada e do
`await loadSessions()`. As regras 1 e 2a são o MESMO gesto (`scrollTop += top()`) e vivem no
mesmo ramal; a 2b é o pin: `scrollTop = (píxel actual + scroll) − anchor`, que desfaz o
deslocamento que a repintura de cima causou. O que «cabe» são as caixas **pintadas** da
legenda e da lista (`getBoundingClientRect()` da legenda ao fundo da caixa da lista), nunca
`scrollHeight` nem nº×altura.

**Medido (390×700, janela do painel = 700px):**

```
2a, «Ir» para aa_cheia (20 filhos):  legenda 431px → 37px   (categoria pintada 771px > 700px)
2a, toque numa pasta:                legenda 560px → 37px   (painel a 394 de 1030, 1ª fileira
                                                               desimpedida do ✕: true)
1,  legenda estacionada a -249px:    → 116px, painel a 315 de 315 (o máximo) — ver abaixo
2b, pin_from (0 sessões) → pin_to (3): 201px → 202px, com 129px de deslocamento DESFEITO
a largo, a MESMA pasta de 20 filhos:  categoria 254px vs janela 847px → PINADA 200px → 201px
```

**Duas consequências da geometria, medidas e impressas, para ninguém as «corrigir»:**

- uma legenda só *chega* ao topo se houver uma janela de conteúdo **por baixo** dela
  (`offset ≤ max ⟺ o que está abaixo ≥ janela`). Com uma lista que cabe, isso é falso por
  definição: a regra 1 não pode colar a legenda na borda — cola-a o mais alto que o painel
  aguenta (`scrollTop = max`; medido 116px). O que a regra 1 faz de verdade é **não** seguir o
  pin: o pin visava um píxel que já estava fora do topo, e deixaria lá a lista para onde o
  leitor acabou de navegar. Por isso `rule1Ok` asserta o que o olho vê (a legenda voltou para
  dentro; o píxel NÃO foi preservado, `atR1.cap − atTop1.cap > 50`) e não um valor de scroll
  que só um dos ramales produziria — no caso «cabe» os dois ramais **dão o mesmo scroll**,
  porque ambos batem no `max`. Não há mutação que separe os dois nesse estado; escrevo-o aqui
  para alguém não ir procurar uma.
- ao nível largo as regras 1 e 2a são **inalcançáveis**: o scroll máximo do painel (494px) é
  mais curto que o offset da legenda (554px) e a categoria (254px) mais curta que a janela
  (847px). Ou seja, a largo o painel *só* pinha — inclusive uma pasta de 20 directórios, que é
  exactamente o «os 5 visíveis, não os 20» do pedido. O cenário imprime os três números com
  `reachW` em vez de fingir que uma guarda correu.

**O *fixture* que faz a regra 2b morder.** A única coisa acima da legenda que depende da pasta
é a **lista de sessões** (`loadSessions` repinta-a antes do acto) — sem uma diferença real
entre as duas pastas o pin não tem nada para desfazer e a bandeira passava com a aplicação a
não fazer nada. Por isso o par `pin_from` / `pin_to` é **idêntico em pastas** (12 filhos cada,
as duas listas cabem) e só diferem nas sessões: 0 e 3, escritas em JSONL no directório que
o próprio `server.py` nomeia (`session_dir_name`), porque é o servidor que decide o que a
lista é, não a página. A bandeira exige `ses: 0 → 3` e que o deslocamento medido seja ≥ 20px;
sem o pin o píxel sairia 129px ao lado.

**O ✕ da gaveta mudou de protegido.** Com a âncora na legenda, o que fica por baixo do círculo
depois de alinhar deixou de ser a linha do caminho (essa subiu para CIMA da legenda e sai pela
borda) e passou a ser a **primeira fileira de pastas** — justo aquilo que o leitor vai tocar.
O empurrão é o mesmo (`Math.max(0, st − need)`), com o alvo trocado; a legenda é um título
(chrome, nunca alvo de toque) e pode ficar por baixo do círculo. No `favs`, o `clearX` antigo
(a linha do caminho desimpedida) passou a impresso-informativo: a sua resposta certa é `false`
de propósito nesse estado, e a asserção passou para `clearRow`.

**Mutação M-H** (ramal do alinhamento desligado, `if (false && …)`, repostas com
`git checkout --` e `git diff` vazio): `alignOk=false` com os dois portais a mostrar o número
certo — pelo «Ir» a legenda ficava a **432px** em vez de 37px, e pelo toque a **431px** em vez
de 37px, 6/21 fileiras à vista em vez de 18. O `rule1Ok` foi vermelho por um motivo que não
era o seu: a asserção da *pré-condição* (a legenda acima do topo) falhou porque o estado de
entrada vinha do pouso do passo anterior, que a mutação tinha mudado. Remédio ao lado da
regra do harness: o passo passa a **estabelecer** o próprio estado (`parkCap(-250)` põe a
legenda acima da borda a partir do offset dela, em vez de «soma 300 ao que lá estava»), e o
comentário do *helper* diz porquê — um parque que depende do predecessor faz a guarda seguinte
falhar na pré-condição em vez do resultado.

**Custos re-medidos:** `side` 26→30 s (um parque e uma navegação por regra, mais o *fixture*
de sessões), `favs` mantém-se 26 s, `all` 294→**298 s**, 28/28 verde. Nota de método: as
duas corridas de `all` (a verde e esta) foram a sério, uma de cada vez; e o `side` verde
antes da mutação e vermelho com ela é o par que a AGENTS pede, não duas corridas soltas.

---

## 2026-11-27 · «o diretório atual é uma linha da sua lista, e cada pasta tem estrela»

O pedido, em três frases do utilizador:

> «que fique destacado a linha do caminho / diretório atual (que ao clicar permite editar)
> e com o cursor de mudar para maozinha, em vez do cursor para escrever, com tooltip
> «Carregar para alterar directório»»
> «[botão favoritar/remover]» (no esboço, um ★ ao lado de cada pasta)
> «Em todas, como dizes» · «Fica sim» (o título «Diretórios» fica) · «estrela sai durante edição»

O desenho antigo era `[/caminho] [Ir] [★]` colado por baixo de «Diretórios», e a lista de
pastas por baixo das favoritas. O que passou: «Diretórios» (título da secção) → Favoritas →
**«Diretório atual»** (legenda) → **a linha do caminho** → a lista de pastas. A legenda e a
sua lista ficaram juntas de propósito: separá-las tornaria a âncora do pouso (`dirNowHead`)
numa coisa e a lista que ela anuncia noutra, e as regras 1/2a/2b medem «o que cabe por baixo
da legenda».

### Anatomia que ficou escrita no CSS, não na conversa

- `#curRow` = `#pathBtn` (o caminho, um `<button>`) + `#pathInput` + `#goBtn` + `#favBtn`.
  Em repouso só se vê o botão e a estrela; o campo e «Ir» têm `hidden`, e é `setPathEdit()`
  que os troca. A linha é `cursor: pointer`, `title` = caminho + salto duplo + `(Toque para
  alterar)`, `aria-label` = caminho + `—` + o verbo (uma linha só, porque um AT não ouve
  um salto de linha).
- Estrela em **todas** as fileiras de pasta (`.rowstar`), com `aria-pressed` a mandar no
  preenchimento e o svg **clonado** do `#favBtn` — a mesma razão das favoritas: uma dona da
  geometria, nunca três cópias a derivar.
- A banda de 32 px à direita paga-se em **todas** as fileiras e nunca aparece/desaparece:
  um `padding-right` que só as estreladas usassem re-quebraria os nomes da lista que o olho
  está a percorrer (é a mesma razão pela qual nenhuma linha muda a largura do texto). O
  desenho escolhido pelo utilizador foi o ★ ténue (opacidade 0,4) como o ✕ das favoritas.
- As fileiras de pasta ganharam `.nm` (uma linha com elipse, o caminho completo no `title`):
  com uma banda à direita, um nome partido em duas linhas passa por baixo dela.

### Medições (todas com `getBoundingClientRect()`, nenhuma com comentário do CSS)

- **As três espécies de linha pintam à mesma altura:** linha do diretório atual **35px**,
  fileira de pasta **33px**, fileira de favorita **34px**. Era isso que «sem aumentar muito
  ao tamanho da linha» queria dizer, e passou a ser bandeira (`rowStarsOk`), não impressão.
- **A linha crescia ao abrir o editor: 35px → 39px.** O culpado não foi o campo (30px depois
  de lhe pôr `line-height: 1.12; padding: 5px 8px`) — foi o **botão «Ir»** (39px), alto por
  `button { font-size: 16px }` do nível telemóvel com o `normal` do UA. A primeira correção
  (só o campo) deixou a bandeira vermelha com `kids: "pathInput:30 goBtn:39"` impresso, e foi
  esse impresso que disse onde mexer. O `line-height`/`padding` do `Ir` fecharam o par em 35px.
  A estrela sair durante a edição (pedido C) é a outra metade do mesmo `editOk`.
- **A banda da estrela, medida pela caixa errada:** o botão tem 6px de padding transparente,
  por isso `star.left − nome.right` dava **−3px** (sobreposição falsa) enquanto a **tinta**
  (o svg) começa 3px depois do fim do nome. A bandeira mede a tinta e imprime os dois números.
- **O segundo toque estrelou a pasta errada** (`config.json` apanhou `sub_6` que ninguém
  pediu): a primeira estrela acrescenta uma linha à lista de favoritas, que vive **acima** da
  lista de pastas e por isso empurra todas as fileiras 34px para baixo. Apontar para o mesmo
  ponto duas vezes não é apontar para a mesma estrela — o ponto é **relido antes de cada
  toque** (e a linha centrada na janela: `y=699` numa janela de 700px não é um toque).
- **Sonda minha, não da aplicação:** no centro da estrela o elemento por cima é o **svg** do
  botão, e `classList.contains('rowstar')` diz `false`. A pergunta certa é
  `closest('.rowstar')`.

### As mutações que provam que as bandeiras novas mordem

| mutação (aplicada e repostas por texto exato, com `git diff --stat` a prová-lo) | bandeira que ficou vermelha e o que se viu |
|---|---|
| **N-N** — `paintRowStars()` com `return` logo no topo | `rowStarsOk=false` com «21 fileiras, **0** com estrela»; `starTapOk=false` com `ponto: null` |
| **N-O** — `pressAction(b, …)` trocado por `b.onclick = …` (o toque escapa para a linha) | `starTapOk=false` com **`navegou: true`** — e arrastou `unstarOk`/`goneOk`, porque navegar mudou o *fixture* dos passos seguintes |
| **N-P** — `.currow.editing #favBtn { display: none }` removida | `editOk=false` com `fav: true` no estado de edição |
| **N-R** — a regra do `#goBtn` removida | `editOk=false` com `kids: … goBtn:39` e `h: 39` contra 35 |
| **N-S** — o `Enter` do campo desligado (`if (false) applyPathEdit()`) | `editOk=false` com o estado `{"shown": false, "inp": true}` depois do Enter — o editor ficou aberto e nada navegou |
| **N-T** — `paintPath()` retirada do `browse()` (a linha ficou parada no caminho do arranque) | `editOk=false`, e o impresso disse onde: o tooltip dizia `…/Kj/proj` enquanto o editor escreveu `…/Kj/proj/pin_to` (`e1.typed` vem de `currentDir`, o tooltip estava velho). Nota honesta: o termo `went === target` passou **por coincidência** naquele estado — o alvo escolhido era justamente a pasta-mãe, que é o valor velho. Foi por isso que o passo escolha agora um alvo e o imprima; a bandeira não deve nada a um número que se acertou por sorte |

Nada disto estava guardado antes: as quatro mutações teriam passado **verdes** no `side` e no
`favs` de ontem. `editOk` (24 bandeiras do `side`) e `rowStarsOk`/`starTapOk` (13 do `favs`)
são as donas novas.

### Duas coisas que é bom não voltar a descobrir

- **O protegido do ✕ mudou outra vez.** Ontem: a primeira fileira de pastas. Hoje: a **linha do
  diretório atual** (`#curRow`, que leva dois controlos — o botão do caminho e a estrela). As
  **fileiras de favoritas**, que vivem acima da legenda, podem ficar por baixo do círculo:
  limpá-las empurraria a legenda para baixo da borda e rebentaria as regras 1/2a, e aí o ✕ já
  ganha por ordem de empilhamento (`pressOk` toca-lhe de verdade). A fotografia
  `/tmp/webpi-ui-favs-drawer.png` mostra exatamente esse estado, e é o estado certo.
- **`#pathTxt` é a única leitura de «onde estamos».** `browse()` deixou de escrever em
  `pathInput.value`; os passos que as cenários usam navegam pela porta programática
  (`pathInput.value = …; goBtn.click()` — dispara num controlo escondido), por isso as
  bandeiras que liam `pathInput.value` para saber a pasta atual teriam medido um campo que
  ninguém escreveu. Mudaram para `pathTxt`. O `editOk` é o único passo do harness que abre o
  editor com um toque real; se esse porta for retirada, só ele dá vermelho.

**Custos re-medidos:** `side` 30→**33 s** (o passo do editor: abrir com um toque real, Esc,
Enter que navega, um toque fora, e um *shot* do estado aberto — e a mutação N-S mostrou que o
Enter precisava mesmo do passo),
`favs` 26→**28 s** (dois toques reais na estrela + o reler do ponto), `all` 298→**303→305 s**,
28/28 verde em três corridas. O `PAGE-ERR ReferenceError: streaming is not defined` que
aparece no `favs` é do *probe* de prontidão a avaliar `streaming` enquanto o `app.js` ainda
carrega depois de um `location.reload()` (existe no HEAD, e o cenário espera e continua).


---

## 2026-11-27 (meses depois do commit anterior, mesmo dia) · «o input não tapa totalmente o texto ao editar»

Olho no ecrã, não no harness: em edição viam-se **o rótulo e o campo lado a lado**
(`‹/home/zepedro…› [ ojectos/webpi ] [Ir]`), quando eu julgava que o rótulo tinha saído.

**A causa não é minha — e já estava escrita na app.** `setPathEdit()` faz `pathBtn.hidden = true`,
mas `.currow .curpath { display: block }` é regra **de autor**, e regras de autor ganham ao
`[hidden] { display: none }` da folha do navegador. O `hidden` ficou verdade para o leitor de
ecrã e mentira no ecrã. A app já sabia: `#lbDel[hidden] { display: none }` e
`#pushRow[hidden] { display: none }` existem por essa razão (o comentário do segundo diz
«.opt sets display:flex, which beats [hidden]»). Faltava o mesmo ao meu botão.

**O que também estava mal era a guarda.** O `editOk` de uma hora antes lia o *atributo*
(`shown: !pb.hidden`, `inpShown: !pathInput.hidden`) e estava **verde com o bug à vista**.
Passou a ler **caixa pintada** (`display` + largura do rect) e ganhou o par que o olho vê:

| estado | o que a bandeira exige | medido (gaveta de 390px) |
|---|---|---|
| repouso | rótulo pintado; campo e «Ir» não pintados | rótulo 265px · campo 0px · «Ir» 0px |
| edição | rótulo **0px e não pintado**; campo colado à borda esquerda; campo + «Ir» = linha − o gap de 6px | campo 257px, desde a borda 0 · «Ir» 43px · folga 7px |

**Mutação N-U** (retirar a regra nova): `editOk=false` com o simétrico do que o utilizador viu —
`label: 126px` pintado, campo espremido a 126px começando a **132px** da borda da linha,
`folga: 138px`. Reposta por texto exato; `git diff -- static/app.css` eram só +8 linhas.

**Custos:** `side` 33→**34 s**; `all` não re-medido para esse +1 s (a diff era uma regra de CSS
e os termos de um cenário; `side`+`favs` verdes em 56 s). Nota de método, outra vez: a queixa
veio do **olho do utilizador**, e o harness tinha acabado de dar verde naquilo — quando uma
bandeira lê um atributo em vez da caixa pintada, o verde não quer dizer «está no ecrã».


---

## 2026-11-29 · A coluna de prosa deixou de ser mais larga que a janela onde se le

Queixa do telefone, meses depois da sessão que pôs as tabelas a fazer *scroll*: «uma coluna
com prosa comprida fica difícil de ler». Tinha razão, e o *scroll* de 2026-11-26 não era a
resposta a esta queixa — resolvia o aperto, mas com `width: max-content` uma célula de prosa
passa a **uma linha**, e a coluna passa a ser mais larga que o ecrã: **ler a coluna era o
*scroll* horizontal**.

**A proposta foi do utilizador** («cada uma das colunas ter largura máxima igual à bolha de
chat sem *padding*?»). As medidas abaixo são de um *probe* temporário, quatro variantes na
mesma página, num `git archive HEAD` desmontado em `/tmp/webpi_probe` (a árvore de trabalho
não foi tocada durante a decisão; o *patch* ficou em `/tmp/prose_col_probe.patch`). Janela de
390px, bolha com *wrapper* de 313px.

| variante | colunas | tabela | sobra ao lado |
|---|---|---|---|
| A — HEAD (`max-content`) | 65 / **1140** / **711** | 1917×85 | **1604px** |
| B — `max-width: var(--cellmax)` no `th`/`td` | 65 / 313 / 313 | 692×198 | **379px** |
| C — o mesmo num `<div>` dentro da célula | 65 / **332** / **332** | 730×179 | 417px |
| F — `max-width: 100%` na célula | 65 / 877 / 806 | 1749×85 | 1436px — **não faz nada** |

**Estava errado no que disse ao utilizador antes de medir**: tinha afirmado que o
*auto table layout* ignora `max-width` numa célula e que era preciso um `<div>` dentro dela.
No Chromium **não** ignora: a variante B capa a coluna, e como a app inteira é
`box-sizing: border-box`, a capa fica na **border box** — a célula mede exatamente a janela
(313). O `<div>` (C) capa o *conteúdo* e deixa a célula em **332, 19px para além da janela**,
e ainda pedia uma passagem pelo DOM. Fica B. F foi a tentativa de CSS pura: um valor
percentual numa célula resolve contra a tabela, que é `max-content`, e não faz nada.

**O partir das palavras não vem da tabela, vem da bolha:** `.msg { … overflow-wrap: anywhere }`
(app.css, linha ~422) já estava lá, e foi ele que partiu o token de 75 caracteres
(`…apalav` / `raou…`) e a path (`ferram` / `entas` / `ar`). As duas saídas que testei:

| | o que faz | medido |
|---|---|---|
| isentar do limite uma célula **toda-**`code` | a coluna de `code` fica à largura natural, **uma linha**, nunca partida | coluna 735px, `nlRange` 1, tinta 1128 ≤ borda da vizinha 1138 — **0px de sobreposição** |
| manter a capa e calar o corte (`overflow-wrap: normal`) | a palavra não se parte, mas a **tinta sai da célula e pinta por cima da coluna seguinte** | `overPaint true`, **407px** de tinta sobre a vizinha — rejeitado |

**As duas decisões do utilizador, escritas tal e qual:** «o que não for code quebra e só
isentar se todo o conteúdo for code». Por isso a isenção **não pode ser um selector**: numa
célula de «texto `code`», o `<code>` é o único filho **elemento**, e `:only-child` isentaria
uma célula que é quase prosa. `markCodeCells()` decide no DOM (um nó de texto com palavras
desqualifica) e marca `.fullcode`.

**A anatomia passou a ser a dos blocos de código**: `.mdbox` (o anfitrião dos marcadores,
`position: relative`) → `.mdscroll` (o *scroller*) → `table`, com os dois `.tfade` irmãos. Tinha
de ser assim: o aviso é um *overlay irmão* e aqui o *scroller* é a caixa que corre, por isso não
pode ser também a caixa a que as bandas se pregam. O token é o **mesmo `1.2em`** do código de
propósito (`fadeRampX()` divide pela largura pintada da banda — mexer na rampa mexe nos dois,
como o rodapé do harness já avisava). Ao pé de cada `--fade` passou a existir `--fade0`, o seu
gémeo transparente: um gradiente que termine em `transparent` interpola pelo preto e lê-se
como uma tira mais escura. O *shot* confirma o corte dissolvido: `…wrapTables an|`, `…proprio|o`.

**O número do limite é a caixa pintada do próprio *scroller*** — escrito pelo `markMoreX` a
partir do `clientWidth` dele, que é o *read* que a banda já fazia (zero layout extra), e a porta
de re-medição já existia: o `ResizeObserver` sobre `#chat` com o `mdBoxW`, que é o que volta a
marcar as bandas quando a *sidebar* colapsa. Escrever no `wrapTables()` em vez disso leria
`clientWidth == 0` (a bolha ainda não está no documento) e caparia tudo a zero — o `var(--cellmax, none)`
é o *fail-open* que torna isso inofensivo, e o microtask é o mesmo do `wrapPres`.
Consequência medida: uma tabela que o *markdown* aninha debaixo de um item de lista tem janela
própria (**292**, não 313) e é capada por ela — um número por bolha erraria essa.

**Sonda: o `tables` ganhou uma quinta metade** (capOk · brkOk · codeOk · mixedOk · markOk ·
roomOk · banda · banda-estreita · sem-empilhar · o cap da aninhada). As bandeiras são pares:
`capOk` exige «cabe na janela **e** embrulhou (≥3 linhas)», `codeOk` exige «não é capa **e** é
uma linha **e** a tinta não toca na vizinha». Os `lines` contam **topos de linha únicos** dos
rects de um Range sobre o conteúdo da célula — contar alturas de célula media 4 linhas em todas
as células de uma linha em que só uma tinha prosa de 4 linhas, e contar *topos* punha uma path
de uma linha a dizer «2» porque o `<code>` tem padding e começa 2px mais alto (o centro é que
é o mesmo).

**As mutações, todas com bandeira nomeada:**

| mutação (a regra da app retirada/estragada) | vermelho |
|---|---|
| tirar `max-width: var(--cellmax, none)` | `cap false · parte-se false · mista não isenta false` — e o *print* mostrou a dor antiga: prosa **929px, 1 linha** |
| apagar a escrita do `--cellmax` no `markMoreX` | `aninhado+lote false` (cap 0px numa janela de 292) · `cap false` · `sem-empilhar false` |
| `markCodeCells` a marcar «tem um `code`» (o atalho que o CSS daria) | `marcas false` (3 em vez de 2) · `cap false` (prosa 464px) · `mista não isenta false` (`full=true`) |
| `closest('.prebox')` sem o `.mdbox` | `banda false` (as bandas nunca se acendem, `--fader` por escrever) · `sem-empilhar false` |

**O custo da passagem extra, medido em sessão real** (`tools/realhistory.mjs 8730`, 150
mensagens / 0,84MB): 153 bolhas pintadas, **2** tabelas com *scroller*, 0 aninhadas,
**0 exceções**. Não há número a esconder: a passagem é O(células) sem uma única leitura de
*layout*, e duas tabelas não são um problema; quem um dia meter 200 tabelas nuns redos
mede primeiro.

**Um passo que a primeira versão não tinha, e que a mutação obrigou a existir:** o cap é
escrito pela porta que volta a marcar as bandas quando a largura do `#chat` muda (o colapsar da
*sidebar* não é um *resize* da janela). Fui ver se o cap **acompanhava** essa porta: com a
página em 1200px, `cap 661px = scroller 661px`, a prosa outra vez em 2 linhas, o marcador aceso.
Sem o `.mdbox > .mdscroll` nessa porta, o *print* mostra o defeito que a regra teria: **cap
313px com o scroller em 661** — a coluna ficava 348px mais estreita do que a janela dela, e a
banda ficava com o `room` velho. bandeira: `cap na janela larga` (no *print* das bandeiras).

Detalhe do passo, que quase me enganou: media a linha errada porque `tr:nth-child(2)` no marked
é a **segunda linha do corpo** (o cabeçalho vai num `<thead>`), por isso estava a medir a célula
mista e a concluir «a prosa cabe numa linha a 661px». Conta por índice na lista das `<tr>`.

**Custos re-medidos:** `tables` 9→**10 s** (duas corridas, com o passo novo incluído),
`all` 305→**307 s**, 28/28 verde salvo um. O gesto das tabelas foi re-aferido na hora:
`tables+drawer` 21 s, o *scroller* continua a levar o dedo (617px de 762) e no fim dele o
*swipe* ganha.

**O vermelho que não é meu, dito em voz alta:** no `all`, o `nav` foi vermelho num termo
(`untouched`: `scrollTop 6144→6114` ao abrir a lista no telemóvel) e sozinha a mesma corrida foi
vermelho noutro (`hoverWashOk`, a amostra do canto lê **64** em vez de <18 — o cue a chegar ao
canto redondo do *popup*). Corri o `nav` **sozinho numa árvore limpa de `git archive HEAD~1`**
(nenhuma da minha diff nela): `hoverWashOk=false`, mesma amostra 64, `untouched` verde. É
pré-existente e do *popup*, não das tabelas; passei à frente, mas ficou na lista dos cenários
sensíveis ao *run* carregado no `AGENTS.md`, para a próxima diff não ser acusada disto.

## 2026-12-04 · Um bloco de código ganhou chip para copiar (o ⋯ copiava a mensagem inteira)

Pedido: «nos blocos `pre` podes criar um botão/ícone para copiar o conteúdo? Usa svg para o
ícone». Até agora a única porta era o ⋯ da bolha, que copia a **mensagem** — o bloco vinha lá
dentro, no meio da prosa. O chip copia **só o bloco**; o ⋯ fica como estava.

**Anatomia (o que não é intercambiável):** o botão é filho do **wrapper** `.prebox`, nunca do
`<pre>`. Um filho posicionado absolutamente dentro de um *scroller* **rola com ele**: ao fim de
um arrastão lateral o chip ficava no meio do bloco. É acrescentado **por último**, por cima da
banda direita, e a sua caixa é uma placa **sólida** da cor do bloco (`#0c0e12`): a banda ao lado
é um gradiente *sobre* texto, isto é uma placa *à frente* dele, e uma placa semi-transparente leria
como um caractere meias-apagado. Não custa layout nem linha: a geometria do bloco não foi tocada
(`tables` continua a medir 112px de caixa, 1746px de sobra, banda de 18px).

**O glifo é desenhado, não emoji, e obedece à regra de fase:** escala exactamente 1
(*viewBox* 20 == 20px CSS) e com `stroke-width` ímpar (1.5) todos os traços alinhados com os
eixos ficam a deslocamentos de **meia unidade da origem do viewBox** (rects em 7.5/2.5 e
3.5/6.5). A caixa de tinta dos dois rectângulos é centrada **por construção, não a olho**: tinta
em x 2.75…17.25 e y 1.75…18.25, centrada nos 10,10 — se descesse o rectângulo de trás 1.5px para
«centrar» os números, os traços passariam a coordenadas inteiras e a costura voltava. O ✓ é o
segundo svg do mesmo botão; o estado `data-state="done"` troca-os, e o ✓ é **um momento** (1,6s),
não um estado.

**Nome e idioma:** o chip não tem texto — o nome vive em `title` **e** `aria-label`, escrito por
`ariaLbl(b, 'copy_block')`, por isso `relabelChat()` redesenhe-o numa troca de idioma como
qualquer outra legenda do chat. Chaves novas: `copy_block` / `copied_block` (maiúsculas: é
*cromo desenhado como controlo*).

**O toque é `pressAction`, não `onclick`:** no telemóvel o *click* de compatibilidade chega depois
e confirmaria a cópia uma segunda vez. O *halo* invisível (`::before`, `inset: -9px`) faz o alvo
ter 44px sem a **caixa** comer uma linha de código.

### Medições (todas no cenário, nenhuma em comentário do CSS)

`tables` ganhou um passo com fixture própria, *tap* real por CDP no centro do chip e a porta
única da app para a área de transferência (`copyText`) interceptada:

| o que se afirma | lido |
|---|---|
| um chip por wrapper, e **nenhum dentro do `<pre>`** | `boxes 1`, `inPre false` |
| o glifo a escala 1 | `viewBox 20 == svg.width 20 == css 20px` |
| o canto dentro da caixa do wrapper | `26×26px`, topo `+5px`, `insideRight/insideTop` |
| o ponto acerta mesmo no chip | `elementFromPoint → .copycode` |
| o texto copiado **é** o do bloco (sem o `\n` do fim) | 27 caracteres, `same true` |
| uma só cópia por toque, e o ✓ volta | `taps 1`, `done → copy` aos 1.7s |
| o nome é re-rotulado | `copy_block → copied_block`, `aria` de volta no fim |

**A mutação que prova que a guarda morde:** apagar a linha `w.appendChild(copyChip(p))` →
`chipOk=false` e o cenário diz `PROBLEM … bloco de codigo true` (isto é: o vermelho nomeia o
chip, não outra metade). Corrida verde outra vez com a reposição, e `tables+drawer+sel` verde em
32s — o chip não rouba o dedo ao arrastão lateral do bloco nem ao dois-toques que selecciona
uma linha.

**Custos re-medidos:** `tables` 10→**13 s** (duas corridas, uma antes do passo e outra depois),
`all` 307→**309 s**, 28/28 verde — desta vez também o `nav`, que no 2026-11-29 tinha lido
vermelho em `hoverWashOk`.

**A landmine que voltei a apanhar, um ano depois de estar escrita:** para desfazer a mutação usei
`git checkout -- static/app.js`, que comeu **também** a funcionalidade da vez (ainda não
estava em *commit*). Salvou-a um `cp` para `/tmp` tirado antes da mutação. A regra do
`AGENTS.md` está certa e está mais afiada do que estava: *ou se faz commit do que se vai
mutilar, ou se repõe a mutilação por texto exacto* — `git checkout` não é uma das duas.

## 2026-12-12 — as números da sidebar (`#stats`) passam a seguir cada mensagem, não só o fim do turno

O utilizador pediu: o % de contexto «só é actualizada no final da tua resposta». Era exacto —
`fetchStats()` (`get_session_stats`) só corria dentro de `refreshState()`, e essa só é chamada
no arranque, no `agent_settled` (o turno inteiro), no retry offline e na troca de modelo.
Agora `onMessageEnd` também pergunta, para mensagens `assistant`/`toolResult`: o usage é um
facto **por mensagem** (o pi persiste a entrada logo a seguir a emitir `message_end`, antes de
qualquer comando seguinte poder ser respondido), por isso o % pode mover-se no fim de cada
bolha. Como vários `message_end` fecham depressa e as respostas podem cruzar-se no caminho de
volta, `fetchStats` leva um número de sequência (`statsSeq`) e descarta a resposta mais velha
que a última pergunta feita. Sem strings novas; verificação: tier `core`.

## 2026-12-12 — reabrir a pagina a ler: o resync ja nao lanca o leitor ao fundo se nada e novo

O utilizador: «por vezes tenho que fechar a página a ler a resposta. Quando reabro ele vai ver
se há alguma coisa nova, não há nada, mas faz na mesma scroll para baixo de tudo.» O caminho
era real: reabrir (visibility/pageshow, ou o tick dos 8 s) → a ligação está stale →
`superviseSSE` → hello → `fullResync` → `sessionReady` → apaga o chat, redesenha e acaba em
`forceScroll()` sem condição nenhuma — o lugar do leitor morria sempre, mesmo sem nada novo.

A correcção reaproveita a ancora do `bulkSet` (a primeira bolha cuja base ainda está na
janela), mas por INDICE entre `.msg`: o `chat.innerHTML = ''` destrói a referência. E um
fingerprint da lista (`LAST_MSG_KEY` = sessao | contagem | ultimo ts:papel — o historial e
append-only, por isso lista maior ou ultimo diferente É conteudo novo). O redesenho continua
a acontecer sempre (e reconcilia o vivo como sempre); só o AMARRE (onde a pagina aterra) muda: leitor solto +
nada novo → a bolha ancora volta ao lugar dela; preso ao fundo ou conteudo novo → `forceScroll`
como antes. `syncOpenBubbles` corre depois e só reposiciona com `stickBottom`, que aqui fica
false — a banda que abre é a do lugar devolvido, não a do fundo.

**A sonda throwaway que prova as duas direccões** (cenario `scrollkeep`, 9 s, adicionado e
revertido — não fica no harness): 30 pares de mensagens, leitor a 600 px do topo,
`fullResync` com a MESMA historia → `stick=false`, mesma ancora, `dOff=0`, `gap=12083`;
com +1 par → `gap=0`, `stick=true`, +2 bolhas. **A mutação que prova que morde:**
`nothingNew = false` → o resync vazio lanca o leitor (`stick:true`, `top:12683`, `gap:0`) e
a sonda diz PROBLEM com os numeros; reposto por `git checkout -- static/app.js` (commit feito
antes), `git diff` limpo, sonda verde outra vez.

**Verificação de regressão:** tier `core` 14/14 verde (93 s). `sel+pin+sep+bulk`: o
`linha=false` do `sel` (dois toques numa caixa) e PRE-EXISTENTE — reproduce-se num
`git archive HEAD` limpo (sem este diff) e o `sel` verde sozinho; a porta que este diff
toca de facto no `sel` (`portas`, o `fullResync`) verde nas duas corridas. Familia conhecida
de flake ligada ao predecessor (AGENTS).

**Duas notas que ficaram para a historia:** (1) a bolha viva do fixture de arranque do
harness (`resposta 0 …`, uitest.mjs linha 221) sobrevive ao `fullResync` por desenho e e
reanexada no fim de cada redesenho — por isso a contagem de `.msg` da sonda e sempre +1;
nao afecta a ancora (indice e deslocamento medidos so nas bolhas da janela). (2) LIMITACAO
conhecida: se o sistema operativo MATAR a renderizador, reabrir e um carregamento novo —
nao ha lugar em memoria para devolver e a pagina cai no fundo como sempre. Esta regra cobre
o caso em que a pagina vive (bfcache/visibility), que e o «fechar a pagina» do telefone
enquanto a app continua na memoria.

## 2026-12-13 — serviço systemd de utilizador: `pi_bin` com nome nu vira «no such file or directory: pi»

Relato de campo: o utilizador instalou o webpi como serviço `systemctl --user` e passou a ver
«no such file or directory: pi» na UI, mesmo «com o serviço desligado» e no arranque manual
`./webpi.sh start`. Três factos verificados:

1. **O serviço nunca tinha parado.** `systemctl --user is-active` = active e a porta 8730
   pertencia ao python3 do serviço; o arranque manual das 15:25:29 morreu com
   `OSError: [Errno 98] Address already in use` (fim do `webpi.log`) — o browser continuava
   a falar com a instância do serviço o tempo todo. Serviço e `webpi.sh start` partilham a
   porta 8730: ou um ou o outro (`systemctl --user disable --now webpi` para o manual).
2. **A causa do erro:** o `config.json` trazia `"pi_bin": "pi"` (nome nu) e o `load_config`
   resolve-o com `shutil.which()` **no PATH do processo que arranca**. Um unit de utilizador
   systemd recebe um PATH mínimo, sem `~/.pi/agent/bin`: o journal mostra
   `webpi listening … (pi: pi)` (o `which` caiu no nome nu) e cada `POST /api/launch`
   (todos os `400` do journal) fez `Popen(["pi", …])` → `FileNotFoundError`.
3. **A correcção:** caminho absoluto no `config.json`
   (`/home/zepedro/.pi/agent/bin/pi`) — serve o manual e o serviço, porque `shutil.which`
   sobre um caminho absoluto devolve-o tal como está — e `systemctl --user restart webpi`.
   O journal passou a dizer `webpi listening … (pi: /home/zepedro/.pi/agent/bin/pi)` e uma
   reprodução do `Popen` do bridge (stdin fechado, `wait`) sai com código 0.

Regra que fica: sob systemd, um executável com nome nu no config depende do PATH do unit —
caminho absoluto no `config.json`, ou `Environment=PATH=…` no unit. O exemplo
`webpi.service.example` ganhou a nota correspondente.

## 2026-12-31 — `pre`: highlight.js com a paleta do VS Code Dark+

Pedido do utilizador: o bloco ````diff` deve continuar a mostrar diff e os restantes blocos de
código deviam ter cores, idealmente como no Visual Studio Code Dark. A lib permitida foi
obtida do npm como `@highlightjs/cdn-assets` **11.13.0**; o ficheiro vendorizado é o
`highlight.min.js` oficial, copiado byte a byte (`sha256` `06304a5d…92aba`, tarball
`sha512` registado em `tools/vendor.json`). Não há CDN nem uma dependência de build.

`renderMd()` chama `highlightBlocks()` depois de `DOMPurify.sanitize()` e antes de
`wrapTables()`/`wrapPres()`. Só fences com uma linguagem conhecida são passadas ao
`highlightElement()`; blocos sem rótulo ficam texto simples. A deteção automática across
as 36 grammars da build common seria repetida em cada delta de streaming e poderia pintar
diagramas como outra linguagem. O highlighter escapa o `textContent` antes de escrever os
seus spans; o teste com HTML-looking source confirma que não cria elementos.

A paleta VS Code Dark+/Monaco dark vive em `app.css`, não no CSS genérico do highlight.js:
o tema da biblioteca também mudaria padding, fundo e scroll, enquanto a geometria atual do
`.prebox`, as bandas e o chip de cópia são da aplicação. Diff usa verde para additions,
vermelho para deletions, azul para os headers e roxo para o meta. O botão de cópia continua
a ler `pre.textContent`, pelo que os spans não mudam o payload.

`static/sw.js` passou a `webpi-shell-v6` e inclui a nova lib em `ASSETS`; `index.html` e o
probe `net` foram atualizados em conjunto. O `pageReady` do harness passou a tratar o
intervalo de reload antes da execução do `app.js` como `loading`, em vez de transformar um
`ReferenceError` transitório de `streaming` num PAGE-ERR.

Verificação re-executável:

- `python3 tools/vendorcheck.py`: 4 ficheiros, 0 problemas; `node tools/check_i18n.mjs`: OK.
- `node tools/uitest.mjs --scenario tables`: **14 s**, OK — JS e diff com as cores medidas,
  texto preservado, HTML escapado, fallback em texto simples, scroll/nested e cópia intactos.
- `node tools/uitest.mjs --scenario net`: **25 s**, OK — cache v6 com 7 ficheiros da shell + 2 ícones.
- Mutação: remover temporariamente `highlightBlocks(el);` fez `syntaxOk=false` e o cenário
  `PROBLEM`; a linha foi reposta por texto exato e o teste verde foi repetido.
- `node tools/uitest.mjs --scenario all`: **310 s**, **28/28 OK**, sem `PROBLEM` nem
  `PAGE-ERR` na corrida final.

Custos re-medidos: `tables` 13→**14 s** (o novo probe e o seu wait), `all` 309→**310 s**;
o resumo e o rodapé do harness foram atualizados.

## 2026-12-31 — fundo das linhas de diff, como no Edit

O utilizador pediu um fundo nas linhas de addition/deletion de um fence `diff`, como no
diff do Edit (imagem de referência). Os spans do highlight.js são inline por omissão, logo
o background inicial cobria apenas os glyphs. A solução fica em `app.css`: o `code` do diff
é `inline-block` com `width:max-content` e `min-width:100%`; cada addition/deletion é
`inline-block` com `width:100%`. Assim todas as linhas partilham a largura da linha mais
longa do diff, e o fundo continua a cobrir a janela depois de um scroll lateral. As cores
são as mesmas do Edit: addition `#12301f`, deletion `#391b1b`.

O probe `tables` agora inclui uma addition longa e uma deletion curta. Medido a 390 px:
`clientWidth=311`, `scrollWidth=1306`; ambas as faixas ficaram com 1284 px, cobrindo o
conteúdo visível no início (`left=36`, `right=325`) e no fim (`scrollLeft=995`). O texto e
a cópia permaneciam intactos, e o scroll lateral foi exercitado. `tables+drawer`: **25 s, OK**.
A mutação de remover apenas os dois backgrounds fez `syntaxOk=false`; foram repostos por
texto exato e `tables+drawer` repetido verde.

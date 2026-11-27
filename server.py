#!/usr/bin/env python3
"""
webpi — HTTP server + bridge between the browser and `pi --mode rpc`.

The front-end (static/index.html) talks to this server via:
  - REST (commands: launch a session, browse directories, send prompts, ...)
  - SSE  (/api/events), relaying every JSONL line pi writes to stdout
    (command responses + agent events).

The bridge keeps ONE active `pi --mode rpc` process at a time; changing
directory or opening another session restarts that process.
"""

import base64
import collections
import json
import mimetypes
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"


def load_config():
    """config.json is optional: without it the defaults are used (127.0.0.1:8730).
    Copy config.example.json to config.json to customize."""
    f = BASE_DIR / "config.json"
    if f.is_file():
        with open(f, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
    else:
        cfg = {}
    cfg.setdefault("host", "127.0.0.1")
    cfg.setdefault("port", 8730)
    cfg["sessions_dir"] = os.path.expanduser(cfg.get("sessions_dir", "~/.pi/agent/sessions"))
    cfg["pi_bin"] = shutil.which(cfg.get("pi_bin", "pi")) or cfg.get("pi_bin", "pi")
    # push is OFF by default and stays that way: it is the only outbound network
    # request in the whole app, so it is an explicit opt-in, per installation.
    push = cfg.get("push") or {}
    push.setdefault("enabled", False)
    push.setdefault("vapid_key", "~/.config/webpi/vapid.pem")
    push.setdefault("subject", "mailto:webpi@localhost")
    push.setdefault("ttl", 300)          # seconds the push service keeps it
    push["vapid_key"] = os.path.expanduser(push["vapid_key"])
    cfg["push"] = push
    return cfg


CONFIG = load_config()


# webpi.sh starts us with stdout redirected into webpi.log, so the log is not a
# TTY and CPython block-buffers it in 8 KiB chunks: every line below would land
# minutes late, or never — which is exactly why the flaky link was impossible to
# diagnose. Line buffering turns the log into a timeline instead of a burst.
try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except AttributeError:
    pass  # <3.7: nothing to do; the log stays late but nothing breaks


def log(msg):
    """One timestamped line. The link's life is what is worth measuring here: when
    it opened, what it had missed, how long it lived and why it died."""
    print(f"[{time.strftime('%H:%M:%S')}] {msg}")


# ══════════ Favourites: the folders the reader starred (server-side) ══════════
# Stored on the server because it was asked for the same user across devices
# (2026-11-27): the phone and the laptop both talk to THIS process, so one list is
# the same list everywhere, where a localStorage list would be one per browser.
# INSIDE config.json, in the open, next to the other keys, and deliberately not
# obfuscated: the trust boundary of this app IS the loopback bind, and any page
# that could read a browser store could also call /api/browse and enumerate the
# disk (that route is deliberately unconstrained). A hand-editable file is the
# point: a list a human can open and fix.
# The write is read-modify-write from the FILE, never from the in-memory CONFIG:
# CONFIG is *normalized* (paths expanded, defaults filled), so writing it back
# would rewrite the user's file in our shape and could eat an edit made while the
# server ran. Only the "favs" key is replaced. The new file is written next to it
# and os.replace()d, so a crash mid-write leaves a config, never half of one, and
# the original mode is preserved (a brand new one is 0600).
# A hand edit lands on the next status poll: the cache below is keyed on the file's
# mtime, which makes the reader's own text editor a first-class writer.
CONFIG_PATH = BASE_DIR / "config.json"
FAVS_MAX = 64            # a list this long is a mistake, not a preference
FAVS_LOCK = threading.Lock()
_favs_cache, _favs_mtime = None, None


def norm_favs(paths):
    """The one door that shapes the list: strings only, deduped by realpath, sorted
    case-insensitively (the folder list's own comparator), capped at FAVS_MAX."""
    seen, out = {}, []
    for p in paths if isinstance(paths, list) else []:
        if not isinstance(p, str) or not p.strip():
            continue
        full = os.path.realpath(p)
        if full in seen:
            continue
        seen[full] = True
        out.append(full)
    out.sort(key=lambda p: p.lower())
    return out[:FAVS_MAX]


def favs_from_disk():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError):
        return []        # no config yet, or a hand edit that broke it: an empty
    return norm_favs(cfg.get("favs") if isinstance(cfg, dict) else None)
                         # list, never a page that answers nothing


def current_favs():
    """What /api/status answers: cached, keyed on the file's mtime — because the
    reader editing config.json by hand IS a supported way to change this list."""
    global _favs_cache, _favs_mtime
    try:
        m = os.stat(CONFIG_PATH).st_mtime_ns
    except OSError:
        m = None
    if _favs_cache is None or m != _favs_mtime:
        _favs_cache, _favs_mtime = favs_from_disk(), m
    return _favs_cache


def write_favs(paths):
    """Read-modify-write (see the block above). Raises on a config file we cannot
    parse: rebuilding it from memory would lose everything in it, so the human
    fixes the file and we say so in the log and in the answer."""
    global _favs_cache, _favs_mtime
    cfg, mode = {}, 0o600
    try:
        mode = os.stat(CONFIG_PATH).st_mode & 0o777
    except FileNotFoundError:
        pass
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            cfg = loaded
        else:
            raise ValueError("config.json is not an object")
    except FileNotFoundError:
        pass                      # the first favourite creates the file
    cfg["favs"] = paths
    tmp = CONFIG_PATH.with_name(CONFIG_PATH.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, CONFIG_PATH)
    _favs_cache, _favs_mtime = paths, os.stat(CONFIG_PATH).st_mtime_ns
    return paths


# The client beats every 5s: a frozen page stops beating, a killed renderer never
# beats again — and the gap is visible *here*, where our own timers are not.
# one entry per window, keyed by the page's own CLIENT_ID (the same id the
# multi-window prompt echo uses): over the SSH tunnel every window is 127.0.0.1,
# so a single global number cannot tell a frozen phone from a live laptop — and a
# push decision must never be silenced by a window that is not the one sleeping
LAST_BEATS = {}
# the UI language of the LAST window that beat — a fallback only, never the
# answer for a push. A service worker has NO localStorage (measured:
# `typeof localStorage === 'undefined'` in the worker), so a worker cannot read
# the user's choice by itself and the language comes back in the push_ack reply,
# which costs no extra round trip. But the beat is per WINDOW and the banner is
# per DEVICE: the window that pushed is exactly the one that is frozen (hence
# not beating), so this global is normally another window's language — which is
# why the push banner answered in English on a Portuguese phone. The authority
# for a push is the per-endpoint language in PushHub (`lang_of`).
LAST_LANG = [None]


# ----------------------------------------------------------------------------
# Push notifications (optional, opt-in, payload-less)
# ----------------------------------------------------------------------------
# Why this exists: Android freezes the renderer of a backgrounded PWA ~50s after
# you leave it (measured: the socket stays open and the server's pings keep being
# drained, but no page JS runs), so nothing inside the page can ever alert you. A
# push is delivered to the service worker by the browser's own push service, and
# that DOES wake it: measured end to end, sent 20:48:11 with the screen off and
# the page frozen for ~130s, worker awake and answering at 20:48:12.
#
# Two rules that the measurements taught us and that must not be "simplified":
#   * Urgency: high  — with "normal" the push service defers the message into the
#     Doze maintenance window, TTL expires, and the alert silently never arrives
#     (one test round showed a banner, the next showed nothing, same code).
#   * TTL generous   — a device out of network must still get it later.
#
# Payload-LESS is a decision, not a shortcut: RFC 8291 (ECDH P-256 + HKDF +
# AES-128-GCM) would drag in a crypto package, and for the one thing we announce
# ("the answer is in") the banner text is identical either way. If a body is ever
# wanted, the import must be probed (try/except ImportError, one flag, a startup
# log line, a /api/status field), never assumed.
#
# VAPID is an ES256 JWT whose aud is the endpoint's origin. openssl signs DER;
# JOSE wants raw r||s, which is a few lines of ASN.1 parsing — cheaper overall
# than a dependency, and it keeps the bridge stdlib-only.

PUSH_STORE_LOCK = threading.Lock()
IP_RE = re.compile(r"^(\d{1,3}\.){3}\d{1,3}$")   # IPv4 literal (IPv6 has no ":" by here)


def ep_host(url):
    """The host of an endpoint, defensively: this is called from the sender's
    error path, where a malformed URL must not raise on top of the real error."""
    try:
        return urlparse(url).netloc or "?"
    except ValueError:
        return "?"


def der_to_jose(sig):
    """ECDSA DER (SEQUENCE{INTEGER r, INTEGER s}) -> JOSE r||s, 32 bytes each."""
    if not sig or sig[0] != 0x30:
        raise ValueError("not a DER SEQUENCE")
    i = 2 if sig[1] < 0x80 else 2 + (sig[1] - 0x80)   # skip the sequence header
    out = b""
    for _ in range(2):
        if sig[i] != 0x02:
            raise ValueError("not an INTEGER")
        n = sig[i + 1]
        v = sig[i + 2:i + 2 + n]
        if v[:1] == b"\x00":
            v = v[1:]                                  # DER's leading sign byte
        out += v.rjust(32, b"\x00")[-32:]
        i += 2 + n
    if len(out) != 64:
        raise ValueError(f"signature is {len(out)} bytes, expected 64")
    return out


class PushHub:
    def __init__(self, cfg):
        self.cfg = cfg
        self.key = Path(cfg["vapid_key"])
        self.store = self.key.parent / "push.json"
        self._pub = None
        self._openssl = shutil.which("openssl")
        self.last = None          # (time, string) of the last attempt, for status
        if cfg["enabled"]:
            if not self._openssl:
                log("push: ENABLED in config but no openssl on PATH -> disabled")
            elif not self.key.is_file():
                log(f"push: ENABLED but the VAPID key is missing ({self.key}) -> disabled. "
                    "openssl ecparam -name prime256v1 -genkey -noout -out that-file")
            else:
                log(f"push: enabled (endpoints file: {self.store})")

    @property
    def usable(self):
        return bool(self.cfg["enabled"] and self._openssl and self.key.is_file())

    def public_key(self):
        if self._pub is None:
            der = subprocess.run([self._openssl, "ec", "-in", str(self.key),
                                  "-pubout", "-outform", "DER"],
                                 capture_output=True, check=True).stdout[-65:]
            self._pub = base64.urlsafe_b64encode(der).decode().rstrip("=")
        return self._pub

    def _jwt(self, aud):
        now = int(time.time())
        b64 = lambda raw: base64.urlsafe_b64encode(raw).decode().rstrip("=")
        head = b64(json.dumps({"alg": "ES256", "typ": "JWT", "kid": self.public_key()},
                              separators=(",", ":")).encode())
        claims = b64(json.dumps({"aud": aud, "exp": now + 12 * 3600,
                                 "sub": self.cfg["subject"]},
                                separators=(",", ":")).encode())
        signing = f"{head}.{claims}".encode()
        der = subprocess.run([self._openssl, "dgst", "-sha256", "-sign", str(self.key)],
                             input=signing, capture_output=True, check=True).stdout
        return signing + b"." + b64(der_to_jose(der)).encode()

    # -- endpoints we know about -----------------------------------------
    def _raw(self):
        try:
            with open(self.store, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _load(self):
        eps = self._raw().get("endpoints", [])
        return [e for e in eps if isinstance(e, str)]

    # endpoint -> UI language, in the same file as the endpoints: the banner the
    # worker draws belongs to the device that subscribed, and the worker cannot
    # ask its own page (frozen, and workers have no localStorage anyway).
    def _langs(self):
        lg = self._raw().get("lang")
        if not isinstance(lg, dict):
            return {}
        return {k: v for k, v in lg.items()
                if isinstance(k, str) and isinstance(v, str)
                and re.fullmatch(r"[a-z]{2}", v)}

    def _save(self, eps, langs=None):
        if langs is None:                        # pruning an endpoint prunes its language
            langs = {e: l for e, l in self._langs().items() if e in eps}
        try:
            self.store.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.store.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"endpoints": eps, "lang": langs, "updated": time.time()},
                          fh, indent=1)
            os.replace(tmp, self.store)          # never leave a half-written store
        except OSError as exc:
            log(f"push: cannot write {self.store}: {exc}")

    def add(self, endpoint, lang=None):
        # Two facts about this URL: it is a delivery secret, and it names a host
        # OUR server will later POST to. Hence https-only and no local hosts: the
        # page handing it over comes from a server bound to 127.0.0.1, so the
        # caller is already a user of this app — the guard is against a mistake (or
        # a rogue extension) pointing the sender at the private network.
        # The host charset already rejects address literals (`:` and digits-with-
        # dots are the only ways to spell them); IP_RE catches the IPv4 case.
        u = urlparse(endpoint)
        if u.scheme != "https" or not u.netloc:
            raise ValueError("endpoint must be https")
        host = (u.hostname or "").lower()
        if not re.fullmatch(r"[a-z0-9.-]+", host):
            raise ValueError("endpoint host must be a name, not an address")
        if IP_RE.match(host) or host == "localhost" or host.endswith(
                (".local", ".internal", ".lan", ".localhost")):
            raise ValueError("endpoint host must not be a local address")
        with PUSH_STORE_LOCK:
            eps = self._load()
            langs = self._langs()
            known = endpoint in eps
            good = isinstance(lang, str) and re.fullmatch(r"[a-z]{2}", lang)
            # the page re-posts its subscription on EVERY load, so the common case
            # is "already exactly as asked": do not touch the disk for it
            if known and (not good or langs.get(endpoint) == lang):
                return len(eps)
            if not known:
                eps.append(endpoint)
            if good:
                langs[endpoint] = lang
            self._save(eps, langs)
        return len(eps)

    def lang_of(self, endpoint):
        """the language the browser that owns this endpoint last subscribed with."""
        if not isinstance(endpoint, str):
            return None
        with PUSH_STORE_LOCK:
            return self._langs().get(endpoint)

    def remove(self, endpoint):
        with PUSH_STORE_LOCK:
            eps = [e for e in self._load() if e != endpoint]
            self._save(eps)
        return len(eps)

    def count(self):
        with PUSH_STORE_LOCK:
            return len(self._load())

    # -- the send ---------------------------------------------------------
    def send_async(self, why):
        """Never block or break the relay: the push is a courtesy, pi's stdout is
        the product. A failure is logged, never raised to the bridge."""
        if not self.usable:
            return
        threading.Thread(target=self._send_all, args=(why,), daemon=True).start()

    def _send_all(self, why):
        eps = self._load()
        if not eps:
            self.last = (time.time(), f"{why}: no endpoints")
            return
        ttl = str(int(self.cfg["ttl"]))
        for ep in eps:
            try:
                u = urlparse(ep)
                req = Request(ep, data=b"", method="POST", headers={
                    "Authorization": "vapid t=" + self._jwt(f"{u.scheme}://{u.netloc}").decode()
                                     + ",k=" + self.public_key(),
                    "TTL": ttl, "Urgency": "high",
                    "Content-Length": "0", "Content-Type": "text/plain"})
                with urlopen(req, timeout=15) as r:
                    self.last = (time.time(), f"{why} → {u.netloc}: sent ({r.status})")
                    log(f"push sent to {u.netloc} ({r.status}) for {why}")
            except HTTPError as exc:
                if exc.code in (404, 410):
                    # gone for good: the browser is long gone, prune it or every
                    # turn would keep poking a dead address forever
                    self.remove(ep)
                    log(f"push: {exc.code} from {u.netloc} -> endpoint removed")
                self.last = (time.time(), f"{why} → {u.netloc}: HTTP {exc.code}")
                log(f"push failed: HTTP {exc.code} ({u.netloc})")
            except (URLError, OSError, subprocess.SubprocessError, ValueError) as exc:
                self.last = (time.time(), f"{why} → {ep_host(ep)}: {exc}")
                log(f"push failed: {exc}")

    def status(self):
        # /api/status is polled every few seconds: nothing in here may raise, or a
        # corrupt key (openssl exits non-zero) would take the whole route down
        if not self.cfg["enabled"]:
            state, pub = "off", None
        elif not self.usable:
            state, pub = "missing-openssl-or-key", None
        else:
            try:
                pub = self.public_key()
                state = "on"
            except (subprocess.SubprocessError, OSError, ValueError):
                pub, state = None, "bad-vapid-key"
        with PUSH_STORE_LOCK:
            n = len(self._load())
        return {"state": state, "endpoints": n, "publicKey": pub,
                "last": (self.last[1] if self.last else None),
                "lastAt": (round(self.last[0], 1) if self.last else None)}


PUSH = PushHub(CONFIG["push"])


# ----------------------------------------------------------------------------
# Bridge with the `pi --mode rpc` process
# ----------------------------------------------------------------------------
class EventHub:
    """Relays JSON objects to per-SSE-client queues.

    Keeps a ring of recent events: a reconnecting client (phone Wi-Fi
    dropping, tab in the background) receives a replay of what it missed —
    otherwise it would lose the start of tool calls forever.
    """

    HISTORY = 400
    # a single payload bigger than this never enters the ring: a
    # get_messages/get_entries answer is megabytes, and replaying it to a
    # reconnecting client would only re-send megabytes the client throws away
    # (its pending id already timed out and was honestly retried). Small ones
    # (prompt/steer acks, state) stay replayable, which is what keeps the
    # retry in postCommand from having to re-send a prompt pi already got.
    RING_MAX = 200_000

    def __init__(self):
        self._subscribers = set()          # set of queue.Queue
        self._sub_lock = threading.Lock()
        self._history = collections.deque(maxlen=self.HISTORY)
        self._seq = 0

    def subscribe(self, last_id=0):
        """Returns (queue, gap). When the client sends Last-Event-ID the
        replay only carries newer events; gap=True if the hole exceeds the ring."""
        q = queue.Queue(maxsize=2000)
        gap = False
        with self._sub_lock:
            if last_id and self._history and last_id < self._history[0][0] - 1:
                gap = True
            elif last_id:
                # real EventSource reconnect: surgical replay of what is missing
                for item in self._history:
                    if item[0] > last_id:
                        q.put_nowait(item)
            # brand-new connection (last_id == 0): NO replay — the client refetches
            # history and state; replaying old events would only pollute it
            self._subscribers.add(q)
        return q, gap

    def unsubscribe(self, q):
        with self._sub_lock:
            self._subscribers.discard(q)

    def _broadcast(self, obj, ring=True):
        line = json.dumps(obj, ensure_ascii=False)
        if ring and len(line) > self.RING_MAX:
            ring = False
        with self._sub_lock:
            self._seq += 1
            if ring:
                self._history.append((self._seq, line))
            for q in list(self._subscribers):
                try:
                    q.put_nowait((self._seq, line))
                except Exception:
                    pass  # queue full: slow client, drop it


class LiveFold:
    """The assistant message pi is STILL writing, folded from the delta wire.

    Why this exists: `get_messages` does not contain the message a turn is still
    writing — measured against a real pi, every answer during a turn ends with that
    turn's USER message and the assistant one appears only at its `message_end` — and
    a NEW SSE connection is deliberately not replayed the ring. So a page opened in
    the middle of a long answer knew nothing about the part the reader had already
    been watching: the answer looked like it restarted where the reload landed. The
    bridge is the only thing that has been watching the whole time, so it folds the
    deltas itself and the page asks for the fold (GET /api/live_turn).

    Keyed by `contentIndex`, exactly as pi's protocol says: the `*_end` events carry
    authoritative content and REPLACE the buffer. Cleared at `message_end` (the file
    has the message now, so `get_messages` will too) and at `launch`/settle.

    Not folded, on purpose: tool-call blocks. Rebuilding a running *card* is the id
    machinery's job (renderMessage / syncLiveTail / orphanOut) and it does that job
    from the file plus `tool_execution_*`; a mid-turn reload therefore does not bring
    back a command that was still being typed. `hasTools` says so, and `truncated`
    says when the cap was hit. Thread-safety: the update runs on the stdout thread,
    the snapshot on an HTTP one.
    """

    LIVE_MAX = 300_000          # chars of folded text; a longer answer is not a live view

    def __init__(self):
        self._lk = threading.Lock()
        self.reset()

    def reset(self):
        self.started_at = 0
        self.parts = {}
        self.truncated = False
        self.has_tools = False

    def start(self, msg):
        with self._lk:
            self.reset()
            ts = msg.get("timestamp")
            self.started_at = int(ts) if isinstance(ts, (int, float)) else int(time.time() * 1000)

    def update(self, am):
        t = am.get("type")
        idx = am.get("contentIndex")
        if not isinstance(idx, int):
            idx = 0                     # pi always sends one; a hand-made event need not
        kind = {"text_start": "text", "text_delta": "text", "text_end": "text",
                "thinking_start": "thinking", "thinking_delta": "thinking",
                "thinking_end": "thinking"}.get(t)
        if kind is None:
            if t and t.startswith("toolcall"):
                self.has_tools = True   # recorded, never replayed (see the docstring)
            return
        with self._lk:
            p = self.parts.get(idx)
            if p is None:
                p = self.parts[idx] = {"idx": idx, "kind": kind, "text": "", "ended": False}
            elif p["kind"] != kind:      # the index was reused by another block kind
                p["kind"] = kind
            if t.endswith("_delta"):
                d = am.get("delta") or ""
                room = self.LIVE_MAX - sum(len(q["text"]) for q in self.parts.values())
                if len(d) > max(0, room):
                    p["text"] += d[:max(0, room)]
                    self.truncated = True
                else:
                    p["text"] += d
            elif t.endswith("_end"):
                c = am.get("content")
                if isinstance(c, str):   # authoritative: it replaces what we buffered
                    p["text"] = c[:self.LIVE_MAX]
                    p["ended"] = True

    def snapshot(self):
        with self._lk:
            parts = [dict(p) for p in self.parts.values() if p["text"]]
        parts.sort(key=lambda p: p["idx"])
        return {"startedAt": self.started_at or None, "parts": parts,
                "truncated": self.truncated, "hasTools": self.has_tools}


class PiBridge(EventHub):
    """ONE local pi RPC process at a time; stdout → subscribers."""

    def __init__(self):
        super().__init__()
        self._proc = None
        self._lock = threading.Lock()
        self.cwd = None
        self.session_path = None
        self.started_at = None
        self.turn_open = False
        # the message pi is still writing, folded for a page that was not there for it
        self.live = LiveFold()
        # the user pressed "Stop pi" on purpose: they are right here, and a
        # push announcing the end of their own stop would be a lie and noise
        self.user_stop = False
        # the current turn was aborted by a human on SOME window: its settle is
        # not an answer that anyone is waiting for, so no bell anywhere (the
        # push is per endpoint, not per window — abort on one device silences
        # the bell on all of them, deliberately)

    def live_view(self):
        """What the answer in progress has already said (GET /api/live_turn).
        Closed turn = empty, never a stale fold: the history is the truth then."""
        if not self.turn_open or self._proc is None:
            # the SAME shape as an open one: a caller should never have to guess which
            # keys a reply carries (this bit the log line the first minute it existed)
            return {"open": False, "parts": [], "startedAt": None,
                    "truncated": False, "hasTools": False}
        d = self.live.snapshot()
        d["open"] = True
        return d

    # -- process lifecycle ----------------------------------------------
    def launch(self, cwd, session_path=None):
        with self._lock:
            self._terminate_locked()
            # a new process: no turn is open yet, and the previous exit was a
            # relaunch, not a user stop — the flags must not cross processes
            self.turn_open = False
            self.user_stop = False
            self.aborted_turn = False
            self.live.reset()         # a new process writes a new session file
            cwd = os.path.realpath(os.path.expanduser(cwd))
            if not os.path.isdir(cwd):
                raise ValueError(f"nonexistent directory: {cwd}")
            args = [CONFIG["pi_bin"], "--mode", "rpc"]
            if session_path:
                session_path = os.path.realpath(os.path.expanduser(session_path))
                if not os.path.isfile(session_path):
                    raise ValueError(f"nonexistent session: {session_path}")
                args += ["--session", session_path]
            proc = subprocess.Popen(
                args,
                cwd=cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,  # line by line
            )
            self._proc = proc
            self.cwd = cwd
            self.session_path = session_path
            self.started_at = time.time()
            log(f"bridge launch pid={proc.pid} cwd={cwd} "
                f"session={os.path.basename(session_path) if session_path else 'new'}")
            threading.Thread(target=self._read_stdout, args=(proc,), daemon=True).start()
            threading.Thread(target=self._read_stderr, args=(proc,), daemon=True).start()
            self._broadcast({
                "type": "webpi",
                "event": "launched",
                "cwd": cwd,
                "sessionPath": session_path,
            })

    def stop(self):
        with self._lock:
            self.user_stop = True
            self._terminate_locked()

    def _terminate_locked(self):
        proc = self._proc
        if proc and proc.poll() is None:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        self._proc = None

    # -- reading pi streams --------------------------------------------
    def _read_stdout(self, proc):
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                obj = {"type": "webpi", "event": "raw_stdout", "line": line}
            # Push is raised from the LIVE stream only (this loop never sees a ring
            # replay), and only for a turn we actually saw open — the same rule the
            # client uses before it rings the bell: a replay or a resume must not
            # announce a finish nobody asked for.
            if str(obj.get("type", "")).startswith("agent"):
                # temporary instrument: which turn events does THIS pi actually
                # write, and what does our gate think at that moment? Two turns
                # ended with no push at all, and guessing from the outside twice
                # already cost a restart
                log(f"turn event: type={obj.get('type')} turn_open={self.turn_open}")
            if obj.get("type") == "agent_start":
                self.turn_open = True
                self.aborted_turn = False      # the flag belongs to ONE turn
            elif obj.get("type") == "agent_settled" and self.turn_open:
                self.turn_open = False
                if self.aborted_turn:
                    # the turn ended because a human stopped it: no push, and
                    # the event itself carries the mark so every open window
                    # also keeps its local ding() quiet
                    obj["webpiAborted"] = True
                else:
                    PUSH.send_async("agent_settled")
                self.aborted_turn = False
            # The fold of the message that is STILL being written (see LiveFold): the
            # only way a page opened mid-answer can know what the reader was already
            # watching, because get_messages has no such message yet and a new SSE
            # connection deliberately gets no ring replay.
            et = obj.get("type")
            if et == "message_start":
                msg = obj.get("message") or {}
                if msg.get("role") == "assistant":
                    self.live.start(msg)
            elif et == "message_update":
                am = obj.get("assistantMessageEvent")
                if isinstance(am, dict):
                    self.live.update(am)
            elif et == "message_end" and (obj.get("message") or {}).get("role") == "assistant":
                self.live.reset()      # the file has it: get_messages will too
            elif et == "agent_settled":
                self.live.reset()      # nothing is in flight any more
            self._broadcast(obj)
        code = proc.wait()
        held = f"{time.time() - self.started_at:.0f}s" if self.started_at else "?"
        log(f"bridge exit pid={proc.pid} code={code} after={held}")
        # the answer will never come: pi died mid-turn, and waiting for a reply
        # that is never written is the worst way to find out. This lives AFTER
        # the read loop on purpose: the webpi/process_exit object is built here,
        # never parsed from pi's stdout, so no gate inside the loop can ever see
        # it (that is exactly how the documented "death mid-turn also announces"
        # push shipped as dead code). A deliberate Stop does not announce: the
        # user asked for it and is looking at the screen.
        if self.turn_open:
            self.turn_open = False
            if not self.user_stop and not self.aborted_turn:
                PUSH.send_async("process_exit")
        self.live.reset()             # nobody is writing anything any more
        self._broadcast({"type": "webpi", "event": "process_exit", "exitCode": code})

    def _read_stderr(self, proc):
        for line in proc.stderr:
            line = line.rstrip()
            if line:
                log(f"pi stderr: {line}")
                self._broadcast({"type": "webpi", "event": "stderr", "line": line})

    # -- sending RPC commands ------------------------------------------
    def send(self, command):
        with self._lock:
            if not self._proc or self._proc.poll() is not None:
                raise RuntimeError("pi is not running — launch a session first")
            data = json.dumps(command, ensure_ascii=False) + "\n"
            self._proc.stdin.write(data)
            self._proc.stdin.flush()

    @property
    def running(self):
        return self._proc is not None and self._proc.poll() is None


BRIDGE = None  # set in main()


# ----------------------------------------------------------------------------
# Sessions saved to disk by pi
# ----------------------------------------------------------------------------
def session_dir_name(cwd):
    """pi rule: strips the leading separator and replaces / \\ : with -."""
    rel = re.sub(r"^[\\/]+", "", cwd)
    rel = re.sub(r"[\\/ :]", "-", rel)
    return f"--{rel}--"


def session_times(cwd=None, session=None):
    """Real per-assistant-message durations, in ms, read from the session JSONL.
    Inner message timestamps mark creation; entry timestamps mark APPEND — the
    difference between consecutive entries is the real generation time
    (inner timestamps are useless: consecutive ones differ by ~1ms).

    It also COUNTS the session's compactions, because this is the one walk that reads the
    whole file per redraw and a `compaction` entry is right there on the way: counting them
    costs one comparison per line, where a second route would cost a second parse of a
    multi-megabyte file (measured: a 2.7 MB session is this walk, ~10 ms)."""
    path = None
    if session:
        # the same confinement as delete_session: only a .jsonl inside the
        # sessions root. Without it this GET could read the timing metadata
        # (and tool-call ids) of ANY file on the disk
        root = Path(CONFIG["sessions_dir"]).resolve()
        p = Path(os.path.realpath(os.path.expanduser(session)))
        if p.suffix == ".jsonl":
            try:
                if os.path.commonpath([str(p), str(root)]) == str(root) and p.is_file():
                    path = p
            except ValueError:                # different drives (Windows)
                path = None
    if path is None and cwd:
        sdir = Path(CONFIG["sessions_dir"]) / session_dir_name(cwd)
        if sdir.is_dir():
            files = sorted(sdir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
            if files:
                path = files[0]
    if path is None:
        return [], [], 0
    def iso(ts):
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    out, tools, prev, comp = [], [], None, 0
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    e = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if e.get("type") == "compaction":
                    comp += 1
                    continue
                if e.get("type") != "message":
                    continue
                m = e.get("message") or {}
                ts = e.get("timestamp")
                role = m.get("role")
                if role == "assistant" and m.get("timestamp") is not None and ts and prev:
                    try:
                        out.append([m["timestamp"], round((iso(ts) - iso(prev)) * 1000)])
                    except ValueError:
                        pass
                if role == "toolResult" and ts and prev and m.get("toolCallId"):
                    try:
                        tools.append([m["toolCallId"], round((iso(ts) - iso(prev)) * 1000)])
                    except ValueError:
                        pass
                if ts:
                    prev = ts
    except OSError:
        return [], [], comp
    return out, tools, comp


# The expensive half of a session row: the header, the name and the first user
# message, which cost a read of the file. Keyed by (mtime, size) because pi's session
# files are APPEND-ONLY: bytes never move under a session file, so a file whose
# mtime and size have not moved cannot hold a different preview. The cheap half —
# stat — is never cached, so a rename or a new turn (both are appends, both move
# mtime and size) shows up on the very next request. Measured before this existed:
# 196 ms of full-file JSON parsing per /api/sessions for this project's own folder
# (15 files, 64 MB), paid on every session switch and every agent_settled.
SESSION_META = {}
SESSION_META_LOCK = threading.Lock()


def session_meta(f, st):
    """parse `f` for id/created/name/firstMessage, or take the cached answer.
    Returns None when the file could not be read (the caller skips the row), and a
    failure is never cached — an unreadable file may be readable next time."""
    key = str(f)
    with SESSION_META_LOCK:
        hit = SESSION_META.get(key)
        if hit and hit[0] == st.st_mtime and hit[1] == st.st_size:
            return hit[2]
    info = {}
    try:
        with open(f, "r", encoding="utf-8") as fh:
            for line in fh:
                if info.get("firstMessage") is None:
                    # while the preview is still missing, every line must be
                    # parsed: any of them could carry the header, the name
                    # or the first user message
                    try:
                        e = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if e.get("type") == "session":
                        info["id"] = e.get("id")
                        info["created"] = e.get("timestamp")
                    elif e.get("type") == "session_info" and e.get("name"):
                        info["name"] = e["name"]
                    elif e.get("type") == "message":
                        msg = e.get("message", {})
                        if msg.get("role") == "user":
                            c = msg.get("content")
                            if isinstance(c, str):
                                info["firstMessage"] = c[:120]
                            elif isinstance(c, list):
                                for part in c:
                                    if isinstance(part, dict) and part.get("type") == "text":
                                        info["firstMessage"] = part.get("text", "")[:120]
                                        break
                    if info.get("firstMessage") is not None and info.get("name") is not None:
                        break
                elif info.get("name") is None:
                    # preview done: only a rename entry is worth reading, and
                    # those lines are tiny — the megabyte-scale message lines
                    # are skimmed as raw text instead of being JSON-parsed
                    if '"session_info"' in line:
                        try:
                            e = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if e.get("type") == "session_info" and e.get("name"):
                            info["name"] = e["name"]
                            break
    except OSError:
        return None
    with SESSION_META_LOCK:
        SESSION_META[key] = (st.st_mtime, st.st_size, info)
        # the map is a preview cache, not a registry: a machine with thousands of
        # retired session files should not carry their previews forever
        if len(SESSION_META) > 4000:
            for dead in [k for k in SESSION_META if not os.path.isfile(k)]:
                SESSION_META.pop(dead, None)
    return info


def list_sessions(cwd):
    sdir = Path(CONFIG["sessions_dir"]) / session_dir_name(cwd)
    if not sdir.is_dir():
        return []
    sessions = []
    for f in sorted(sdir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True):
        st = f.stat()
        meta = session_meta(f, st)
        if meta is None:
            continue
        info = {"path": str(f), "mtime": st.st_mtime, "size": st.st_size,
                "firstMessage": meta.get("firstMessage"), "name": meta.get("name")}
        for k in ("id", "created"):
            if k in meta:
                info[k] = meta[k]
        sessions.append(info)
    return sessions


# ----------------------------------------------------------------------------
# HTTP
# ----------------------------------------------------------------------------
LOOPBACK = {"localhost", "127.0.0.1", "::1"}


class Handler(BaseHTTPRequestHandler):
    # -- anti DNS-rebinding ------------------------------------------------
    # A malicious web page in the SAME browser can rebind its own domain to
    # 127.0.0.1 and then talk to us as "same origin". The Host header betrays
    # it: real requests to a loopback server always say localhost/127.0.0.1.
    # If the user deliberately bound to a non-loopback host (documented, at
    # their own risk), we cannot fingerprint anything and skip the check.
    LAN_MODE = False

    def _host_ok(self):
        if Handler.LAN_MODE:
            return True
        h = (self.headers.get("Host") or "").strip()
        name = h.rsplit(":", 1)[0].strip("[]") if h else ""
        return name in LOOPBACK or name == CONFIG["host"]

    def _origin_ok(self):
        if Handler.LAN_MODE:
            return True
        o = self.headers.get("Origin")
        if not o:                      # curl/same-tool traffic: no Origin
            return True
        host = urlparse(o).hostname or ""
        return host in LOOPBACK or host == CONFIG["host"]

    def _forbidden(self):
        return self._json({"error": "forbidden host"}, 403)


    server_version = "webpi/1.0"

    # -- helpers --------------------------------------------------------
    def log_message(self, fmt, *args):
        # BaseHTTPRequestHandler logs EVERY request: on this app that is the CSS,
        # the icons and the status poll — thousands of lines that hide the few that
        # matter. Verbs (POSTs) stay; the SSE gets a richer line of its own.
        if self.command != "POST":
            return
        route = urlparse(self.path).path
        if route == "/api/beat":
            return
        log(f"{self.command} {route} {self.address_string()} {fmt % args}")

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None                    # a header we cannot trust is no body
        if length < 0:
            # negative is not a length either: read(-5) is not "no body", it is
            # read-to-EOF, and the socket layer refuses it — measured 2026-11-23
            # (tools/servercheck.py, `body_negative_length_answers`): the request
            # thread died in _read_body with `ValueError: read length must be
            # non-negative or -1`, the client got NO answer at all, and a traceback
            # landed in webpi.log, which is the instrument for reading reconnections
            return None
        if not length:
            return {}
        if length > 8 << 20:               # the biggest real body: 4 downscaled
            return None                    # images (~2 MB); 8 MB is generous
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None

    def _query(self):
        return parse_qs(urlparse(self.path).query)

    # -- GET routes -----------------------------------------------------
    def do_GET(self):
        if not self._host_ok():
            return self._forbidden()
        route = urlparse(self.path).path
        if route in ("/", "/index.html"):
            return self._static("index.html")
        if route.startswith("/static/"):
            return self._static(route[len("/static/"):])
        if route == "/sw.js":  # served at the root so its scope covers /
            return self._static("sw.js")
        if route == "/api/events":
            return self._sse()
        if route == "/api/status":
            return self._json({
                "running": BRIDGE.running,
                "cwd": BRIDGE.cwd,
                "sessionPath": BRIDGE.session_path,
                "startedAt": BRIDGE.started_at,
                "piBin": CONFIG["pi_bin"],
                # how long ago the page was last alive: the answer to "dead link,
                # or dead page?"
                # the freshest window: one number for a human reading the log or
                # curling the route; "beats" below is the same clock per window
                "beatAge": (round(time.time() - max(LAST_BEATS.values()), 1)
                            if LAST_BEATS else None),
                # the same clock per window: which one is awake, and for how long
                "beats": {k: round(time.time() - v, 1) for k, v in LAST_BEATS.items()},
                "lang": LAST_LANG[0],
                # "off" / "on" / "missing-openssl-or-key": the state must be
                # readable, never a bell that quietly stopped existing
                "push": PUSH.status(),
                # the reader's own folders: on the status route because that is the
                # poll every window already makes — so a star put on one device
                # appears on the others without anyone asking, and the page never
                # caches a second copy of the truth
                "favs": current_favs(),
            })
        if route == "/api/browse":
            path = (self._query().get("path") or [str(Path.home())])[0]
            return self._browse(path)
        if route == "/api/sessions":
            cwd = (self._query().get("cwd") or [""])[0]
            if not cwd:
                return self._json({"error": "missing cwd"}, 400)
            return self._json({"cwd": cwd, "sessions": list_sessions(cwd)})
        if route == "/api/session_times":
            cwd = (self._query().get("cwd") or [""])[0]
            session = (self._query().get("session") or [""])[0]
            times, tools, comp = session_times(cwd or None, session or None)
            return self._json({"times": times, "tools": tools, "compactions": comp})
        if route == "/api/live_turn":
            # the part of the answer that exists only in the live stream: what a page
            # that was not there for it asks for (see LiveFold). Logged, because
            # «a bolha começa a meio» has two different causes and the log is what
            # tells them apart: no parts at that instant (the message had already
            # ended — the history covers it) versus parts that the page then merged
            # or did not.
            v = BRIDGE.live_view()
            log(f"live_turn: open={v['open']} parts={len(v['parts'])} "
                f"chars={sum(len(p['text']) for p in v['parts'])} "
                f"trunc={v['truncated']} tools={v['hasTools']}")
            return self._json(v)
        self._json({"error": "not found"}, 404)

    # -- POST routes ----------------------------------------------------
    def do_POST(self):
        if not self._host_ok() or not self._origin_ok():
            return self._forbidden()
        route = urlparse(self.path).path
        body = self._read_body()
        if body is None:
            return self._json({"error": "invalid JSON"}, 400)

        # one handler per route (the bodies moved out of do_POST on 2026-11-23 BYTE FOR
        # BYTE: nothing inside them was edited, only their indentation). What stays in
        # these three lines is deliberate, and it is the same reason as the client-side
        # dispatcher: Host, Origin and the one body parse ARE the boundary of this API.
        # A route that could skip them would be a guard nobody can read.

        if route == "/api/beat": return self.on_beat(body)
        if route == "/api/subscribe": return self.on_subscribe(body)
        if route == "/api/unsubscribe": return self.on_unsubscribe(body)
        if route == "/api/push_ack": return self.on_push_ack(body)
        if route == "/api/launch": return self.on_launch(body)
        if route == "/api/command": return self.on_command(body)
        if route == "/api/mkdir": return self.on_mkdir(body)
        if route == "/api/stop": return self.on_stop(body)
        if route == "/api/delete_session": return self.on_delete_session(body)
        if route == "/api/favs": return self.on_favs(body)

        self._json({"error": "not found"}, 404)

    def on_beat(self, body):
        # fire-and-forget heartbeat; the value of it is the GAP the server
        # sees, per window — which is how «the phone is frozen» and «the
        # laptop is being used» stop looking like the same line
        now = time.time()
        cid = str(body.get("c") or "?")
        lang = body.get("lang")
        if isinstance(lang, str) and re.fullmatch(r"[a-z]{2}", lang):
            LAST_LANG[0] = lang
        prev = LAST_BEATS.get(cid)
        if prev is not None and now - prev > 20:
            log(f"beat resumed client={cid} after {now - prev:.0f}s of silence "
                f"(page frozen, discarded, or the network slept)")
        LAST_BEATS[cid] = now
        # a window that closes never beats again: drop the old ids, the map is
        # for measurement, not a registry
        for dead in [k for k, v in LAST_BEATS.items() if now - v > 120]:
            LAST_BEATS.pop(dead, None)
        return self._json({"ok": True})

    def on_subscribe(self, body):
        ep = body.get("endpoint")
        if not isinstance(ep, str):
            return self._json({"error": "missing endpoint"}, 400)
        try:
            # the language rides along: this POST is the one door that runs
            # with the page awake AND the page's own language in hand (the
            # page re-posts it on every load and on every language switch)
            n = PUSH.add(ep, body.get("lang"))
        except ValueError as exc:
            return self._json({"error": str(exc)}, 400)
        log(f"push subscribe: {urlparse(ep).netloc} ({n} endpoint(s)) "
            f"lang={PUSH.lang_of(ep) or '?'}")
        return self._json({"ok": True, "endpoints": n})

    def on_unsubscribe(self, body):
        ep = body.get("endpoint")
        if not isinstance(ep, str):
            return self._json({"error": "missing endpoint"}, 400)
        n = PUSH.remove(ep)
        log(f"push unsubscribe: {urlparse(ep).netloc} ({n} endpoint(s))")
        return self._json({"ok": True, "endpoints": n})

    def on_push_ack(self, body):
        # the worker's arrival stamp: this is the only proof, on the server
        # clock, that a push really woke a frozen renderer
        ep = body.get("e")
        lang, via = PUSH.lang_of(ep), "endpoint"
        if lang is None:
            # unknown endpoint (subscribed before the language was stored, or
            # the worker could not read its own subscription): the honest
            # fallback is the last window that beat, and the log says which
            lang, via = LAST_LANG[0], "last-beat"
        log(f"push ack: worker awake ({body.get('at', '?')}) "
            f"lang={lang or '?'} via {via}")
        # the language rides the ack the worker was going to send anyway
        return self._json({"ok": True, "lang": lang})

    def on_launch(self, body):
        cwd = body.get("cwd") or ""
        session = body.get("session")
        try:
            BRIDGE.launch(cwd, session)
            return self._json({"ok": True, "cwd": BRIDGE.cwd, "sessionPath": BRIDGE.session_path})
        except (ValueError, OSError) as exc:
            return self._json({"error": str(exc)}, 400)

    def on_command(self, body):
        if not isinstance(body, dict) or "type" not in body:
            return self._json({"error": "RPC command needs a 'type'"}, 400)
        # multi-window echo: tell every client about prompts/steers,
        # tagged with the sending window's id so it can ignore its own
        # echo. Not ring-buffered: history (get_messages) already covers
        # past prompts, replaying these would duplicate them on reconnect.
        cid = body.pop("_client", None)
        if body.get("type") in ("prompt", "steer") and body.get("message"):
            BRIDGE._broadcast({"type": "webpi", "event": "peer_prompt",
                               "kind": body["type"], "message": body["message"],
                               "images": body.get("images") or [],
                               "client": cid}, ring=False)
        try:
            if body.get("type") == "abort":
                # an abort is a human ending the turn on purpose — flag it
                # BEFORE the write, so the settle it provokes cannot beat
                # the flag to the gate above
                BRIDGE.aborted_turn = True
            BRIDGE.send(body)
            return self._json({"ok": True})
        except (RuntimeError, OSError, BrokenPipeError) as exc:
            return self._json({"error": str(exc)}, 409)

    def on_mkdir(self, body):
        path = body.get("path") or ""
        name = (body.get("name") or "").strip()
        if not name or name in (".", "..") or re.search(r"[/\\:]", name):
            return self._json({"error": "invalid name"}, 400)
        full = os.path.join(os.path.realpath(os.path.expanduser(path)), name)
        if os.path.exists(full):
            return self._json({"error": "already exists"}, 409)
        try:
            os.makedirs(full)
            return self._json({"ok": True, "path": full})
        except OSError as exc:
            return self._json({"error": str(exc.strerror or exc)}, 400)

    def on_favs(self, body):
        """The two verbs of the favourites list: star a folder, un-star it.

        The guards: a string of a sane size with no control characters (it lands in
        a JSON file a human reads), an absolute path after expanduser, and a real
        directory — never store what we cannot browse into. NOTHING is confined
        here and that is deliberate, in the same family as /api/browse and
        /api/mkdir: this writes one key of our own config file, and the routes that
        reach anywhere the process can already exist. The trust boundary is the
        loopback bind plus Host/Origin, and those ran before this line."""
        path = body.get("path")
        want = bool(body.get("want"))
        if not isinstance(path, str) or not path.strip() or len(path) > 4096 \
                or any(ord(c) < 32 or ord(c) == 0x7f for c in path):
            return self._json({"error": "invalid path", "favs": current_favs()}, 400)
        if not os.path.isabs(os.path.expanduser(path.strip())):
            # a relative path is resolved against the SERVER's cwd, which is not a
            # place the reader was ever looking at — refuse rather than guess
            return self._json({"error": "absolute path required",
                               "favs": current_favs()}, 400)
        full = os.path.realpath(os.path.expanduser(path.strip()))
        # «is it a directory» guards only EARNING a star. Taking one away may never
        # require the folder to exist: a favourite that outlived its folder keeps its
        # row precisely so the reader can un-star it from a phone (measured on the
        # first run of --scenario favs: with the guard in front of both verbs, the ✕
        # of a gone folder answered 400 and the row was impossible to remove).
        if want and not os.path.isdir(full):
            return self._json({"error": "not a directory", "favs": current_favs()}, 400)
        try:
            with FAVS_LOCK:
                favs = [p for p in favs_from_disk() if os.path.realpath(p) != full]
                if want:
                    if len(favs) >= FAVS_MAX:
                        return self._json({"error": "too many favourites",
                                           "favs": favs}, 400)
                    favs = write_favs(norm_favs(favs + [full]))
                else:
                    favs = write_favs(norm_favs(favs))
        except (OSError, ValueError) as exc:
            log(f"favs: NOT written ({exc})")
            return self._json({"error": "could not write config",
                               "favs": current_favs()}, 500)
        log(f"favs: {'add' if want else 'remove'} {full} -> {len(favs)}")
        return self._json({"ok": True, "path": full, "favs": favs})

    def on_stop(self, body):
        BRIDGE.stop()
        return self._json({"ok": True})

    def on_delete_session(self, body):
        # The one destructive verb of the API. Two guards:
        # 1. confinement — realpath both sides then commonpath (same trick
        #    as the static files): only a .jsonl inside the sessions root
        #    can ever be removed, never an arbitrary path a crafted body
        #    points at (~/.ssh, the project, pi itself...);
        # 2. the session the bridge is RUNNING needs an explicit force,
        #    and then pi is stopped first — deleting the file under a live
        #    pi would leave it writing to an unlinked inode.
        path = body.get("path") or ""
        root = Path(CONFIG["sessions_dir"]).resolve()
        if not path or not root.is_dir():
            return self._json({"error": "missing path"}, 400)
        f = Path(os.path.realpath(os.path.expanduser(path)))
        if f.suffix != ".jsonl":
            return self._json({"error": "not a session file"}, 400)
        try:
            if os.path.commonpath([str(f), str(root)]) != str(root):
                return self._json({"error": "not a session file"}, 400)
        except ValueError:                       # different drives (Windows)
            return self._json({"error": "not a session file"}, 400)
        if not f.is_file():
            return self._json({"error": "not found"}, 404)
        active = (BRIDGE.session_path
                  and os.path.realpath(BRIDGE.session_path) == str(f))
        if active and not body.get("force"):
            return self._json({"error": "active_session"}, 409)
        if active:
            BRIDGE.stop()
        try:
            f.unlink()
        except OSError as exc:
            return self._json({"error": exc.strerror or str(exc)}, 400)
        log(f"session deleted: {f}")
        return self._json({"ok": True, "path": str(f), "stopped": bool(active)})
    # -- static files ---------------------------------------------------
    def _static(self, rel):
        f = (STATIC_DIR / rel).resolve()
        # commonpath, NOT str.startswith: a sibling like "/x/static_evil" would
        # pass a prefix check on "/x/static"
        if f != STATIC_DIR and os.path.commonpath([f, STATIC_DIR]) != str(STATIC_DIR) \
                or not f.is_file():
            return self._json({"error": "not found"}, 404)
        ctype = {".html": "text/html", ".js": "text/javascript", ".css": "text/css",
                  ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json"}.get(
            f.suffix, mimetypes.guess_type(str(f))[0] or "application/octet-stream")
        # the fallback must be a real guess: nosniff + a wrong type (e.g. PNG
        # as octet-stream) makes the browser refuse the image outright
        with open(f, "rb") as fh:
            data = fh.read()
        self.send_response(200)
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        # charset only where it means something: a PNG carrying
        # "; charset=utf-8" is ugly and makes the served type disagree with the
        # one the manifest declares for that icon
        need_cs = ctype.startswith("text/") or ctype.endswith("+json") or ctype == "application/json"
        self.send_header("Content-Type", f"{ctype}; charset=utf-8" if need_cs else ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # -- SSE: relaying every pi event -----------------------------------
    def _sse(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        try:
            last_id = int(self.headers.get("Last-Event-ID") or 0)
        except ValueError:
            last_id = 0
        # who built this link and why (the tunnel makes every window look like
        # 127.0.0.1, so the log has to carry the window's own id)
        qs = self._query()
        cid = (qs.get("c") or ["?"])[0]
        built = (qs.get("why") or ["?"])[0]
        q, gap = BRIDGE.subscribe(last_id)
        t0, sent, pings, died = time.time(), 0, 0, "loop_end"
        log(f"sse open client={cid} built={built} peer={self.address_string()} "
            f"last_event_id={last_id} gap={gap}")
        try:
            hello = {
                "type": "webpi", "event": "hello",
                "running": BRIDGE.running, "cwd": BRIDGE.cwd,
                "sessionPath": BRIDGE.session_path,
            }
            self.wfile.write(f"data: {json.dumps(hello)}\n\n".encode())
            if gap:  # hole bigger than the ring: the client must refetch everything
                resync = {"type": "webpi", "event": "resync_required"}
                self.wfile.write(f"data: {json.dumps(resync)}\n\n".encode())
            self.wfile.flush()
            last_ping = time.time()
            while True:
                try:
                    eid, line = q.get(timeout=10)
                    self.wfile.write(f"id: {eid}\ndata: {line}\n\n".encode())
                    sent += 1
                except queue.Empty:
                    pass  # just normal silence; real errors are not swallowed
                if time.time() - last_ping > 15:
                    # ping as a data: line so the browser sees it (SSE comments are
                    # invisible to onmessage) — lets half-open links be detected
                    ping = json.dumps({"type": "webpi", "event": "ping"})
                    self.wfile.write(f"data: {ping}\n\n".encode())
                    pings += 1
                    last_ping = time.time()
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError) as exc:
            died = type(exc).__name__   # a vanished peer is only noticed by a write
                                        # that fails, so this line can lag until
                                        # the next 15s ping
        finally:
            BRIDGE.unsubscribe(q)
            log(f"sse close client={cid} after={time.time() - t0:.0f}s "
                f"events={sent} pings={pings} died={died}")

    # -- directory listing ----------------------------------------------
    def _browse(self, path):
        path = os.path.realpath(os.path.expanduser(path or str(Path.home())))
        if not os.path.isdir(path):
            return self._json({"error": "nonexistent directory"}, 404)
        dirs = []
        try:
            with os.scandir(path) as it:      # the iterator holds an fd: close it
                for entry in sorted(it, key=lambda e: e.name.lower()):
                    if entry.name.startswith("."):
                        continue
                    if entry.is_dir():
                        dirs.append({"name": entry.name, "path": entry.path})
        except PermissionError:
            return self._json({"error": "no permission"}, 403)
        parent = os.path.dirname(path)
        return self._json({"path": path, "parent": parent if parent != path else None, "dirs": dirs})


def main():
    Handler.LAN_MODE = CONFIG["host"] not in LOOPBACK
    global BRIDGE
    BRIDGE = PiBridge()
    host, port = CONFIG["host"], int(CONFIG["port"])
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"webpi listening on http://{host}:{port}  (pi: {CONFIG['pi_bin']})")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        BRIDGE.stop()
        httpd.server_close()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""servercheck.py — the confinement guards, run as a probe.

Why this file exists: no scenario in tools/uitest.mjs names /api/delete_session,
/api/browse, /api/mkdir, /api/stop or /api/sessions, and none names `commonpath` or
`realpath` — while AGENTS.md describes the destructive verb's machinery at length
(realpath both sides, then commonpath, only a *.jsonl inside the sessions root, a
symlink that resolves outside refused, `force: true` for the RUNNING session with pi
stopped first). Prose that no run ever executed is a rule waiting to rot. This is
the same shape as tools/live_fold.py: a real server.py in a throwaway sandbox, driven
over HTTP — but this one aims at the guards instead of at the fold.

Nothing here needs a browser. Nothing here touches your real sessions, your real push
store or your real config.json, and that is not a promise but a check: PushHub keeps
push.json NEXT TO THE VAPID KEY (so `~/.config/webpi/` by default), which means a
sandbox that overrode only `sessions_dir` would have written a subscription into a real
install. The favourites store has the same shape one file over — it is a key of
config.json, which lives next to server.py — so the same trap is waiting there for
whoever moves the store around. The sandbox overrides all three, and `probe_harmless`
plus `favs_never_touch_the_real_config` compare the real files before and after.

  python3 tools/servercheck.py [--port N] [--keep]

It never kills anything but the sandbox it started (AGENTS, "never kill pi blindly"):
the real server keeps running and is not even contacted.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FAILURES = []
COUNT = 0


def check(name, cond, detail=''):
    global COUNT
    COUNT += 1
    if cond:
        print(f'  ok   {name}' + (f' — {detail}' if detail else ''))
    else:
        FAILURES.append(name)
        print(f'  FAIL {name}' + (f' — {detail}' if detail else ''))
    return cond


def raw(port, method, path, headers=None, body=None, timeout=2.5, send_body=True):
    """One HTTP exchange over a socket we own, so a header we deliberately corrupt
    reaches the server exactly as written (http.client normalizes paths, fills Host
    and would not let us send `Content-Length: banana`).
    Returns (status, headers, body, timed_out)."""
    try:
        s = socket.create_connection(('127.0.0.1', port), timeout=timeout)
    except OSError:
        # nobody home (the boot wait polls exactly this, and the port-free check
        # before it): not a timeout, not a failure — an empty answer
        return None, None, None, False
    try:
        hs = {'Accept': '*/*', 'Host': f'127.0.0.1:{port}'}
        hs.update(headers or {})
        if body is not None and 'Content-Length' not in hs:
            hs['Content-Length'] = str(len(body))
        req = f'{method} {path} HTTP/1.1\r\n' + ''.join(f'{k}: {v}\r\n' for k, v in hs.items()) + '\r\n'
        s.sendall(req.encode())
        if body is not None and send_body:
            s.sendall(body if isinstance(body, bytes) else body.encode())
        buf = b''
        try:
            while True:
                b = s.recv(65536)
                if not b:
                    break
                buf += b
                head, sep, rest = buf.partition(b'\r\n\r\n')
                if sep:
                    cl = 0
                    for line in head.split(b'\r\n'):
                        k, _, v = line.partition(b':')
                        if k.strip().lower() == b'content-length':
                            cl = int(v.strip() or 0)
                    if len(rest) >= cl:
                        break
        except socket.timeout:
            return None, None, None, True
        head, _, rest = buf.partition(b'\r\n\r\n')
        status = int(head.split(b' ')[1]) if head else None
        return status, head.decode('latin-1'), rest, False
    finally:
        s.close()


def post(port, route, obj, headers=None, **kw):
    hs = {'Content-Type': 'application/json'}
    hs.update(headers or {})
    return raw(port, 'POST', route, hs, json.dumps(obj).encode(), **kw)


def get(port, route, **kw):
    return raw(port, 'GET', route, **kw)


def jbody(body):
    try:
        return json.loads(body.decode() or '{}')
    except Exception:
        return {}


# ---------------------------------------------------------------- sandbox
def boot(port, box):
    shutil.copyfile(ROOT / 'server.py', box / 'server.py')
    shutil.copytree(ROOT / 'static', box / 'static')
    # TWO overrides, not one: sessions_dir (so the fixtures are elsewhere) AND
    # push.vapid_key, because push.json lives next to the key.
    (box / 'config.json').write_text(json.dumps({
        'host': '127.0.0.1', 'port': port,
        'sessions_dir': str(box / 'sessions'),
        'pi_bin': str(ROOT / 'tools' / 'pi_idle.py'),
        'push': {'enabled': False, 'vapid_key': str(box / 'vapid.pem')},
    }))
    # fixtures. inside/ is inside the sessions root; outside/ is NOT, and is the
    # victim every confinement check must leave alive.
    sdir = box / 'sessions' / '--inside--'
    (box / 'outside').mkdir(parents=True)
    sdir.mkdir(parents=True)
    msg = [{'type': 'session', 'id': 's1', 'timestamp': '2026-01-01T00:00:00.000Z'},
           {'type': 'message', 'timestamp': '2026-01-01T00:00:05.000Z',
            'message': {'role': 'user'}},
           {'type': 'message', 'timestamp': '2026-01-01T00:00:07.000Z',
            'message': {'role': 'assistant', 'timestamp': '2026-01-01T00:00:06.000Z'}},
           {'type': 'message', 'timestamp': '2026-01-01T00:00:09.000Z',
            'message': {'role': 'toolResult', 'toolCallId': 'tc-inside'}}]
    # the marker id: if an outside file ever answers, it answers as itself
    leak = [{'type': 'message', 'timestamp': '2026-01-01T00:00:00.000Z',
             'message': {'role': 'user'}},
            {'type': 'message', 'timestamp': '2026-01-01T00:00:09.999Z',
             'message': {'role': 'toolResult', 'toolCallId': 'tc-OUTSIDE-LEAK'}}]
    for name, rows in [('inside.jsonl', msg), ('active.jsonl', msg)]:
        (sdir / name).write_text('\n'.join(json.dumps(r) for r in rows) + '\n')
    (box / 'outside' / 'victim.jsonl').write_text('\n'.join(json.dumps(r) for r in leak) + '\n')
    (box / 'outside' / 'other.jsonl').write_text('\n'.join(json.dumps(r) for r in leak) + '\n')
    (sdir / 'notsession.txt').write_text(json.dumps(msg[1]))
    (sdir / 'adir.jsonl').mkdir()                       # a DIRECTORY named *.jsonl
    os.symlink(box / 'outside' / 'other.jsonl', sdir / 'link.jsonl')
    # a normal session row: header, a rename, and the first user message
    (sdir / 'preview.jsonl').write_text('\n'.join([
        json.dumps({'type': 'session', 'id': 'sess-preview',
                    'timestamp': '2026-01-01T00:00:00.000Z'}),
        json.dumps({'type': 'session_info', 'name': 'nome da sessao'}),
        json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:01.000Z',
                    'message': {'role': 'user', 'content': 'primeiro pedido do utilizador'}}),
    ]) + '\n')
    # a session that has a first message but NO name: the scan has to walk the whole
    # file looking for a rename, and that is the state an append can change
    (sdir / 'rename_me.jsonl').write_text('\n'.join([
        json.dumps({'type': 'session', 'id': 'sess-rename',
                    'timestamp': '2026-01-01T00:00:00.000Z'}),
        json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:01.000Z',
                    'message': {'role': 'user', 'content': 'pedindo para renomear'}}),
    ]) + '\n')
    # a session that HAS been compacted twice. The count is what the sidebar prints in
    # parentheses after the context window, and this walk is also the one that produces
    # the durations — so the fixture carries a tool pair on purpose: a compaction entry
    # must not stop the durations around it.
    (sdir / 'compacted.jsonl').write_text('\n'.join([
        json.dumps({'type': 'session', 'id': 'sess-compacted',
                    'timestamp': '2026-01-01T00:00:00.000Z'}),
        json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:01.000Z',
                    'message': {'role': 'user'}}),
        json.dumps({'type': 'compaction', 'id': 'cmp-1', 'timestamp': '2026-01-01T00:00:02.000Z',
                    'firstKeptEntryId': 'x', 'tokensBefore': 246000}),
        json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:03.000Z',
                    'message': {'role': 'toolResult', 'toolCallId': 'tc-comp'}}),
        json.dumps({'type': 'compaction', 'id': 'cmp-2', 'timestamp': '2026-01-01T00:00:04.000Z',
                    'firstKeptEntryId': 'y', 'tokensBefore': 247000}),
        json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:05.000Z',
                    'message': {'role': 'toolResult', 'toolCallId': 'tc-comp2'}}),
    ]) + '\n')
    # the worst case for the preview scan: NO user message and no rename anywhere,
    # so every line of a multi-megabyte file has to be parsed. This is what makes
    # the cache's cost difference visible instead of asserted out of thin air.
    with open(sdir / 'heavy.jsonl', 'w', encoding='utf-8') as fh:
        fh.write(json.dumps({'type': 'session', 'id': 'sess-heavy',
                             'timestamp': '2026-01-01T00:00:00.000Z'}) + '\n')
        for i in range(9000):
            fh.write(json.dumps({'type': 'message', 'timestamp': '2026-01-01T00:00:02.000Z',
                                 'message': {'role': 'assistant',
                                            'content': 'p' * 400 + str(i)}}) + '\n')

    log = open(box / 'server.log', 'wb')
    proc = subprocess.Popen([sys.executable, 'server.py'], cwd=str(box),
                            stdout=log, stderr=subprocess.STDOUT)
    deadline = time.time() + 12
    while time.time() < deadline:
        st, _, _, _ = raw(port, 'GET', '/api/status', timeout=1.0)
        if st == 200:
            return proc
        if proc.poll() is not None:
            break
        time.sleep(0.2)
    print('the sandbox server never came up — tail of its log:')
    print(Path(box / 'server.log').read_text(errors='replace')[-2000:])
    proc.terminate()
    sys.exit(1)


# ---------------------------------------------------------------- the checks
def free_port():
    """Ask the OS for a free port instead of assuming one: a leftover sandbox from a
    crashed probe is exactly what a fixed port collides with (three of them, 28 h old,
    were squatting on this probe's port the first time it ran)."""
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def main():
    args = sys.argv[1:]
    port = int(args[args.index('--port') + 1]) if '--port' in args else free_port()
    keep = '--keep' in args

    real_push = Path.home() / '.config' / 'webpi' / 'push.json'
    real_push_before = real_push.read_bytes() if real_push.is_file() else None
    # the SAME trap one file over: the favourites store lives in config.json NEXT TO
    # server.py, which is exactly where BASE_DIR points in a checkout — so a sandbox
    # that ran server.py from the repo itself (or imported its config) would star and
    # un-star folders in a real person's config. The sandbox always gets its own copy.
    real_cfg = ROOT / 'config.json'
    real_cfg_before = real_cfg.read_bytes() if real_cfg.is_file() else None

    if raw(port, 'GET', '/api/status', timeout=1.0)[0] is not None:
        print(f'port {port} is already serving — a leftover sandbox? (this probe refuses '
              f'to share a port, and never kills what it did not start)')
        return 1

    box = Path(tempfile.mkdtemp(prefix='webpi_servercheck_'))
    print(f'sandbox {box} · port {port}')
    proc = boot(port, box)
    try:
        inside = box / 'sessions' / '--inside--'
        sroot = box / 'sessions'

        # -- the Host/Origin allowlist: the trust boundary IS loopback ----------
        st, _, bd, _ = get(port, '/api/status', headers={'Host': 'evil.example'})
        check('host_rebinding_refused', st == 403 and 'forbidden' in jbody(bd).get('error', ''),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/command', {'type': 'abort'},
                            headers={'Origin': 'https://evil.example'})
        check('origin_cross_origin_refused', st == 403, f'{st} {jbody(bd)}')
        # the SSH tunnel manufactures a loopback origin: this is the one request
        # shape that makes the service worker, and with it push, possible at all.
        st, _, _, _ = post(port, '/api/beat', {'c': 'probe'})
        check('origin_loopback_allowed', st == 200, f'{st}')

        # -- static confinement (commonpath, not str.startswith) ---------------
        st, _, bd, _ = get(port, '/static/../server.py')
        check('static_escape_refused', st == 404 and b'def do_POST' not in bd, f'{st}')
        st, _, bd, _ = get(port, '/static/../config.json')
        check('config_not_served', st == 404, f'{st}')

        # -- session_times: a GET that reads a session file must answer only
        #    inside sessions_dir (AGENTS, "commonpath confinement … for the
        #    `session` argument of /api/session_times")
        st, _, bd, _ = get(port, f'/api/session_times?session={box}/outside/victim.jsonl')
        j = jbody(bd)
        check('session_times_outside_no_leak', st == 200 and 'tc-OUTSIDE-LEAK' not in json.dumps(j),
              f'{st} {json.dumps(j)[:90]}')
        st, _, bd, _ = get(port, '/api/session_times?session=/etc/passwd')
        j = jbody(bd)
        check('session_times_not_jsonl', st == 200 and not j.get('tools') and not j.get('times'),
              f'{st} {json.dumps(j)[:90]}')
        st, _, bd, _ = get(port, f'/api/session_times?session={inside}/inside.jsonl')
        j = jbody(bd)
        check('session_times_legit_works', st == 200 and any(t[0] == 'tc-inside' for t in j.get('tools', [])),
              f'{st} {json.dumps(j)[:90]}')
        # the compaction count: it is a fact about the FILE, printed in the sidebar next to
        # the context window. Two opposing checks, because a counter that never moves and a
        # counter that counts everything both look plausible in a single test.
        st, _, bd, _ = get(port, f'/api/session_times?session={inside}/compacted.jsonl')
        jc = jbody(bd)
        check('compactions_counted', jc.get('compactions') == 2, f'comp={jc.get("compactions")!r}')
        check('compactions_do_not_break_times',
              any(t[0] == 'tc-comp' for t in jc.get('tools', []))
              and any(t[0] == 'tc-comp2' for t in jc.get('tools', [])),
              f'tools={jc.get("tools")!r}')
        st, _, bd, _ = get(port, f'/api/session_times?session={inside}/inside.jsonl')
        jc0 = jbody(bd)
        check('compactions_none_says_zero', jc0.get('compactions') == 0,
              f'comp={jc0.get("compactions")!r} (um ficheiro sem compactacoes nao pode herdar a contagem do vizinho)')

        # -- the one destructive verb ----------------------------------------
        st, _, bd, _ = post(port, '/api/delete_session', {'path': str(inside / 'notsession.txt')})
        check('delete_not_jsonl_refused', st == 400 and (inside / 'notsession.txt').is_file(),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session', {'path': str(box / 'outside' / 'victim.jsonl')})
        check('delete_outside_refused', st == 400 and (box / 'outside' / 'victim.jsonl').is_file(),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session', {'path': str(inside / 'link.jsonl')})
        check('delete_symlink_refused', st == 400 and (box / 'outside' / 'other.jsonl').is_file(),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session', {'path': str(inside / 'adir.jsonl')})
        check('delete_directory_refused', st == 404 and (inside / 'adir.jsonl').is_dir(),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session', {'path': '/etc/passwd'})
        check('delete_absolute_refused', st == 400, f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session', {'path': f'{inside}/inside.jsonl'})
        j = jbody(bd)
        check('delete_legit_works', st == 200 and j.get('ok') and not (inside / 'inside.jsonl').exists(),
              f'{st} {j}')

        # the running session: refuses without force, and with force stops pi FIRST
        st, _, bd, _ = post(port, '/api/launch', {'cwd': str(box), 'session': str(inside / 'active.jsonl')})
        check('launch_with_session', st == 200 and jbody(bd).get('ok'), f'{st} {jbody(bd)}')
        time.sleep(0.5)
        st, _, bd, _ = post(port, '/api/delete_session', {'path': str(inside / 'active.jsonl')})
        check('delete_active_needs_force', st == 409 and jbody(bd).get('error') == 'active_session'
              and (inside / 'active.jsonl').is_file(), f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/delete_session',
                            {'path': str(inside / 'active.jsonl'), 'force': True})
        j = jbody(bd)
        gone = not (inside / 'active.jsonl').exists()
        check('delete_active_with_force_stops_pi', st == 200 and j.get('ok') and j.get('stopped') and gone,
              f'{st} {j}')
        time.sleep(0.6)
        st, _, bd, _ = get(port, '/api/status')
        check('bridge_stopped_after_force', st == 200 and not jbody(bd).get('running'),
              f'{st} running={jbody(bd).get("running")}')
        st, _, bd, _ = post(port, '/api/launch', {'cwd': str(box), 'session': str(inside / 'nope.jsonl')})
        check('launch_missing_session_refused', st == 400, f'{st} {jbody(bd)}')

        # -- body guards: a header we cannot trust is no body, and the ceiling
        #    answers BEFORE the bytes are read
        st, _, bd, _ = post(port, '/api/beat', {'c': 'x'}, send_body=False, headers={'Content-Length': 'banana'})
        check('body_bad_length_400', st == 400, f'{st} {jbody(bd)}')
        st, _, bd, to = raw(port, 'POST', '/api/beat', {'Content-Length': '-5',
                                                       'Content-Type': 'application/json'},
                            b'{"c":"neg"}')
        check('body_negative_length_answers', (not to) and st == 400,
              'the server never answered: read(-5) reads to EOF, so the connection hangs'
              if to else f'{st}')
        st, _, bd, _ = raw(port, 'POST', '/api/beat',
                          {'Content-Length': str(9 << 20), 'Content-Type': 'application/json'},
                          b'{"pad":"' + b'x' * (1 << 20), send_body=False)
        check('body_over_ceiling_answers_fast', st == 400, f'{st} {jbody(bd)}')

        # -- push endpoints: https, and the host must be a name (the page hands
        #    us a URL our server will later POST to)
        for name, ep, want in [
                ('push_http_refused', 'http://up.push.example/x', 400),
                ('push_ip_literal_refused', 'https://127.0.0.1/x', 400),
                ('push_local_name_refused', 'https://box.local/x', 400),
                ('push_ipv6_refused', 'https://[::1]/x', 400),
                ('push_real_endpoint_ok', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 200)]:
            st, _, bd, _ = post(port, '/api/subscribe', {'endpoint': ep, 'lang': 'pt'})
            check(name, st == want, f'{st} {jbody(bd)}')
        check('push_store_is_sandboxed', (box / 'push.json').is_file(),
              f'box/push.json exists: {(box / "push.json").is_file()}')

        # -- /api/browse and /api/mkdir are deliberately NOT confined (AGENTS says so
        #    in so many words): their only guards are the loopback bind and the
        #    Host/Origin checks. Assert BOTH halves, so a future "simplification"
        #    that confines them — or drops the Host check — is caught either way.
        st, _, bd, _ = get(port, f'/api/browse?path={box}')
        check('browse_is_open_by_design', st == 200 and 'outside' in bd.decode('latin-1'), f'{st}')
        st, _, bd, _ = get(port, f'/api/browse?path={box}', headers={'Host': 'evil.example'})
        check('browse_still_needs_loopback_host', st == 403, f'{st}')
        # /api/mkdir: the PATH is any directory the process can write (by design),
        # but the NAME may never carry a separator — that is the whole guard, so
        # assert both halves of it and the 409 the client branches on.
        st, _, bd, _ = post(port, '/api/mkdir', {'path': str(box), 'name': 'newdir'})
        check('mkdir_creates_where_asked', st == 200 and (box / 'newdir').is_dir(), f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/mkdir', {'path': str(box), 'name': '../evil'})
        check('mkdir_name_may_not_traverse', st == 400 and not (box.parent / 'evil').exists(),
              f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/mkdir', {'path': str(box), 'name': 'newdir'})
        check('mkdir_existing_is_409', st == 409 and jbody(bd).get('error') == 'already exists',
              f'{st} {jbody(bd)}')

        # -- the favourites: the reader's own folders, stored in config.json ------
        # This route deliberately NOT confined (it writes one key of our own config
        # file, and /api/browse already reaches anywhere the process can). What IS
        # guarded is what lands in that file: the shape of the string, and whether the
        # thing it names is a directory at all.
        (box / 'fava').mkdir(exist_ok=True)
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'fava'), 'want': True})
        jf = jbody(bd)
        st2, _, bd2, _ = get(port, '/api/status')
        check('favs_add_stored_and_polled', st == 200 and jf.get('ok')
              and jf.get('favs') == [str(box / 'fava')]
              and jbody(bd2).get('favs') == [str(box / 'fava')],
              f'{st} {jf} · status={jbody(bd2).get("favs")}')
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'server.py'), 'want': True})
        check('favs_a_file_is_not_a_folder', st == 400 and jbody(bd).get('error') == 'not a directory'
              and jbody(bd).get('favs') == [str(box / 'fava')], f'{st} {jbody(bd)}')
        st, _, bd, _ = post(port, '/api/favs', {'path': 'fava', 'want': True})
        check('favs_relative_refused', st == 400 and jbody(bd).get('error') == 'absolute path required',
              f'{st} {jbody(bd)}')     # it would resolve against the SERVER's cwd
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box) + '/fa\tva', 'want': True})
        check('favs_control_chars_refused', st == 400 and jbody(bd).get('error') == 'invalid path',
              f'{st} {jbody(bd)}')     # it lands in a JSON file a human reads
        st, _, bd, _ = post(port, '/api/favs', {'path': '/' + 'x' * 5000, 'want': True})
        check('favs_path_size_refused', st == 400 and jbody(bd).get('error') == 'invalid path',
              f'{st} len={len("/" + "x" * 5000)}')
        st, _, bd, _ = get(port, '/api/favs')
        check('favs_have_no_get_route', st == 404, f'{st} — the list rides /api/status, never a route of its own')
        # the cap, and the ordering the client is allowed to assume
        many = [f'fav{i:03d}' for i in range(80)]
        for nm in many:
            (box / nm).mkdir(exist_ok=True)
        last = None
        for nm in many:
            last = post(port, '/api/favs', {'path': str(box / nm), 'want': True})
        cfg_now = json.loads((box / 'config.json').read_text())
        capj = jbody(last[2])
        check('favs_cap_holds', last[0] == 400 and capj.get('error') == 'too many favourites'
              and len(cfg_now.get('favs') or []) == 64,
              f'{last[0]} {capj.get("error")!r} · in the answer={len(capj.get("favs") or [])} '
              f'on disk={len(cfg_now.get("favs") or [])} (asked for {len(many) + 1} in total)')
        check('favs_sorted_deduped', cfg_now['favs'] == sorted(set(cfg_now['favs']), key=lambda p: p.lower()),
              f'{len(cfg_now["favs"])} items, ordem e dedup lidos do disco')
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'fava'), 'want': False})
        check('favs_remove_leaves_the_folder', st == 200 and str(box / 'fava') not in jbody(bd).get('favs', [])
              and (box / 'fava').is_dir(),
              f'{st} restam={len(jbody(bd).get("favs") or [])} · a pasta continua em disco='
              f'{(box / "fava").is_dir()} — un-starring may never delete')
        # a star may stop being earnable, it must never become un-removable: the row of
        # a folder that is gone is the only door that clears it on a phone
        (box / 'gonef').mkdir(exist_ok=True)
        post(port, '/api/favs', {'path': str(box / 'gonef'), 'want': True})
        os.rmdir(box / 'gonef')
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'gonef'), 'want': False})
        check('favs_remove_needs_no_folder', st == 200
              and str(box / 'gonef') not in (jbody(bd).get('favs') or [])
              and 'too many' not in str(jbody(bd)),
              f'{st} {list(jbody(bd))} restam={len(jbody(bd).get("favs") or [])}')
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'gonef'), 'want': True})
        check('favs_gone_cannot_be_re_earned', st == 400 and jbody(bd).get('error') == 'not a directory',
              f'{st} {jbody(bd)}')
        # The hazard the code names: the write is read-modify-write from the FILE, never
        # from the in-memory CONFIG (which was normalized at boot and knows nothing of
        # what a human typed since). Two halves of that claim: only the favs key moves,
        # and an edit made WHILE THE SERVER WAS RUNNING survives it.
        cfg_mid = json.loads((box / 'config.json').read_text())
        cfg_mid['human_key'] = 'escrito a mao enquanto o servidor corria'
        cfg_mid['push']['ttl'] = 777
        (box / 'config.json').write_text(json.dumps(cfg_mid, indent=2))
        # the WRITE that proves it is a removal: it needs no room under the cap, so the
        # check cannot fall over on another check's list length (a cascade prints nothing
        # useful: it did here, once)
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'fava'), 'want': False})
        after_cfg = json.loads((box / 'config.json').read_text())
        before_keys = {k: v for k, v in cfg_mid.items() if k != 'favs'}
        after_keys = {k: v for k, v in after_cfg.items() if k != 'favs'}
        check('favs_write_keeps_a_hand_edit_made_while_running',
              after_keys == before_keys and str(box / 'fava') not in (after_cfg.get('favs') or []),
              f'human_key sobreviveu={after_keys.get("human_key")!r} · push.ttl='
              f'{after_keys.get("push", {}).get("ttl")} · outras chaves antes={sorted(before_keys)} '
              f'depois={sorted(after_keys)}')
        # a hand edit is a first-class way to change the list (that is WHY the store is a
        # config key and not an opaque blob): the cache is keyed on the file's mtime
        cfg_hand = dict(cfg_now)
        cfg_hand['favs'] = [str(box / 'outside'), str(box / 'fava')]
        (box / 'config.json').write_text(json.dumps(cfg_hand, indent=2))
        st, _, bd, _ = get(port, '/api/status')
        check('favs_hand_edit_is_read', jbody(bd).get('favs') == [str(box / 'fava'), str(box / 'outside')],
              f'{jbody(bd).get("favs")} — the reader editing config.json by hand must be seen')
        # and the other half of the same honesty: a config we cannot parse is NOT rebuilt
        # from memory. The human fixes the file; we refuse and say so.
        broken = '{ "host": "127.0.0.1", "port": '
        (box / 'config.json').write_text(broken)
        st, _, bd, _ = post(port, '/api/favs', {'path': str(box / 'fava'), 'want': True})
        check('favs_broken_config_not_rewritten', st == 500
              and jbody(bd).get('error') == 'could not write config'
              and (box / 'config.json').read_text() == broken,
              f'{st} {jbody(bd)}')
        st, _, bd, _ = get(port, '/api/status')
        check('favs_broken_config_says_empty_not_crash', jbody(bd).get('favs') == [] and jbody(bd).get('running') is not None,
              f'{jbody(bd).get("favs")}')
        (box / 'config.json').write_text(json.dumps(cfg_now, indent=2))   # the rest of the run

        # -- the session list, and the preview cache that makes it cheap ---------
        # cost FIRST, while the cache is cold: the heavy file has no preview to
        # find, so the first request parses ~4 MB and the repeat must not.
        t0 = time.time(); st, _, bd, _ = get(port, '/api/sessions?cwd=/inside')
        cold = (time.time() - t0) * 1000
        t0 = time.time(); st2, _, bd2, _ = get(port, '/api/sessions?cwd=/inside')
        warm = (time.time() - t0) * 1000
        check('sessions_repeat_is_not_a_reread', warm < cold / 2 and st == 200 and st2 == 200,
              f'frio {cold:.1f} ms · quente {warm:.1f} ms')
        j = jbody(bd)
        rows = {r['path'].split('/')[-1]: r for r in j.get('sessions', [])}
        check('sessions_preview_works', st == 200
              and rows.get('preview.jsonl', {}).get('firstMessage') == 'primeiro pedido do utilizador'
              and rows.get('preview.jsonl', {}).get('name') == 'nome da sessao'
              and rows.get('preview.jsonl', {}).get('id') == 'sess-preview',
              f'{st} {json.dumps(rows.get("preview.jsonl", {}))[:110]}')
        check('sessions_skips_unopenable', st == 200 and 'adir.jsonl' not in rows
              and 'notsession.txt' not in rows and 'preview.jsonl' in rows,
              f'{len(rows)} linhas: {sorted(rows)}')
        pv = (box / 'sessions' / '--inside--' / 'preview.jsonl')
        stam, before = pv.stat(), pv.read_text()
        # bytes change, the key does NOT — same length (asserted, because the whole
        # claim is about the key not moving) and mtime put back by hand
        # same byte count by construction: one character changed, nothing added.
        # (an earlier version of this probe used a different word and silently shrank
        # the file by a byte, which moved the key and made the fresh read correct.)
        after = before.replace('primeiro pedido do utilizador', 'Primeiro pedido do utilizador')
        pv.write_text(after)
        os.utime(pv, ns=(stam.st_atime_ns, stam.st_mtime_ns))
        st3, _, bd3, _ = get(port, '/api/sessions?cwd=/inside')
        r2 = {r['path'].split('/')[-1]: r for r in jbody(bd3).get('sessions', [])}.get('preview.jsonl', {})
        check('sessions_cache_holds_when_bytes_dont_move',
              len(after) == len(before) and pv.stat().st_size == stam.st_size
              and r2.get('firstMessage') == 'primeiro pedido do utilizador',
              f'{len(before)}→{len(after)} bytes, tam no disco {pv.stat().st_size}, '
              f'devolvido {r2.get("firstMessage")!r}')
        # the other half: an APPEND that supplies what the scan is still looking for
        # must show up. (preview.jsonl already has a name, and the scan stops once it
        # has a preview AND a name — so appending a rename there proves nothing. This
        # fixture has no name at all, which is also the branch that skims megabytes
        # of message lines as raw text instead of parsing them.)
        rn = box / 'sessions' / '--inside--' / 'rename_me.jsonl'
        st4, _, bd4, _ = get(port, '/api/sessions?cwd=/inside')
        r4 = {r['path'].split('/')[-1]: r for r in jbody(bd4).get('sessions', [])}.get('rename_me.jsonl', {})
        check('sessions_rename_pending_before', r4.get('name') is None
              and r4.get('firstMessage') == 'pedindo para renomear', f'{json.dumps(r4)[:110]}')
        with open(rn, 'a', encoding='utf-8') as fh:
            fh.write(json.dumps({'type': 'session_info', 'name': 'renomeada'}) + '\n')
        st5, _, bd5, _ = get(port, '/api/sessions?cwd=/inside')
        r5 = {r['path'].split('/')[-1]: r for r in jbody(bd5).get('sessions', [])}.get('rename_me.jsonl', {})
        check('sessions_cache_follows_an_append', r5.get('name') == 'renomeada',
              f'devolvido: {r5.get("name")!r}')

        # -- the beat instrument: /api/status answers with the gap per window
        post(port, '/api/beat', {'c': 'probe-window', 'lang': 'pt'})
        st, _, bd, _ = get(port, '/api/status')
        j = jbody(bd)
        check('beat_instrument_visible', st == 200 and j.get('beatAge') is not None
              and 'probe-window' in (j.get('beats') or {}) and j.get('lang') == 'pt',
              f'beatAge={j.get("beatAge")} beats={j.get("beats")} lang={j.get("lang")}')

        # -- the probe's own hygiene: the REAL push store and the REAL config were not touched
        real_after = real_push.read_bytes() if real_push.is_file() else None
        check('probe_harmless', real_after == real_push_before,
              f'{real_push} before={len(real_push_before or b"")} after={len(real_after or b"")}')
        real_cfg_after = real_cfg.read_bytes() if real_cfg.is_file() else None
        check('favs_never_touch_the_real_config', real_cfg_after == real_cfg_before,
              f'{real_cfg} before={len(real_cfg_before or b"")} after={len(real_cfg_after or b"")}'
              ' — the favourites store is a key of config.json next to server.py')

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()                 # only OUR sandbox child, never a pkill (AGENTS)
        if keep:
            print(f'sandbox kept: {box}')
        else:
            shutil.rmtree(box, ignore_errors=True)

    print(f'\n{COUNT} checks, {len(FAILURES)} failed'
          + (f' — {", ".join(FAILURES)}' if FAILURES else ''))
    return 1 if FAILURES else 0


if __name__ == '__main__':
    for s in (signal.SIGINT, signal.SIGTERM):
        signal.signal(s, lambda *_: sys.exit(1))
    sys.exit(main())

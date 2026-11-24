#!/usr/bin/env python3
"""Checks the bridge's LiveFold — the message pi is STILL writing, folded from the
delta wire so a page opened mid-answer can show what the reader was already watching
(`get_messages` has no such message until message_end, and a new SSE link gets no
ring replay on purpose).

Two layers, because the two halves fail differently:
  * the fold OBJECT, fed pi's documented events (unit: cap, the authoritative
    *_end content replacing the buffer, a reused contentIndex, the tool blocks it
    records but never replays);
  * the ROUTE over a real server.py with a stub pi (wiring: /api/live_turn during
    a turn, empty after message_end, empty when no turn is open).

Run: python3 tools/live_fold.py [porta]
Stdlib only, like server.py.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.dont_write_bytecode = True   # importing server.py must not leave a __pycache__
                                # in the repo (there is no .gitignore here)

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
import server as srv            # noqa: E402  (importing is what the unit half tests)

fails = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        fails.append(msg)


def unit():
    print("o objeto (alimentado com os eventos documentados do pi)")
    f = srv.LiveFold()
    f.start({"role": "assistant", "timestamp": 1234})
    f.update({"type": "text_start", "contentIndex": 0})
    for d in ("já ", "dizia ", "qualquer coisa"):
        f.update({"type": "text_delta", "contentIndex": 0, "delta": d})
    f.update({"type": "thinking_start", "contentIndex": 1})
    f.update({"type": "thinking_delta", "contentIndex": 1, "delta": "a pensar "})
    f.update({"type": "thinking_end", "contentIndex": 1, "content": "a pensar NÍTELO"})
    f.update({"type": "toolcall_start", "contentIndex": 2, "id": "t1", "toolName": "bash"})
    f.update({"type": "toolcall_delta", "contentIndex": 2, "delta": '{"command":'})
    f.update({"type": "text_start", "contentIndex": 3})
    f.update({"type": "text_delta", "contentIndex": 3, "delta": "e continuava"})
    snap = f.snapshot()
    kinds = [(p["idx"], p["kind"], p["text"], p["ended"]) for p in snap["parts"]]
    check(kinds == [(0, "text", "já dizia qualquer coisa", False),
                    (1, "thinking", "a pensar NÍTELO", True),
                    (3, "text", "e continuava", False)],
          f"ordem e conteúdo do fold: {kinds}")
    check(snap["startedAt"] == 1234, f"início real do message_start: {snap['startedAt']}")
    check(snap["hasTools"] is True, "as tools são REGISTRADAS (a máquina dos ids é que as reanexa)")
    check(snap["truncated"] is False, "sem corte: nada dizendo")
    # the *_end content is authoritative: it REPLACES what was buffered
    f2 = srv.LiveFold()
    f2.start({"role": "assistant", "timestamp": 1})
    f2.update({"type": "text_delta", "contentIndex": 0, "delta": "mitade "})
    f2.update({"type": "text_delta", "contentIndex": 0, "delta": "errada"})
    f2.update({"type": "text_end", "contentIndex": 0, "content": "conteúdo autoritativo"})
    check(f2.snapshot()["parts"][0]["text"] == "conteúdo autoritativo",
          "text_end manda o conteúdo autoritativo, não a soma dos deltas")
    # a cap that says so, never one that quietly eats the text
    f3 = srv.LiveFold()
    f3.start({"role": "assistant", "timestamp": 1})
    f3.update({"type": "text_delta", "contentIndex": 0, "delta": "x" * (srv.LiveFold.LIVE_MAX + 500)})
    s3 = f3.snapshot()
    check(len(s3["parts"][0]["text"]) == srv.LiveFold.LIVE_MAX and s3["truncated"] is True,
          f"tecto de {srv.LiveFold.LIVE_MAX} caracteres com truncated=true "
          f"(tem {len(s3['parts'][0]['text'])}, truncated={s3['truncated']})")
    f4 = srv.LiveFold()
    f4.start({"role": "assistant", "timestamp": 1})
    f4.update({"type": "text_delta", "contentIndex": 0, "delta": "abc"})
    f4.reset()
    check(f4.snapshot()["parts"] == [] and f4.started_at == 0, "message_end limpa: o ficheiro já tem a mensagem")


def route(port):
    print("a rota, com um server.py a sério e um pi de brinquedo")
    box = tempfile.mkdtemp(prefix="webpi_fold_")
    stub = os.path.join(box, "pi_stub.py")
    # the stub is driven by a file: the test writes "go" when it wants the turn to end
    os.chmod(box, 0o755)
    open(stub, "w", encoding="utf-8").write('''#!/usr/bin/env python3
import json, sys, time, os
out = sys.stdout
def w(o):
    out.write(json.dumps(o) + "\\n"); out.flush()
w({"type": "agent_start"})
w({"type": "message_start", "message": {"role": "assistant", "content": [], "timestamp": int(time.time()*1000)}})
w({"type": "message_update", "assistantMessageEvent": {"type": "text_start", "contentIndex": 0}})
for d in ["já dizia ", "qualquer coisa ", "em curso"]:
    w({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": d}})
    time.sleep(0.2)
if True:
    w({"type": "message_update", "assistantMessageEvent": {"type": "thinking_start", "contentIndex": 1}})
    w({"type": "message_update", "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 1, "delta": "a pensar em voz alta "}})
    w({"type": "message_update", "assistantMessageEvent": {"type": "thinking_end", "contentIndex": 1, "content": "a pensar em voz alta"}})
    w({"type": "message_update", "assistantMessageEvent": {"type": "text_start", "contentIndex": 2}})
    w({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "contentIndex": 2, "delta": "e continuava "}})
    time.sleep(0.2)
flag = os.environ.get("FOLD_FLAG", "")
for _ in range(120):
    if flag and os.path.exists(flag): break
    time.sleep(0.1)
w({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "já dizia qualquer coisa em curso"}, {"type": "thinking", "thinking": "a pensar em voz alta"}, {"type": "text", "text": "e continuava "}]}})
w({"type": "agent_settled"})
while True: time.sleep(1)
''')
    os.chmod(stub, 0o755)
    flag = os.path.join(box, "go")
    # the sandbox pattern the uitest scenarios use: server.py + static/ copied next to a
    # config.json of our own — the repo's config.json points at the REAL pi, and a second
    # server there would either fail to bind or drive a real session
    shutil.copy(os.path.join(ROOT, "server.py"), box)
    shutil.copytree(os.path.join(ROOT, "static"), os.path.join(box, "static"))
    cfg = {"pi_bin": stub, "port": port, "host": "127.0.0.1", "push": {"enabled": False}}
    json.dump(cfg, open(os.path.join(box, "config.json"), "w"))
    env = dict(os.environ, FOLD_FLAG=flag, PYTHONUNBUFFERED="1")
    proc = subprocess.Popen([sys.executable, os.path.join(box, "server.py")],   # absolute path: AGENTS
                            cwd=box, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True)
    try:
        base = f"http://127.0.0.1:{port}"
        for _ in range(60):
            try:
                json.loads(urllib.request.urlopen(base + "/api/status", timeout=1).read())
                break
            except Exception:
                time.sleep(0.2)
        # the bridge starts pi when the page asks, exactly like the app: no launch,
        # no turn, and a fold that correctly reports nothing
        req = urllib.request.Request(base + "/api/launch",
                                     data=json.dumps({"cwd": box}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        try:
            launched = json.loads(urllib.request.urlopen(req, timeout=5).read())
        except urllib.error.HTTPError as exc:
            launched = json.loads(exc.read().decode() or "{}")
        check(launched.get("ok") is True, f"launch: {json.dumps(launched)[:160]}")
        mid = None
        # poll until the WHOLE streamed text is folded: the deltas arrive 0.2s apart, and
        # breaking at the first part would only ever see the first word (that is what made
        # this step red while the route was answering perfectly)
        for _ in range(40):
            mid = json.loads(urllib.request.urlopen(base + "/api/live_turn", timeout=2).read())
            if mid.get("parts") and len(mid["parts"]) == 3:
                break
            time.sleep(0.2)
        # the KEYS the page reads (idx/kind/text/ended), in pi's order: this is where the
        # server half and the client half meet, so the shape is asserted, not assumed
        shape = [(p["idx"], p["kind"], p["text"], p["ended"]) for p in (mid or {}).get("parts", [])]
        check(mid and mid.get("open") is True
              and shape == [(0, "text", "já dizia qualquer coisa em curso", False),
                            (1, "thinking", "a pensar em voz alta", True),
                            (2, "text", "e continuava ", False)]
              and mid["startedAt"] is not None,
              f"durante a resposta: {json.dumps(mid, ensure_ascii=False)[:160]}")
        after = None
        open(flag, "w").write("go")
        for _ in range(60):
            after = json.loads(urllib.request.urlopen(base + "/api/live_turn", timeout=2).read())
            if not after.get("parts"):
                break
            time.sleep(0.2)
        check(after is not None and after.get("parts") == [] and after.get("open") is False,
              f"depois de message_end/settled: {json.dumps(after, ensure_ascii=False)[:120]} "
              "(o histórico é a verdade, nunca um fold velho)")
    finally:
        proc.kill()
        time.sleep(0.3)
        raw = proc.stdout.read() if proc.stdout else ""
        for ln in raw.splitlines():
            if "Traceback" in ln or "Error" in ln:
                print("  servidor:", ln)
    return raw


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8791
    unit()
    route(port)
    print("PROBLEM — " + " / ".join(fails) if fails else "OK — o fold dobrou, a rota serviu, message_end limpou")
    sys.exit(1 if fails else 0)

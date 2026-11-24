#!/usr/bin/env python3
"""Send one payload-less push to every stored endpoint, through the shipped
sender — for the moment you are standing in front of the phone waiting for a
banner and want to know whether the problem is the send, the endpoint or the
phone. No argument, no fake token: it uses exactly what the server uses.

    python3 tools/push_probe.py

Empty store means nobody subscribed yet: open the app once (the push row posts
this browser's endpoint on load), then run this.
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server  # noqa: E402

hub = server.PUSH
if not hub.usable:
    print(f"push indisponível: {hub.status()['state']} "
          "(config.json 'push' + tools/make_vapid.py)")
    sys.exit(1)

print(f"{hub.count()} endpoint(s) guardado(s); a enviar…")
hub.send_async("manual")
for _ in range(40):
    time.sleep(0.5)
    if hub.last:
        print(hub.last[1])
        sys.exit(0 if "sent" in hub.last[1] else 1)
print("sem resposta do envio (timeout) — olha webpi.log")
sys.exit(1)

#!/usr/bin/env python3
"""A pi stand-in that SETTLES, so the bridge's push trigger has something to
trigger on (pi_idle never answers a prompt, so agent_settled never happens).

It replies to every command and, for a prompt, emits the two turn events a real
pi would: agent_start, then agent_settled. Nothing else — it must stay boring.
Used only by tools/uitest.mjs --scenario push.
"""
import json
import sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        cmd = json.loads(line)
    except ValueError:
        continue
    if cmd.get("type") == "prompt":
        print(json.dumps({"type": "agent_start"}), flush=True)
        print(json.dumps({"type": "agent_settled"}), flush=True)
    print(json.dumps({"type": "response", "id": cmd.get("id"),
                      "success": True, "data": {}}), flush=True)

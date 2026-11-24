#!/usr/bin/env python3
"""A near-mute `pi --mode rpc`: reads stdin, answers only get_messages.

tools/uitest.mjs drives the browser's own event handler (handlePiEvent) with
synthetic events, so a real model is not needed — and a chatty stand-in would
fight the harness for the scroll position. But total silence is not free: the
page's boot sessionReady sends a get_messages, and an unanswered command arms
postCommand's timeout -> one retry -> sessionReady's deliberate reload about
30s later — a bomb that lands wherever the suite happens to be at the time.
One honest empty answer defuses it; everything else stays mute.
"""
import json
import sys

for line in sys.stdin:
    try:
        cmd = json.loads(line)
    except ValueError:
        continue
    if cmd.get("type") == "get_messages":
        print(json.dumps({"type": "response", "id": cmd.get("id"),
                          "success": True, "data": {"messages": []}}), flush=True)

#!/bin/sh
# tools/check.sh — the verification budget of AGENTS.md, as one command.
#
# Pick the class of your change; the script runs the cheapest gate that can actually
# see the damage. A scenario is a probe, not a ritual: if the diff is words, colours
# or one size token, NO browser is opened — that is a legitimate verification, not a
# shortcut (AGENTS.md, "Verification budget").
#
#   tools/check.sh words                strings, tooltips, colours, one size token
#   tools/check.sh area <scenario>|<a+b>  one region's layout/gestures (nav, side, …)
#   tools/check.sh behaviour            events, rendering, scroll pins, live turn  (core)
#   tools/check.sh server               server.py / protocol / security (syntax + what you name)
#   tools/check.sh global               a page-global or shared machinery  (all 24)
#
# Nothing here restarts anything: restarting server.py kills the pi this session runs
# inside (AGENTS.md, "never kill pi blindly").

set -e
cd "$(dirname "$0")/.."

syntax() {
  node -e "new Function(require('fs').readFileSync('static/app.js','utf8'))" \
    && echo "  app.js: syntax ok"
  if [ -f tools/uitest.mjs ]; then node --check tools/uitest.mjs && echo "  uitest.mjs: syntax ok"; fi
  python3 -m py_compile server.py && echo "  server.py: compiles"
  python3 tools/vendorcheck.py
}

# the class and the scenario name come first; everything after them is handed to the
# harness, so --port / --keep / --shots still work through this wrapper
CLASS="${1:-words}"
NAME="${2:-}"
if [ $# -gt 0 ]; then shift; fi
if [ $# -gt 0 ]; then shift; fi
EXTRA="$*"

case "$CLASS" in
  words)
    echo "class: words/tooltips/colours/one number — no browser is opened"
    syntax
    node tools/check_i18n.mjs
    echo "then: refresh the page and LOOK at it (the app is local; the eye is the guard here)"
    ;;
  area)
    if [ -z "$NAME" ]; then
      echo "usage: tools/check.sh area <scenario>[+<scenario>]  (the names are the lists in AGENTS.md)"
      exit 1
    fi
    echo "class: one region's geometry/gestures — one run, the one whose region is in the diff"
    syntax
    node tools/uitest.mjs --scenario "$NAME" $EXTRA
    ;;
  behaviour)
    echo "class: behaviour (pi events, rendering, pins, live turn) — the core tier"
    syntax
    node tools/uitest.mjs --scenario core $EXTRA
    ;;
  server)
    echo "class: server.py / protocol / security"
    syntax
    echo "  no restart here: it would kill this pi. Do it deliberately, telling the user."
    # the confinement guards, over a sandbox server.py: no browser, ~10s, and it
    # kills only the child it started (tools/servercheck.py)
    python3 tools/servercheck.py
    if [ -n "$NAME" ]; then node tools/uitest.mjs --scenario "$NAME" $EXTRA; fi
    echo "  push path: python3 tools/pushcheck.py   ·   the fold: python3 tools/live_fold.py"
    ;;
  global)
    echo "class: a page-global or shared machinery — the whole suite (~4 min)"
    syntax
    node tools/uitest.mjs --scenario all $EXTRA
    ;;
  *)
    sed -n '3,20p' "$0"
    exit 1
    ;;
esac

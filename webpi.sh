#!/usr/bin/env bash
# webpi service manager: ./webpi.sh start|stop|restart|status
#
# Safety rules (do not weaken):
#  - kill ONLY our own pidfile process, or processes running «server.py» whose
#    cwd is EXACTLY this folder. A webpi session often runs INSIDE pi itself:
#    a blind pkill would kill the very agent editing this repo.
#  - start uses setsid+nohup so nothing here dies when the SSH session closes.
cd "$(dirname "$0")"
PWD_=$(pwd -P)
PIDFILE=webpi.pid
LOG=webpi.log
PY=${PYTHON:-python3}

rotate_log() {   # apache-style, at start only (the running server owns the fd)
    local MAX=$((256 * 1024))
    if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt "$MAX" ]; then
        mkdir -p old_logs
        gzip -c "$LOG" > "old_logs/webpi-$(date +%Y%m%d-%H%M%S).log.gz"
        : > "$LOG"
        ls -1t old_logs/webpi-*.log.gz 2>/dev/null | tail -n +11 | xargs -r rm -f --
        echo "webpi.log rotated → old_logs/ ($(du -h old_logs | cut -f1) kept)"
    fi
}

kill_if_mine() {  # pid
    local p=$1
    [ "$p" = "$$" ] && return
    [ "$p" = "$PPID" ] && return
    local comm=$(ps -o comm= -p $p 2>/dev/null)
    case "$comm" in python*|pypy*) : ;; *) return ;; esac
    local cwd=$(readlink /proc/$p/cwd 2>/dev/null)
    if [ "$cwd" = "$PWD_" ]; then
        kill "$p" 2>/dev/null && stopped=1
    fi
}

do_stop() {
    stopped=0
    if [ -f "$PIDFILE" ]; then
        PID=$(cat "$PIDFILE")
        kill -0 "$PID" 2>/dev/null && kill_if_mine "$PID"
        rm -f "$PIDFILE"
    fi
    # backstop: instances started without this script (python or python3)
    for p in $(pgrep -f 'serv[e]r\.py' 2>/dev/null); do
        kill_if_mine "$p"
    done
    sleep 0.5
    for p in $(pgrep -f 'serv[e]r\.py' 2>/dev/null); do
        comm=$(ps -o comm= -p $p 2>/dev/null)
        cwd=$(readlink /proc/$p/cwd 2>/dev/null)
        case "$comm" in python*|pypy*) [ "$cwd" = "$PWD_" ] && kill -9 "$p" 2>/dev/null ;; esac
    done
    if [ "$stopped" = 1 ]; then echo "webpi stopped."; else echo "webpi was already stopped."; fi
    return 0
}

do_start() {
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
        echo "webpi already running (pid $(cat "$PIDFILE")). Use ./webpi.sh stop first."
        return 1
    fi
    rotate_log
    setsid nohup "$PY" server.py >> "$LOG" 2>&1 < /dev/null &
    sleep 1.2
    PID=""
    for p in $(pgrep -f '^(python3?|pypy3?) server\.py$' 2>/dev/null || pgrep -f 'server\.py'); do
        cwd=$(readlink /proc/$p/cwd 2>/dev/null)
        [ "$cwd" = "$PWD_" ] && PID=$p && break
    done
    if [ -z "$PID" ]; then
        echo "start failed — last lines of $LOG:"
        tail -5 "$LOG"
        return 1
    fi
    echo "$PID" > "$PIDFILE"
    URL=$( "$PY" -c "import json;c=json.load(open('config.json'));print('http://%s:%s'%(c['host'],c['port']))" 2>/dev/null \
        || echo "http://127.0.0.1:8730")
    echo "webpi started (pid $PID) — $URL"
    echo "log: $PWD/$LOG · stop: ./webpi.sh stop"
}

do_status() {
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
        echo "webpi running (pid $(cat "$PIDFILE"))"
    else
        # pidfile may be stale/missing — ask the kernel, not the file
        found=0
        for p in $(pgrep -f 'serv[e]r\.py' 2>/dev/null); do
            comm=$(ps -o comm= -p $p 2>/dev/null)
            cwd=$(readlink /proc/$p/cwd 2>/dev/null)
            case "$comm" in python*|pypy*) [ "$cwd" = "$PWD_" ] && found=$p ;; esac
        done
        if [ "$found" != 0 ]; then echo "webpi running (pid $found, no pidfile)"; else echo "webpi stopped."; fi
    fi
}

do_run() {   # foreground: for systemd (Type=simple) — logs go to the journal
    exec "$PY" server.py
}

case "$1" in
    run)     do_run ;;
    start)   do_start ;;
    stop)    do_stop ;;
    restart) do_stop; sleep 0.3; do_start ;;
    status)  do_status ;;
    *) echo "usage: $0 {run|start|stop|restart|status}"; exit 2 ;;
esac

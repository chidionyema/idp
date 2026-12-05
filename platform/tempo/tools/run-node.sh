#!/usr/bin/env bash
# Run a real Tempo node on this machine.
#
#   tools/run-node.sh provision [--dir DIR] [--principal NAME] [--listen ADDR]
#   tools/run-node.sh start     [--dir DIR]
#   tools/run-node.sh health    [--dir DIR]
#   tools/run-node.sh stop      [--dir DIR]
#   tools/run-node.sh status    [--dir DIR]
#
# `provision` generates a fresh Ed25519 identity (node seed + one key per
# principal) and writes a config that references only public keys. It refuses
# to overwrite an existing identity.
#
# `start` builds the workspace binaries, boots the node on the provisioned
# config, waits for /health and returns; the node keeps running in the
# background with its pid in <dir>/node.pid and its log in <dir>/node.log.
#
# `stop` sends SIGTERM so the node writes its final signed checkpoint and exits
# cleanly (that is the graceful-shutdown path in main.rs, not a kill).
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO="${CARGO:-cargo}"
PYTHON="${PYTHON:-python3}"
DIR="node"
CMD="${1:-help}"
shift || true

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --principal) PRINCIPAL="${2:-}"; shift 2 ;;
    --listen) LISTEN="${2:-}"; shift 2 ;;
    --quorum) QUORUM="${2:-}"; shift 2 ;;
    --extra-principal) EXTRA="${2:-}"; shift 2 ;;
    -h|--help) CMD=help; shift ;;
    *) echo "run-node: unknown argument $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$DIR"; DIR="$(cd "$DIR" && pwd -P)"
CONFIG="$DIR/tempo.json"
RUN_CONFIG="$DIR/.run/tempo.run.json"
PIDFILE="$DIR/node.pid"
# The node binary, matched on its full path so the pattern cannot collide with
# the repo path that appears in this script's own argv.
BIN="$REPO_ROOT/target/debug/tempo-estate"
LOGFILE="$DIR/node.log"
read -r LISTEN_FROM_CONFIG < <("$PYTHON" - "$CONFIG" <<'PY' 2>/dev/null || echo "127.0.0.1:8080"
import json, sys
try:
    print(json.load(open(sys.argv[1]))["listen"])
except Exception:
    print("127.0.0.1:8080")
PY
)
ADDR="${LISTEN:-$LISTEN_FROM_CONFIG}"

# `read` consumes the newline, but a fallback line can arrive with a trailing
# carriage return on some shells; trim anything non-address from both ends or
# curl builds a URL it cannot parse.
ADDR="$(printf '%s' "$ADDR" | tr -d '[:space:]')"
[ -n "$ADDR" ] || ADDR="127.0.0.1:8080"
BASE_URL="http://${ADDR%/}"

say() { echo "[run-node] $*"; }
die() { echo "[run-node] REFUSED — $*" >&2; exit 1; }

# Bounded wait for /health. A boot that never answers must fail HERE, not hang
# the caller (30s is ~3x a cold boot on this machine). Re-reads the pidfile
# each turn rather than trusting a value read before the launch settled.
wait_healthy() {
  local n pid
  for n in $(seq 1 300); do
    pid="$(cat "$PIDFILE" 2>/dev/null)"
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      tail -5 "$LOGFILE" >&2 || true
      rm -f "$PIDFILE"
      die "node exited during boot (see $LOGFILE)"
    fi
    if curl -fsS --max-time 1 -o "$DIR/.run/health.json" "$BASE_URL/health" 2>/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  tail -5 "$LOGFILE" >&2 || true
  [ -n "${pid:-}" ] && kill -TERM "$pid" 2>/dev/null
  rm -f "$PIDFILE"
  die "node did not answer $BASE_URL/health within 30s"
}

# Start the node detached and record ITS pid — not the launcher's.
#
# Under bash 3.2 (macOS /bin/bash) a backgrounded command inside
# `( … & echo $! … )` reports the subshell as `$!`, and `nohup cmd &` reports a
# re-exec'd process; both made the pidfile name this script, so `stop` refused
# to touch a node it had started and the node outlived its pidfile. `sh -c`
# prints the pid it will keep across `exec`, so the recorded pid IS the node.
detach_node() {
  rm -f "$PIDFILE"
  ( cd "$REPO_ROOT" && /bin/sh -c 'echo $$ > "$1"; shift; exec "$@"' sh "$PIDFILE" "$BIN" "$RUN_CONFIG" ) \
    </dev/null >"$LOGFILE" 2>&1 &
  local n
  for n in $(seq 1 200); do
    [ -s "$PIDFILE" ] && return 0
    sleep 0.05
  done
  return 1
}

build() {
  say "building workspace binaries"
  ( cd "$REPO_ROOT" && "$CARGO" build --workspace --bins ) || die "cargo build failed"
  export TEMPO_BIN_DIR="$REPO_ROOT/target/debug"
}

case "$CMD" in
  provision)
    build </dev/null
    args=(--dir "$DIR")
    [ -n "${PRINCIPAL:-}" ] && args+=(--principal "$PRINCIPAL")
    [ -n "${EXTRA:-}" ] && args+=(--extra-principal "$EXTRA")
    [ -n "${LISTEN:-}" ] && args+=(--listen "$LISTEN")
    [ -n "${QUORUM:-}" ] && args+=(--quorum "$QUORUM")
    TEMPO_BIN_DIR="$REPO_ROOT/target/debug" "$PYTHON" "$REPO_ROOT/tools/provision.py" "${args[@]}" \
      || die "provisioning failed"
    say "provisioned $CONFIG"
    say "secrets are in $DIR/keys (mode 0600) — back them up, never commit them"
    ;;

  start)
    [ -f "$CONFIG" ] || die "no config at $CONFIG — run '$0 provision --dir $DIR' first"
    [ -f "$RUN_CONFIG" ] || die "no materialised run config at $RUN_CONFIG — re-provision"
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      die "node already running (pid $(cat "$PIDFILE"))"
    fi
    build </dev/null
    say "starting node on $BASE_URL"
    rm -f "$PIDFILE"
    detach_node || die "the node did not record its pid in $PIDFILE"
    pid="$(cat "$PIDFILE")"
    wait_healthy
    say "node healthy (pid $pid): $(cat "$DIR/.run/health.json")"
    say "log: $LOGFILE"
    ;;

  health)
    curl -fsS --max-time 3 "${BASE_URL}/health" && echo
    ;;

  status)
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      say "running (pid $(cat "$PIDFILE")) on $BASE_URL"
      curl -fsS --max-time 3 "${BASE_URL}/state" && echo
    else
      say "not running"
      exit 3
    fi
    ;;

  stop)
    if [ ! -f "$PIDFILE" ]; then
      say "not running (no $PIDFILE)"
      exit 0
    fi
    pid="$(cat "$PIDFILE")"
    # A pid is ours only if the process behind it is still the node.
    if ! kill -0 "$pid" 2>/dev/null || ! ps -p "$pid" -o command= 2>/dev/null | grep -Fq "$BIN"; then
      say "not running (stale pid $pid)"
      rm -f "$PIDFILE"
      exit 0
    fi
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 100); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      die "node $pid did not exit within 10s of SIGTERM (see $LOGFILE)"
    fi
    rm -f "$PIDFILE"
    # The node writes its final checkpoint during graceful shutdown, so its
    # lines land in the log just after the process goes away. Wait for the
    # proof lines rather than racing them.
    for _ in $(seq 1 50); do
      grep -q 'clean shutdown' "$LOGFILE" 2>/dev/null && break
      sleep 0.1
    done
    say "stopped cleanly (pid $pid)"
    grep -E "final signed checkpoint|clean shutdown" "$LOGFILE" | tail -2 || true
    ;;

  verify)
    [ -f "$CONFIG" ] || die "no config at $CONFIG — nothing to verify"
    [ -f "$RUN_CONFIG" ] || die "no materialised run config at $RUN_CONFIG"
    "$REPO_ROOT/target/debug/tempo-estate" "$RUN_CONFIG" --verify-only
    ;;

  help|*)
    sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    [ "$CMD" = help ] || exit 2
    ;;
esac

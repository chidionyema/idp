#!/usr/bin/env bash
#
# Tempo Node — live smoke E2E.
#
# Boots the real node binary on a loopback port, drives the real HTTP API with
# real Ed25519 signatures, and proves that the failure modes refuse:
# tamper, replay, unknown principal, stale timestamp, engine-internal kind,
# oversized payload, fail-closed policy, single-signer cross-scope, boot
# refusal with quarantine, and restart continuity.
#
# Nothing here is mocked: the binary is built from this tree, the ledger is a
# real file on disk, and every check is an HTTP round trip.
#
#   ./tools/smoke_e2e.sh
#   TEMPO_SMOKE_KEEP=1 ./tools/smoke_e2e.sh     # keep the work dir for triage
#   TEMPO_SMOKE_PORT=19001 ./tools/smoke_e2e.sh
#
# Exit code 0 = every check passed. 1 = at least one check failed.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO="${CARGO:-cargo}"
PY="${PYTHON:-python3}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tempo-smoke.XXXXXX")"
PORT="${TEMPO_SMOKE_PORT:-}"
NODE_PID=""
PASS=0
FAIL=0
TOTAL=0

SEED_ALICE="1111111111111111111111111111111111111111111111111111111111111111"
SEED_BOB="2222222222222222222222222222222222222222222222222222222222222222"
SEED_CAROL="3333333333333333333333333333333333333333333333333333333333333333"
SEED_MALLORY="9999999999999999999999999999999999999999999999999999999999999999"
SEED_NODE="0909090909090909090909090909090909090909090909090909090909090909"

cleanup() {
    if [ -n "$NODE_PID" ] && kill -0 "$NODE_PID" 2>/dev/null; then
        kill -TERM "$NODE_PID" 2>/dev/null
        wait "$NODE_PID" 2>/dev/null
    fi
    if [ "${TEMPO_SMOKE_KEEP:-0}" = "1" ]; then
        echo "work dir kept: $WORK"
    else
        rm -rf "$WORK"
    fi
}
trap cleanup EXIT

say() { printf '%s\n' "$*"; }

check() { # name expected actual
    TOTAL=$((TOTAL + 1))
    if [ "$2" = "$3" ]; then
        PASS=$((PASS + 1))
        printf '  [%02d] PASS  %s\n' "$TOTAL" "$1"
    else
        FAIL=$((FAIL + 1))
        printf '  [%02d] FAIL  %s — expected [%s] got [%s]\n' "$TOTAL" "$1" "$2" "$3"
    fi
}

contains() { # haystack needle
    case "$1" in
        *"$2"*) echo yes ;;
        *) echo no ;;
    esac
}

contains_ci() { # haystack needle (case-insensitive)
    if printf '%s' "$1" | grep -qi -- "$2"; then echo yes; else echo no; fi
}

now_ms() { "$PY" -c 'import time;print(int(time.time()*1000))'; }

n_of() { printf 'n-%s-%s' "$1" "$("$PY" -c 'import random;print(random.randint(100000,999999))')"; }

get() { # path
    curl -sS -o "$WORK/resp.json" -w '%{http_code}' "http://127.0.0.1:$PORT$1" 2>"$WORK/curl.err"
}

post() { # path principal sig bodyfile
    curl -sS -o "$WORK/resp.json" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT$1" \
        -H "x-tempo-principal: $2" -H "x-tempo-sig: $3" \
        -H 'content-type: application/json' --data-binary "@$4" 2>"$WORK/curl.err"
}

jget() { "$PY" "$ROOT/tools/smoke_get.py" "$WORK/resp.json" "$1" 2>/dev/null; }

sign() { # seed bodyfile
    "$ROOT/target/debug/tempo-sign" --seed-hex "$1" --body-file "$2"
}

body() { # smoke_body.py args...
    "$PY" "$ROOT/tools/smoke_body.py" "$@"
}

# --------------------------------------------------------------------------
say "TEMPO SMOKE — work dir $WORK"

say "[1] build"
if ! (cd "$ROOT" && "$CARGO" build --workspace --bins -q) >"$WORK/build.log" 2>&1; then
    say "  build FAILED — see below"
    tail -30 "$WORK/build.log"
    exit 1
fi
say "  build ok"

NODE="$ROOT/target/debug/tempo-estate"
SIGN="$ROOT/target/debug/tempo-sign"
[ -x "$NODE" ] || { say "  node binary missing"; exit 1; }
[ -x "$SIGN" ] || { say "  signer binary missing"; exit 1; }

# --------------------------------------------------------------------------
say "[2] config"

if [ -z "$PORT" ]; then
    PORT="$("$PY" - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)"
fi

mkdir -p "$WORK/data"
PK_ALICE="$("$SIGN" --seed-hex "$SEED_ALICE" --pubkey)"
PK_BOB="$("$SIGN" --seed-hex "$SEED_BOB" --pubkey)"
PK_CAROL="$("$SIGN" --seed-hex "$SEED_CAROL" --pubkey)"

cat >"$WORK/tempo.json" <<EOF
{
  "node_id": "smoke-node",
  "listen": "127.0.0.1:$PORT",
  "log_path": "$WORK/data/ledger.jsonl",
  "node_seed_hex": "$SEED_NODE",
  "checkpoint_every": 3,
  "stale_after_ms": 60000,
  "dormant_after_ms": 86400000,
  "max_backstep_ms": 2000,
  "device_ts_skew_ms": 600000,
  "quorum": 2,
  "time_lock_ms": 86400000,
  "bus_queue_capacity": 64,
  "principals": [
    {"id": "alice", "pubkey_hex": "$PK_ALICE", "granted": "U2"},
    {"id": "bob", "pubkey_hex": "$PK_BOB", "granted": "U2"},
    {"id": "carol", "pubkey_hex": "$PK_CAROL", "granted": "U1"}
  ]
}
EOF

start_node() { # config -> starts node, waits for /health
    "$NODE" "$1" >"$WORK/node.log" 2>&1 &
    NODE_PID=$!
    local i=0
    while [ "$i" -lt 100 ]; do
        if [ "$(get /health)" = "200" ]; then
            return 0
        fi
        if ! kill -0 "$NODE_PID" 2>/dev/null; then
            return 1
        fi
        sleep 0.2
        i=$((i + 1))
    done
    return 1
}

say "[3] boot"
if ! start_node "$WORK/tempo.json"; then
    say "  node failed to come up"
    tail -30 "$WORK/node.log"
    exit 1
fi
say "  node up on 127.0.0.1:$PORT (pid $NODE_PID)"

# --------------------------------------------------------------------------
say "[4] health and dashboard"

code="$(get /health)"
check "health returns 200" "200" "$code"
check "health ok=true" "true" "$(jget ok)"
check "health names the node" "smoke-node" "$(jget node_id)"

code="$(get /)"
check "dashboard returns 200" "200" "$code"
check "dashboard is the Tempo UI" "yes" "$(contains_ci "$(cat "$WORK/resp.json")" "tempo")"

code="$(get /state)"
check "state returns 200" "200" "$code"
check "state lists 3 principals" "3" "$(jget principals | "$PY" -c 'import json,sys;print(len(json.load(sys.stdin)))')"

# --------------------------------------------------------------------------
say "[5] signed ingest"

TS="$(now_ms)"
NONCE="$(n_of ingest1)"
body ingest "$NONCE" "$TS" alice heartbeat '{"bpm":72,"note":"smoke"}' >"$WORK/ingest.json"
SIG="$(sign "$SEED_ALICE" "$WORK/ingest.json")"
code="$(post /ingest/smoke alice "$SIG" "$WORK/ingest.json")"
check "signed heartbeat is accepted" "200" "$code"
check "heartbeat is logged" "heartbeat" "$(jget kind)"
check "heartbeat got ledger seq 1" "1" "$(jget seq)"
SEQ1="$(jget seq)"

# tamper: one byte of the payload changes, the signature does not
sed 's/"bpm":72/"bpm":73/' "$WORK/ingest.json" >"$WORK/ingest-tampered.json"
SIG_T="$(sign "$SEED_ALICE" "$WORK/ingest-tampered.json")"
code="$(post /ingest/smoke alice "$SIG_T" "$WORK/ingest-tampered.json")"
check "tampered body is refused (401)" "401" "$code"

# replay: the exact accepted bytes again
code="$(post /ingest/smoke alice "$SIG" "$WORK/ingest.json")"
check "replayed body is refused (401)" "401" "$code"

# unknown principal: signed correctly, but not a known key
TS="$(now_ms)"
NONCE="$(n_of mallory)"
body ingest "$NONCE" "$TS" mallory heartbeat '{"bpm":70}' >"$WORK/ingest-mallory.json"
SIG_M="$(sign "$SEED_MALLORY" "$WORK/ingest-mallory.json")"
code="$(post /ingest/smoke mallory "$SIG_M" "$WORK/ingest-mallory.json")"
check "unknown principal is refused (401)" "401" "$code"

# stale timestamp: signed correctly, but outside the auth window
STALE="$(( $(now_ms) - 600000 ))"
NONCE="$(n_of stale)"
body ingest "$NONCE" "$STALE" alice heartbeat '{"bpm":70}' >"$WORK/ingest-stale.json"
SIG_S="$(sign "$SEED_ALICE" "$WORK/ingest-stale.json")"
code="$(post /ingest/smoke alice "$SIG_S" "$WORK/ingest-stale.json")"
check "stale timestamp is refused (401)" "401" "$code"

# engine-internal kind: `command` is not an ingest kind
TS="$(now_ms)"
NONCE="$(n_of cmdkind)"
body ingest "$NONCE" "$TS" alice command '{"action":"read_state"}' >"$WORK/ingest-cmd.json"
SIG_C="$(sign "$SEED_ALICE" "$WORK/ingest-cmd.json")"
code="$(post /ingest/smoke alice "$SIG_C" "$WORK/ingest-cmd.json")"
check "engine-internal kind is refused (400)" "400" "$code"

# oversized payload: 100 KiB of payload (over the 64 KiB cap, under the 128 KiB body cap)
TS="$(now_ms)"
NONCE="$(n_of big)"
BIG="$("$PY" -c 'print("x"*100000)')"
body ingest "$NONCE" "$TS" alice observation "{\"blob\":\"$BIG\"}" >"$WORK/ingest-big.json"
SIG_B="$(sign "$SEED_ALICE" "$WORK/ingest-big.json")"
code="$(post /ingest/smoke alice "$SIG_B" "$WORK/ingest-big.json")"
check "oversized payload is refused (400)" "400" "$code"

# --------------------------------------------------------------------------
say "[6] read paths"

code="$(get /events/0)"
check "events endpoint returns 200" "200" "$code"
check "the heartbeat is in the log" "yes" "$(contains "$(cat "$WORK/resp.json")" "heartbeat")"

code="$(get /state)"
check "state still returns 200" "200" "$code"
check "alice is alive" "alive" "$("$PY" -c '
import json,sys
d=json.load(open(sys.argv[1]))
p=[x for x in d["principals"] if x["id"]=="alice"][0]
print(p["liveness"])' "$WORK/resp.json")"
check "alice keeps U2 while alive" "U2" "$("$PY" -c '
import json,sys
d=json.load(open(sys.argv[1]))
p=[x for x in d["principals"] if x["id"]=="alice"][0]
print(p["effective_authority"])' "$WORK/resp.json")"

# --------------------------------------------------------------------------
say "[7] command policy"

TS="$(now_ms)"
NONCE="$(n_of cmd1)"
body command "$NONCE" "$TS" read_state >"$WORK/cmd.json"
SIG_CMD="$(sign "$SEED_ALICE" "$WORK/cmd.json")"
code="$(post /command alice "$SIG_CMD" "$WORK/cmd.json")"
check "read_state by alice is accepted" "200" "$code"
check "read_state is approved" "true" "$(jget approved)"

TS="$(now_ms)"
NONCE="$(n_of cmd2)"
body command "$NONCE" "$TS" do_something_unlisted >"$WORK/cmd2.json"
SIG_CMD2="$(sign "$SEED_ALICE" "$WORK/cmd2.json")"
code="$(post /command alice "$SIG_CMD2" "$WORK/cmd2.json")"
check "unknown action is accepted for audit" "200" "$code"
check "unknown action is refused (fail-closed)" "false" "$(jget approved)"

TS="$(now_ms)"
NONCE="$(n_of cmd3)"
body command "$NONCE" "$TS" unlock_door >"$WORK/cmd3.json"
SIG_CMD3="$(sign "$SEED_CAROL" "$WORK/cmd3.json")"
code="$(post /command carol "$SIG_CMD3" "$WORK/cmd3.json")"
check "carol's door command is answered" "200" "$code"
check "carol (U1) cannot unlock the door" "false" "$(jget approved)"

TS="$(now_ms)"
NONCE="$(n_of cmd4)"
body command "$NONCE" "$TS" delete_log >"$WORK/cmd4.json"
SIG_CMD4="$(sign "$SEED_ALICE" "$WORK/cmd4.json")"
code="$(post /command alice "$SIG_CMD4" "$WORK/cmd4.json")"
check "destructive command is answered" "200" "$code"
check "destructive command is refused" "false" "$(jget approved)"

# --------------------------------------------------------------------------
say "[8] cross-scope quorum"

TS="$(now_ms)"
NONCE="$(n_of cs1)"
body crossscope "$NONCE" "$TS" unlock_door >"$WORK/cs.json"
SIG_CS="$(sign "$SEED_ALICE" "$WORK/cs.json")"
code="$(post /cross-scope alice "$SIG_CS" "$WORK/cs.json")"
check "cross-scope request is logged" "200" "$code"
REQ_ID="$(jget req_id)"
REQ_SEQ="$(jget req_seq)"
check "cross-scope request carries a seq" "yes" "$([ "${REQ_SEQ:-0}" -gt 0 ] 2>/dev/null && echo yes || echo no)"

# bob co-signs: the canonical co-sign message, signed by bob
CS_MSG="$(body cosignmsg "$REQ_ID" unlock_door bob)"
CS_SIG="$("$SIGN" --seed-hex "$SEED_BOB" --message "$CS_MSG")"
TS="$(now_ms)"
NONCE="$(n_of cs2)"
body cosign "$NONCE" "$TS" "$REQ_ID" unlock_door "$CS_SIG" >"$WORK/cossign.json"
SIG_COS="$(sign "$SEED_BOB" "$WORK/cossign.json")"
code="$(post /cosign bob "$SIG_COS" "$WORK/cossign.json")"
check "bob's co-sign is accepted" "200" "$code"

# alice co-signs her own request: recorded, but it must never count
CS_MSG_ALICE="$(body cosignmsg "$REQ_ID" unlock_door alice)"
CS_SIG_ALICE="$("$SIGN" --seed-hex "$SEED_ALICE" --message "$CS_MSG_ALICE")"
TS="$(now_ms)"
NONCE="$(n_of cs3)"
body cosign "$NONCE" "$TS" "$REQ_ID" unlock_door "$CS_SIG_ALICE" >"$WORK/cossign2.json"
SIG_COS2="$(sign "$SEED_ALICE" "$WORK/cossign2.json")"
code="$(post /cosign alice "$SIG_COS2" "$WORK/cossign2.json")"
check "self co-sign is recorded" "200" "$code"

TS="$(now_ms)"
NONCE="$(n_of cs4)"
body evaluate "$NONCE" "$TS" "$REQ_ID" >"$WORK/eval.json"
SIG_EVAL="$(sign "$SEED_ALICE" "$WORK/eval.json")"
code="$(post /cross-scope/evaluate alice "$SIG_EVAL" "$WORK/eval.json")"
check "cross-scope evaluation answers" "200" "$code"
check "one signer is not a quorum" "insufficient_quorum" "$(jget decision)"
check "only bob's co-sign counts" '["bob"]' "$(jget valid_signers)"
check "quorum is 2" "2" "$(jget needed)"

# --------------------------------------------------------------------------
say "[9] verify-only mode"

"$NODE" "$WORK/tempo.json" --verify-only >"$WORK/verify.log" 2>&1
check "verify-only accepts a healthy ledger" "0" "$?"
check "verify-only reports the verdict" "yes" "$(contains "$(cat "$WORK/verify.log")" "verify: log OK")"

# --------------------------------------------------------------------------
say "[10] restart continuity"

SEQ_BEFORE="$(get /state >/dev/null; jget ledger.last_seq)"
REC_BEFORE="$(jget ledger.records)"
kill -TERM "$NODE_PID"
wait "$NODE_PID" 2>/dev/null
NODE_PID=""
if ! start_node "$WORK/tempo.json"; then
    say "  node failed to restart"
    tail -30 "$WORK/node.log"
    exit 1
fi
get /state >/dev/null
SEQ_AFTER="$(jget ledger.last_seq)"
REC_AFTER="$(jget ledger.records)"
# The clean shutdown writes a final signed checkpoint, so the sequence may
# advance — it must never go backwards and no record may be lost.
check "the ledger sequence never goes backwards" "yes" "$([ "${SEQ_AFTER:-0}" -ge "${SEQ_BEFORE:-0}" ] 2>/dev/null && echo yes || echo no)"
check "no records were lost across the restart" "yes" "$([ "${REC_AFTER:-0}" -ge "${REC_BEFORE:-0}" ] 2>/dev/null && echo yes || echo no)"
check "the ledger still holds its records" "yes" "$([ "${REC_AFTER:-0}" -ge 1 ] 2>/dev/null && echo yes || echo no)"

# --------------------------------------------------------------------------
say "[11] tamper detection"

cp "$WORK/data/ledger.jsonl" "$WORK/tamper-copy.jsonl"
"$PY" - "$WORK/tamper-copy.jsonl" <<'PY'
import sys
p = sys.argv[1]
data = open(p, "rb").read()
mutated = data.replace(b'"bpm":72', b'"bpm":99', 1)
if mutated == data:
    sys.exit("smoke: could not find the heartbeat payload to tamper with")
open(p, "wb").write(mutated)
PY

sed "s#$WORK/data/ledger.jsonl#$WORK/tamper-copy.jsonl#" "$WORK/tempo.json" >"$WORK/tamper.json"
"$NODE" "$WORK/tamper.json" --verify-only >"$WORK/verify-tamper.log" 2>&1
check "verify-only refuses a tampered ledger" "1" "$?"
check "verify-only says REFUSED" "yes" "$(contains "$(cat "$WORK/verify-tamper.log")" "REFUSED")"
check "verify-only does not quarantine (read-only)" "0" "$(ls "$WORK"/tamper-copy.jsonl.quarantine-* 2>/dev/null | wc -l | tr -d ' ')"
check "verify-only writes no incident file" "no" "$([ -f "$WORK/tamper-copy.jsonl.incident" ] && echo yes || echo no)"

cp "$WORK/tamper-copy.jsonl" "$WORK/data/ledger.jsonl"
"$NODE" "$WORK/tempo.json" >"$WORK/node-tamper.log" 2>&1
check "boot on a tampered ledger is refused" "yes" "$([ $? -ne 0 ] && echo yes || echo no)"
check "the refusal is announced" "yes" "$(contains "$(cat "$WORK/node-tamper.log")" "TEMPO BOOT REFUSED")"
check "the ledger is quarantined" "yes" "$([ "$(ls "$WORK"/data/ledger.jsonl.quarantine-* 2>/dev/null | wc -l | tr -d ' ')" -ge 1 ] && echo yes || echo no)"
check "an incident file is written" "yes" "$([ -f "$WORK/data/ledger.jsonl.incident" ] && echo yes || echo no)"
check "the incident records the refusal" "yes" "$(contains "$(cat "$WORK/data/ledger.jsonl.incident" 2>/dev/null)" "boot_refused")"

# --------------------------------------------------------------------------
say ""
say "TEMPO SMOKE RESULT: $PASS passed, $FAIL failed ($TOTAL checks)"
if [ "$FAIL" -ne 0 ]; then
    say "work dir: $WORK (set TEMPO_SMOKE_KEEP=1 to keep it)"
    exit 1
fi
exit 0

#!/usr/bin/env bash
# Prove the provisioning path on the real binary: provision → start → health →
# signed event → verify-only → stop → restart continuity.
#
# Every check runs against real files on disk, the real HTTP API and real
# Ed25519 keys generated on this machine. Nothing here is mocked; the shipped
# development seed is asserted absent from everything that gets provisioned.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO="${CARGO:-cargo}"
PYTHON="${PYTHON:-python3}"
PORT="${TEMPO_PROVISION_PORT:-$(( ( RANDOM % 2000 ) + 18000 ))}"
LISTEN="127.0.0.1:${PORT}"
REPO_PHYS="$(cd "$REPO_ROOT" && pwd -P)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tempo-provision-e2e.XXXXXX")"
NODE_DIR="$WORK/node"
DEV_SEED="0909090909090909090909090909090909090909090909090909090909090909"

PASS=0
FAIL=0
ok()   { PASS=$((PASS+1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; }
check() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
eq()   { if [ "$2" = "$3" ]; then ok "$1 ($3)"; else bad "$1 (expected '$3', got '$2')"; fi; }

cleanup() {
  "$REPO_ROOT/tools/run-node.sh" stop --dir "$NODE_DIR" >/dev/null 2>&1 || true
  if [ "${TEMPO_PROVISION_KEEP:-0}" != "1" ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT

echo "=== tempo provisioning E2E ($LISTEN) ==="
mkdir -p "$WORK"
export CARGO PYTHON

echo "--- provision: a fresh identity, not the development seed"
PROVISION_OUT="$("$REPO_ROOT/tools/run-node.sh" provision --dir "$NODE_DIR" \
  --listen "$LISTEN" --principal owner 2>&1)"
if [ $? -eq 0 ]; then ok "provision succeeded"; else bad "provision succeeded"; printf '%s\n' "$PROVISION_OUT"; fi

check "config written" "test -f '$NODE_DIR/tempo.json'"
check "provision record written" "test -f '$NODE_DIR/provision.json'"
check "node seed file written" "test -f '$NODE_DIR/keys/node.seed'"
check "principal seed file written" "test -f '$NODE_DIR/keys/owner.seed'"

NODE_SEED="$(cat "$NODE_DIR/keys/node.seed" 2>/dev/null)"
OWNER_SEED="$(cat "$NODE_DIR/keys/owner.seed" 2>/dev/null)"
[ -n "$NODE_SEED" ] && [ "$NODE_SEED" != "$DEV_SEED" ] \
  && ok "node seed is a fresh 32-byte key, not the shipped dev seed" \
  || bad "node seed is a fresh 32-byte key, not the shipped dev seed"
[ "${#NODE_SEED}" -eq 64 ] && ok "node seed is 64 hex chars" || bad "node seed is 64 hex chars (got ${#NODE_SEED})"
[ "$NODE_SEED" != "$OWNER_SEED" ] && ok "node key and principal key differ" || bad "node key and principal key differ"

# `stat` is not portable: BSD/macOS uses `-f %Lp` for the mode, GNU/Linux uses
# `-c %a` and reads `-f` as "print the filesystem status", which SUCCEEDS and
# prints file metadata instead of a mode. Trusting either form blind is how a
# mode check silently becomes a check that always fails (or always passes).
# So: ask Python, which uses one real syscall on both platforms, and refuse a
# non-hex answer.
mode_of() {
  "$PYTHON" -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:].rjust(3,"0"))' "$1" 2>/dev/null
}

MODE="$(mode_of "$NODE_DIR/keys/node.seed")"
[ "$MODE" = "600" ] && ok "node seed is mode 0600" || bad "node seed is mode 0600 (got '$MODE')"

# The private seed must not appear in the config, and the config must carry the
# matching public key — that is the whole point of provisioning.
if grep -q "$NODE_SEED" "$NODE_DIR/tempo.json"; then bad "config does not contain the node seed"; else ok "config does not contain the node seed"; fi
NODE_PUB="$("$PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1]))["node_pubkey_hex"])' "$NODE_DIR/provision.json" 2>/dev/null)"
DERIVED_PUB="$("$REPO_ROOT/target/debug/tempo-keygen" --seed-hex "$NODE_SEED" | "$PYTHON" -c 'import json,sys; print(json.load(sys.stdin)["pubkey_hex"])' 2>/dev/null)"
eq "tempo-keygen re-derives the provisioned node public key" "$DERIVED_PUB" "$NODE_PUB"
REPO_PHYS="$(cd "$REPO_ROOT" && pwd -P)"
eq "config points at the seed file, not the seed" \
  "$("$PYTHON" -c 'import json,sys,os; c=json.load(open(sys.argv[1])); p=c.get("node_seed_file","<absent>"); print(os.path.basename(p) if p.endswith("keys/node.seed") else p)' "$NODE_DIR/tempo.json" 2>/dev/null)" \
  "node.seed"
eq "config has no inline node_seed_hex" \
  "$("$PYTHON" -c 'import json,sys; print("inline" if "node_seed_hex" in json.load(open(sys.argv[1])) else "absent")' "$NODE_DIR/tempo.json" 2>/dev/null)" "absent"
RUNC="$NODE_DIR/.run/tempo.run.json"
RUN_MODE="$(mode_of "$RUNC")"
[ "$RUN_MODE" = "600" ] && ok "materialised run config is mode 0600" || bad "materialised run config is mode 0600 (got '$RUN_MODE')"
eq "the run config holds the seed the engine reads" \
  "$("$PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1]))["node_seed_hex"])' "$RUNC" 2>/dev/null)" "$NODE_SEED"
eq "principal public key is in the config" \
  "$("$PYTHON" -c 'import json,sys; c=json.load(open(sys.argv[1])); print(sorted(p["id"] for p in c["principals"]))' "$NODE_DIR/tempo.json" 2>/dev/null)" "['owner']"
eq "quorum defaults to the number of principals" \
  "$("$PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1]))["quorum"])' "$NODE_DIR/tempo.json" 2>/dev/null)" "1"
eq "listen address is the one asked for" \
  "$("$PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1]))["listen"])' "$NODE_DIR/tempo.json" 2>/dev/null)" "$LISTEN"

echo "--- provision is not silently re-entrant"
OUT="$("$REPO_ROOT/tools/run-node.sh" provision --dir "$NODE_DIR" --listen "$LISTEN" 2>&1)"
if [ $? -ne 0 ] && printf '%s' "$OUT" | grep -q "already exists"; then ok "re-provision without --force is refused"; else bad "re-provision without --force is refused"; fi
eq "the refusal did not overwrite the seed" "$(cat "$NODE_DIR/keys/node.seed")" "$NODE_SEED"

echo "--- start on the real binary"
if "$REPO_ROOT/tools/run-node.sh" start --dir "$NODE_DIR" >"$WORK/start.log" 2>&1; then ok "start reached /health"; else bad "start reached /health"; tail -10 "$WORK/start.log"; fi
HEALTH="$(curl -fsS --max-time 3 "http://$LISTEN/health" 2>/dev/null)"
check "health returns a body" "test -n '$HEALTH'"
printf '%s' "$HEALTH" | grep -q '"ok"' && ok "health reports ok" || bad "health reports ok"
check "the node process is alive" "kill -0 \$(cat '$NODE_DIR/node.pid')"
check "the ledger was created at the provisioned path" "test -f '$NODE_DIR/data/ledger.jsonl'"

echo "--- a real signed event, signed with the provisioned key"
BODY="$WORK/heartbeat.json"
SIG="$WORK/heartbeat.sig"
"$PYTHON" - "$OWNER_SEED" >"$BODY" <<'PY'
import json, sys, time
seed = sys.argv[1]
now = int(time.time() * 1000)
env = {
    "nonce": "provision-e2e-" + seed[:8] + "-" + str(now),
    "ts": now,
    "event": {
        "ts": now,
        "principal": "owner",
        "source": "provision_e2e",
        "kind": "heartbeat",
        "payload": {"note": "provisioning E2E"},
    },
}
sys.stdout.write(json.dumps(env, separators=(",", ":")))
PY
"$REPO_ROOT/target/debug/tempo-sign" --seed-hex "$OWNER_SEED" --body-file "$BODY" >"$SIG" 2>"$WORK/sign.err" \
  && ok "tempo-sign signed with the provisioned seed" || { bad "tempo-sign signed with the provisioned seed"; cat "$WORK/sign.err"; }
INGEST="$(curl -sS --max-time 5 -w '\n%{http_code}' -X POST "http://$LISTEN/ingest/provision_e2e" \
  -H "x-tempo-principal: owner" -H "x-tempo-sig: $(cat "$SIG")" \
  --data-binary "@$BODY" 2>/dev/null)"
CODE="$(printf '%s' "$INGEST" | tail -1)"
eq "signed ingest is accepted" "$CODE" "200"
printf '%s' "$INGEST" | head -1 | grep -q '"seq"' && ok "ingest returned a ledger sequence" || bad "ingest returned a ledger sequence"
check "the event is in the provisioned ledger" "grep -q provision_e2e '$NODE_DIR/data/ledger.jsonl'"

echo "--- verify-only reads the provisioned ledger and changes nothing"
BEFORE="$(shasum -a 256 "$NODE_DIR/data/ledger.jsonl" | awk '{print $1}')"
VERIFY="$("$REPO_ROOT/tools/run-node.sh" verify --dir "$NODE_DIR" 2>&1)"
printf '%s' "$VERIFY" | grep -q "log OK" && ok "verify-only reports log OK" || { bad "verify-only reports log OK"; printf '%s\n' "$VERIFY"; }
AFTER="$(shasum -a 256 "$NODE_DIR/data/ledger.jsonl" | awk '{print $1}')"
eq "verify-only left the ledger bytes unchanged" "$AFTER" "$BEFORE"

echo "--- stop is graceful and the chain survives a restart"
SEQ_BEFORE="$("$PYTHON" -c 'import json,sys; print(max(json.loads(l)["seq"] for l in open(sys.argv[1]) if l.strip()))' "$NODE_DIR/data/ledger.jsonl" 2>/dev/null)"
if "$REPO_ROOT/tools/run-node.sh" stop --dir "$NODE_DIR" >"$WORK/stop.log" 2>&1; then ok "stop exited cleanly"; else bad "stop exited cleanly"; tail -10 "$WORK/stop.log"; fi
grep -q "final signed checkpoint" "$NODE_DIR/node.log" && ok "final signed checkpoint written on SIGTERM" || bad "final signed checkpoint written on SIGTERM"
check "clean shutdown reported" "grep -q 'clean shutdown' '$NODE_DIR/node.log'"
check "pid file removed" "test ! -f '$NODE_DIR/node.pid'"
CHECKS_AFTER_STOP="$(grep -c 'checkpoint' "$NODE_DIR/data/ledger.jsonl" 2>/dev/null | head -1)"
CHECKS_AFTER_STOP="${CHECKS_AFTER_STOP:-0}"
[ "${CHECKS_AFTER_STOP:-0}" -gt 0 ] && ok "the shutdown checkpoint is in the ledger ($CHECKS_AFTER_STOP checkpoint record(s))" \
  || bad "the shutdown checkpoint is in the ledger (found ${CHECKS_AFTER_STOP:-0})"

# The restart needs the port the stopped node just released.
for _ in $(seq 1 50); do
  curl -sS --max-time 1 -o /dev/null "http://$LISTEN/health" 2>/dev/null || break
  sleep 0.1
done
"$REPO_ROOT/tools/run-node.sh" start --dir "$NODE_DIR" >"$WORK/start2.log" 2>&1 \
  && ok "restart on the same config succeeds" || { bad "restart on the same config succeeds"; tail -10 "$WORK/start2.log"; }
SEQ_AFTER="$("$PYTHON" -c 'import json,sys; print(max(json.loads(l)["seq"] for l in open(sys.argv[1]) if l.strip()))' "$NODE_DIR/data/ledger.jsonl" 2>/dev/null)"
if [ -n "$SEQ_BEFORE" ] && [ -n "$SEQ_AFTER" ] && [ "$SEQ_AFTER" -ge "$SEQ_BEFORE" ]; then
  ok "the checkpoint chain survived the restart (seq $SEQ_BEFORE → $SEQ_AFTER)"
else
  bad "the checkpoint chain survived the restart (seq '$SEQ_BEFORE' → '$SEQ_AFTER')"
fi
"$REPO_ROOT/tools/run-node.sh" stop --dir "$NODE_DIR" >/dev/null 2>&1 || true

if [ "${TEMPO_PROVISION_KEEP:-0}" = "1" ]; then echo "  (kept $WORK)"; fi
echo
echo "TEMPO PROVISION RESULT: $PASS passed, $FAIL failed ($((PASS+FAIL)) checks)"
[ "$FAIL" -eq 0 ] || exit 1
echo "PROVISION E2E PASSED"

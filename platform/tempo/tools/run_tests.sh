#!/usr/bin/env bash
#
# Tempo Node — one command that proves the tree.
#
#   ./tools/run_tests.sh
#
# Steps, in order:
#   1. cargo fmt --all -- --check   (reported, NOT gating — the upstream
#      sources carry 133 rustfmt diffs; see docs/IMPORT-SOURCE.md)
#   2. cargo clippy --workspace --all-targets
#   3. cargo test --workspace        (must be 111 passing)
#   4. tools/smoke_e2e.sh            (live binary, real signatures, real ledger)
#   5. tools/provision_e2e.sh        (fresh Ed25519 identity, run/health/stop,
#                                     graceful shutdown, restart continuity)
#
# Exit code 0 = every step passed.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO="${CARGO:-cargo}"
export PATH="${HOME}/.cargo/bin:${PATH}"
cd "$ROOT" || exit 1

step() { printf '\n=== %s ===\n' "$1"; }

step "1/5 fmt (reported, not gating)"
"$CARGO" fmt --all -- --check
FMT=$?
if [ "$FMT" -ne 0 ]; then
    echo "rustfmt reports differences in the upstream sources (not gating)."
    echo "See docs/IMPORT-SOURCE.md — 'Formatting' — before normalising them."
fi

step "2/5 clippy"
"$CARGO" clippy --workspace --all-targets || exit 1

step "3/5 tests"
"$CARGO" test --workspace 2>&1 | tee /tmp/tempo-test.log
TEST=${PIPESTATUS[0]}
[ "$TEST" -eq 0 ] || exit 1
TOTAL=$(grep -oE '[0-9]+ passed' /tmp/tempo-test.log | awk '{s+=$1} END {print s+0}')
echo "TOTAL_PASSED=$TOTAL"
if [ "$TOTAL" != "111" ]; then
    echo "expected 111 passing tests, got $TOTAL"
    exit 1
fi

step "4/5 live smoke E2E"
"$ROOT/tools/smoke_e2e.sh"
SMOKE=$?

step "5/5 provisioning E2E"
"$ROOT/tools/provision_e2e.sh"
PROVISION=$?

printf '\n=== RESULT ===\n'
if [ "$SMOKE" -eq 0 ] && [ "$PROVISION" -eq 0 ]; then
    echo "ALL GREEN: $TOTAL tests passed, smoke E2E passed, provisioning E2E passed."
    exit 0
fi
[ "$SMOKE" -eq 0 ] || echo "SMOKE FAILED (exit $SMOKE)"
[ "$PROVISION" -eq 0 ] || echo "PROVISIONING FAILED (exit $PROVISION)"
exit 1

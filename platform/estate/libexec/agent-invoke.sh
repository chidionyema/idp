#!/bin/bash
# agent-invoke.sh -- wake an agent to resolve a failed critical function, with the structured data.
#
# WHY. 2026-10-28. The spine raises a structured incident and alerts; the estate's mandate is
# that the thing is then FIXED, not merely reported: "anything watching critical function that
# dies needs alert and auto invocation of agent, with structured data to resolve".
#
# ONE LANE: THE SESSION DOOR (sb start) -- the estate's own fleet-scale work plane, with its budget,
# its approval gates and its runner registry. It is the only door that records the work in the
# estate's own ledger. When it is down (Temporal unreachable; nothing on 127.0.0.1:16223) the answer
# is {"invoked": false, "invoked_via": "none"} and exit 3: no local process stands in for it.
#
# WHICH DOOR WAS USED IS RECORDED, in the returned JSON and in the incident. A claim of "an agent
# was invoked" that does not say how is not a claim.
#
# USAGE
#   agent-invoke.sh --json '{"incident": {...}, "task": "...", "runner": "claude", "repo": "...", "budget": 20}'
#   agent-invoke.sh --task-file /tmp/task.json
#
# It prints ONE line of JSON on stdout: {"invoked": true, "invoked_via": "...", ...}.
set -uo pipefail

PAYLOAD=""
while [ $# -gt 0 ]; do
	case "$1" in
		--json) PAYLOAD="${2:-}"; shift 2 ;;
		--task-file) PAYLOAD="$(cat "${2:-}" 2>/dev/null)"; shift 2 ;;
		*) shift ;;
	esac
done
[ -n "$PAYLOAD" ] || { echo '{"invoked": false, "error": "no payload"}'; exit 2; }

# One field at a time, through json: the incident is a multi-line object and a positional
# `read` would take its first line and lose the rest of the evidence.
jget() {
	printf '%s' "$PAYLOAD" | /usr/bin/python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
v = d.get(sys.argv[1], "")
print(v if isinstance(v, str) else json.dumps(v))
' "$1" 2>/dev/null
}
TASK=$(jget task)
RUNNER=$(jget runner)
REPO=$(jget repo)
BUDGET=$(jget budget)
INCIDENT=$(jget incident)
[ -n "$TASK" ] || { echo '{"invoked": false, "error": "the payload has no task"}'; exit 2; }

TEMPORAL="${CRITICAL_WATCH_TEMPORAL:-127.0.0.1:16223}"
LOGDIR="$HOME/.estate/incidents"
mkdir -p "$LOGDIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
LOG=$(mktemp "$LOGDIR/agent-$STAMP.XXXXXX") || exit 2

# --- a bounded run, without `timeout` ---------------------------------------
# `timeout` is NOT on launchd's PATH (/usr/bin:/bin): /usr/local/bin/timeout exists on the
# user's PATH but a launchd job never sees it, so the old `timeout 90 "$SB" start` failed with
# "timeout: command not found" in exactly the context where the spine needs it. The estate
# already has a portable answer -- a perl fork + alarm that signals the whole PROCESS GROUP,
# which is what makes it safe for a command that spawns children. This is that pattern, used
# here. It also bounds the session door so a hung Temporal cannot hold the spine.
bounded() {
	local secs="$1"
	shift
	/usr/bin/perl -e '
		use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC);
		my $timeout = shift @ARGV;
		my $deadline = clock_gettime(CLOCK_MONOTONIC) + $timeout;
		my $pid = fork();
		die "fork failed: $!" unless defined $pid;
		if ($pid == 0) {
			setpgrp(0, 0);
			exec { $ARGV[0] } @ARGV;
			exit 127;
		}
		while (1) {
			my $r = waitpid($pid, 1);
			last if $r == $pid;
			if (clock_gettime(CLOCK_MONOTONIC) >= $deadline) {
				kill "TERM", -$pid;
				select(undef, undef, undef, 0.5);
				kill "KILL", -$pid;
				waitpid($pid, 0);
				exit 124;
			}
			select(undef, undef, undef, 0.1);
		}
		exit(($? & 127) ? 128 + ($? & 127) : $? >> 8);
	' "$secs" "$@"
}

# --- lane 1: the estate's own session door ---------------------------------
temporal_open() {
	/usr/bin/python3 - "$TEMPORAL" <<'PY'
import socket, sys
host, _, port = sys.argv[1].partition(":")
s = socket.socket(); s.settimeout(2)
try:
    s.connect((host, int(port)))
except OSError:
    sys.exit(1)
finally:
    s.close()
sys.exit(0)
PY
}

if temporal_open; then
	SB="${ESTATE_SB:-$HOME/Documents/code/idp/bin/sb}"
	[ -x "$SB" ] || SB="$(command -v sb 2>/dev/null)"
	if [ -n "$SB" ] && [ -x "$SB" ]; then
		OUT=$(cd "$REPO" 2>/dev/null && bounded 40 "$SB" start --task "$TASK" --runner "$RUNNER" --budget "$BUDGET" --json 2>&1)
		RC=$?
		if [ "$RC" = 0 ]; then
			printf '{"invoked": true, "invoked_via": "session", "rc": 0, "log": "%s", "output": %s}\n' \
				"$LOG" "$(printf '%s' "$OUT" | /usr/bin/python3 -c 'import json,sys
try:
    print(json.dumps(sys.stdin.read()))
except Exception:
    print("\"\"")' 2>/dev/null)"
			exit 0
		fi
		printf '%s\n' "$OUT" >"$LOG.session-failed"
	fi
fi

# There is no second lane. The estate does not run an agent on this machine's own subscription:
# when the session door is down the incident stays raised and the answer says so, rather than a
# local process pretending to be the estate's work plane.
printf '{"invoked": false, "invoked_via": "none", "error": "no session door (Temporal unreachable or sb start failed)"}\n'
exit 3

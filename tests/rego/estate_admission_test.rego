package estate.admission_test

import rego.v1

import data.estate.admission

base := {
	"session": "s1", "now": 100, "tool": "Bash", "disk_free_mb": 9000, "policy_signed": true,
	"lease": {"valid": true, "session": "s1", "expires_at": 200},
}

# falsifier: the 2026-11-29 breach. No lease, Bash, healthy disk => must be refused.
test_the_fleet_release_is_refused if not admission.allow with input as object.remove(base, ["lease"])

# a lease minted for another session is not this session's lease
test_a_foreign_lease_is_refused if not admission.allow with input as json.patch(base, [{"op": "replace", "path": "/lease/session", "value": "other"}])

# an expired lease is refused
test_an_expired_lease_is_refused if not admission.allow with input as json.patch(base, [{"op": "replace", "path": "/lease/expires_at", "value": 50}])

# an empty document (evaluator fed nothing) is refused: fail closed
test_empty_input_is_refused if not admission.allow with input as {}

# an unsigned policy is refused even with a good lease
test_unsigned_policy_is_refused if not admission.allow with input as json.patch(base, [{"op": "replace", "path": "/policy_signed", "value": false}])

# the good case must pass (a gate that refuses correct work is an outage)
test_a_live_lease_for_this_session_is_admitted if admission.allow with input as base

test_lease_less_read_is_admitted if admission.allow with input as {"session": "s1", "now": 100, "tool": "Read", "disk_free_mb": 9000, "policy_signed": true}

test_lease_less_dispatch_is_admitted if admission.allow with input as {"session": "s1", "now": 100, "tool": "Bash", "intent": "beast-dispatch.pre-dispatch", "disk_free_mb": 9000, "policy_signed": true}

test_low_disk_beats_a_good_lease if not admission.allow with input as json.patch(base, [{"op": "replace", "path": "/disk_free_mb", "value": 100}])

# Law 0 (founder, 2026-11-30): if one invariant is breached, assume all are breached.
# One decision point for every tool call, in every harness. Default is DENY: a missing
# field, a crashed evaluator or an unknown tool is a refusal, never a pass.
package estate.admission

import rego.v1

default allow := false

# A session is admitted only with a live lease bound to ITS session id.
allow if {
	input.lease.valid == true
	input.lease.session == input.session
	input.lease.expires_at > input.now
	not deny_reason
}

# Reading and minting a lease are the only things a lease-less session may do.
allow if {
	input.tool in {"Read", "Grep", "Glob"}
	not deny_reason
}

allow if {
	input.intent == "beast-dispatch.pre-dispatch"
	not deny_reason
}

# Hard floors apply on top of any lease.
deny_reason := "ERR_TRUE_ENOSPC_FLOOR" if input.disk_free_mb < 2048

deny_reason := "ERR_POLICY_UNSIGNED" if input.policy_signed != true

reason := deny_reason if deny_reason

reason := "ERR_NO_LEASE_FOR_SESSION" if {
	not deny_reason
	not allow
}

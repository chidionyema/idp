//! # Authority policy and cross-scope execution (spec §8, §10)
//!
//! Two jobs:
//!
//! 1. **Authorize**: map (principal, action class) through the *effective*
//!    authority from the state engine. Unknown action names fail closed.
//!    Destructive actions are refused outright in v1.
//! 2. **Cross-scope**: authority never transfers between scopes silently.
//!    Moving an action across a scope boundary needs (a) quorum co-signs
//!    from *other* principals, (b) each co-sign **bounded by the ledger
//!    sequence number** of the request, and (c) a 24 h time-lock, evaluated
//!    on trusted time. Degraded time refuses execution (fail-closed).
//!
//! Day-one invariant #1 (from the Python reference review): the original
//! `execute_cross_scope` compared the co-sign's log `seq` against the
//! request's wall-clock `ts` — a type confusion that accepted co-signs
//! recorded *before* the request. Here the ordering check is
//! `cosign.log_seq >= request.req_seq`, seq against seq, and it is
//! unit-tested against exactly that historical failure mode.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;

use crate::identity::{verify_bytes, Keystore};
use crate::state::{Authority, StateEngine};
use crate::timeutil::{TimeConfidence, TimeSource};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionClass {
    Read,
    SafeAutomation,
    DeviceControl,
    Destructive,
}

/// Action-name → class table. `None` means "unknown action" and every caller
/// must treat `None` as DENY (fail-closed).
pub fn classify(action: &str) -> Option<ActionClass> {
    match action {
        "read_state" | "view_log" | "list_devices" => Some(ActionClass::Read),
        "run_automation" | "toggle_light" | "adjust_schedule" => Some(ActionClass::SafeAutomation),
        "unlock_door" | "adjust_thermostat" | "power_off_device" => Some(ActionClass::DeviceControl),
        "delete_log" | "grant_authority" | "factory_reset" => Some(ActionClass::Destructive),
        _ => None,
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Decision {
    pub allowed: bool,
    pub reason: String,
}

/// Authorize a principal for an action class using *effective* authority
/// (liveness folded over the grant).
pub fn authorize(state: &StateEngine, principal: &str, class: ActionClass) -> Decision {
    let eff = state.effective_authority(principal);
    match class {
        ActionClass::Destructive => Decision {
            allowed: false,
            reason: "destructive actions are refused in v1 (spec §8)".to_string(),
        },
        ActionClass::Read | ActionClass::SafeAutomation => {
            if eff >= Authority::U1 {
                Decision { allowed: true, reason: format!("effective {eff:?} >= U1") }
            } else {
                Decision { allowed: false, reason: format!("effective {eff:?} < U1 required") }
            }
        }
        ActionClass::DeviceControl => {
            if eff >= Authority::U2 {
                Decision { allowed: true, reason: format!("effective {eff:?} >= U2") }
            } else {
                Decision { allowed: false, reason: format!("effective {eff:?} < U2 required") }
            }
        }
    }
}

/// A logged cross-scope request. `req_seq` is its **ledger sequence number** —
/// the anchor every co-sign is measured against.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CrossScopeRequest {
    pub req_id: String,
    pub req_seq: u64,
    pub from_principal: String,
    pub from_scope: String,
    pub to_scope: String,
    pub action: String,
    pub requested_ts_ms: u64,
}

/// A co-sign as extracted from the ledger: the record's own `seq` is the
/// ordering fact.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CoSign {
    pub log_seq: u64,
    pub signer: String,
    pub sig_hex: String,
}

/// Canonical bytes a co-signer signs. Fixed field order via `json!` macro +
/// B-tree ordering keeps this stable.
pub fn cosign_message(req_id: &str, action: &str, signer: &str) -> Vec<u8> {
    json!({"action": action, "req_id": req_id, "signer": signer}).to_string().into_bytes()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum CrossScopeDecision {
    Approved { req_id: String },
    Rejected { req_id: String, reason: String },
    TimeLocked { req_id: String, execute_at_ms: u64, now_ms: u64 },
    InsufficientQuorum { req_id: String, valid_signers: Vec<String>, needed: usize },
}

pub struct PolicyEngine {
    pub quorum: usize,
    pub time_lock_ms: u64,
    executed: HashSet<String>,
}

impl PolicyEngine {
    pub fn new(quorum: usize, time_lock_ms: u64) -> Self {
        Self { quorum: quorum.max(1), time_lock_ms, executed: HashSet::new() }
    }

    /// Validate one co-sign against a request. INVARIANT #1 lives here.
    pub fn validate_cosign(
        req: &CrossScopeRequest,
        c: &CoSign,
        ks: &Keystore,
    ) -> Result<(), String> {
        if c.signer == req.from_principal {
            return Err("co-signer is the requester; self-approval never transfers authority".into());
        }
        let Some(vk) = ks.get(&c.signer) else {
            return Err(format!("unknown co-signer `{}`", c.signer));
        };
        // INVARIANT #1: a co-sign only counts if it was *logged after* the
        // request it approves — bounded by the ledger sequence number, never
        // by wall-clock timestamps (the Python bug compared seq against ts).
        if c.log_seq < req.req_seq {
            return Err(format!(
                "co-sign at seq {} predates request at seq {} (ordering is by ledger seq, not wall time)",
                c.log_seq, req.req_seq
            ));
        }
        verify_bytes(vk, &cosign_message(&req.req_id, &req.action, &c.signer), &c.sig_hex)
            .map_err(|e| format!("co-sign signature invalid: {e}"))
    }

    pub fn has_executed(&self, req_id: &str) -> bool {
        self.executed.contains(req_id)
    }

    /// Evaluate (and, if everything passes, mark executed) a cross-scope
    /// request against its co-signs.
    pub fn execute_cross_scope(
        &mut self,
        req: &CrossScopeRequest,
        cosigns: &[CoSign],
        ks: &Keystore,
        clock: &mut dyn TimeSource,
    ) -> CrossScopeDecision {
        if self.executed.contains(&req.req_id) {
            return CrossScopeDecision::Rejected {
                req_id: req.req_id.clone(),
                reason: "request already executed; cross-scope requests are single-use".into(),
            };
        }
        let mut valid: Vec<String> = Vec::new();
        for c in cosigns {
            if valid.contains(&c.signer) {
                continue;
            }
            if Self::validate_cosign(req, c, ks).is_ok() {
                valid.push(c.signer.clone());
            }
        }
        if valid.len() < self.quorum {
            return CrossScopeDecision::InsufficientQuorum {
                req_id: req.req_id.clone(),
                valid_signers: valid,
                needed: self.quorum,
            };
        }
        // Time-lock on TRUSTED time; degraded time refuses (fail-closed).
        let now = clock.now();
        if now.confidence != TimeConfidence::Synced {
            return CrossScopeDecision::Rejected {
                req_id: req.req_id.clone(),
                reason: format!(
                    "time confidence is {}; cross-scope execution refuses on degraded time (F-TIME-1)",
                    now.confidence.as_str()
                ),
            };
        }
        let execute_at = req.requested_ts_ms.saturating_add(self.time_lock_ms);
        if now.ts_ms < execute_at {
            return CrossScopeDecision::TimeLocked {
                req_id: req.req_id.clone(),
                execute_at_ms: execute_at,
                now_ms: now.ts_ms,
            };
        }
        self.executed.insert(req.req_id.clone());
        CrossScopeDecision::Approved { req_id: req.req_id.clone() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::sign_bytes;
    use crate::schema::EventKind;
    use crate::schema::Event;
    use crate::state::Liveness;
    use crate::timeutil::SharedTestClock;

    fn key(b: u8) -> crate::identity::SigningKey {
        crate::identity::SigningKey::from_bytes(&[b; 32])
    }

    fn keystore() -> Keystore {
        let mut ks = Keystore::new();
        ks.insert("alice", key(0x11).verifying_key());
        ks.insert("bob", key(0x22).verifying_key());
        ks.insert("carol", key(0x33).verifying_key());
        ks
    }

    fn engine_with(principal: &str, liveness: Liveness) -> StateEngine {
        let mut e = StateEngine::new(1_000, 10_000);
        e.register(principal, Authority::U2);
        e.register("helper", Authority::U1);
        let ev = Event {
            ts: 1_000,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "test".into(),
            kind: EventKind::Heartbeat,
            scope: String::new(),
            payload: json!({}),
        };
        e.on_event(&ev);
        if liveness != Liveness::Alive {
            let _ = e.tick(1_000_000); // push to dormant
            if liveness == Liveness::Anomaly {
                e.on_event(&Event {
                    ts: 1_000_001,
                    device_ts: None,
                    low_time_confidence: false,
                    principal: principal.to_string(),
                    source: "watchdog".into(),
                    kind: EventKind::Anomaly,
                    scope: String::new(),
                    payload: json!({"reason": "test"}),
                });
            }
        }
        e
    }

    fn request(req_seq: u64) -> CrossScopeRequest {
        CrossScopeRequest {
            req_id: format!("csr:{req_seq}:unlock_door"),
            req_seq,
            from_principal: "alice".into(),
            from_scope: "personal:alice".into(),
            to_scope: "estate:home".into(),
            action: "unlock_door".into(),
            requested_ts_ms: 1_000_000,
        }
    }

    fn cosign(req: &CrossScopeRequest, signer: &str, seed: u8, log_seq: u64) -> CoSign {
        let sk = key(seed);
        let sig = sign_bytes(&sk, &cosign_message(&req.req_id, &req.action, signer));
        CoSign { log_seq, signer: signer.to_string(), sig_hex: sig }
    }

    #[test]
    fn classify_table_and_fail_closed() {
        assert_eq!(classify("unlock_door"), Some(ActionClass::DeviceControl));
        assert_eq!(classify("read_state"), Some(ActionClass::Read));
        assert_eq!(classify("delete_log"), Some(ActionClass::Destructive));
        assert_eq!(classify("teleport_device"), None, "unknown actions classify to None");
    }

    #[test]
    fn authorize_levels() {
        let e = engine_with("alice", Liveness::Alive);
        assert!(authorize(&e, "alice", ActionClass::DeviceControl).allowed);
        assert!(authorize(&e, "helper", ActionClass::Read).allowed);
        assert!(!authorize(&e, "helper", ActionClass::DeviceControl).allowed);
        assert!(!authorize(&e, "nobody", ActionClass::Read).allowed, "unknown → U0 → deny");
        assert!(!authorize(&e, "alice", ActionClass::Destructive).allowed);
    }

    /// Anomaly-capped U1 principal loses device control (F-STATE-1 link).
    #[test]
    fn anomaly_blocked_from_device_control() {
        let e = engine_with("alice", Liveness::Anomaly);
        assert!(!authorize(&e, "alice", ActionClass::DeviceControl).allowed);
        assert!(authorize(&e, "alice", ActionClass::Read).allowed);
    }

    #[test]
    fn crossscope_approved_after_timelock_with_quorum() {
        let ks = keystore();
        let mut pol = PolicyEngine::new(2, 24 * 3600 * 1000);
        let req = request(10);
        let cs = vec![
            cosign(&req, "bob", 0x22, 11),
            cosign(&req, "carol", 0x33, 12),
        ];
        let mut clock = SharedTestClock::new(1_000_000 + 24 * 3600 * 1000);
        let d = pol.execute_cross_scope(&req, &cs, &ks, &mut clock);
        assert_eq!(d, CrossScopeDecision::Approved { req_id: req.req_id.clone() });
        assert!(pol.has_executed(&req.req_id));
    }

    #[test]
    fn crossscope_timelocked_before_24h() {
        let ks = keystore();
        let mut pol = PolicyEngine::new(2, 24 * 3600 * 1000);
        let req = request(10);
        let cs = vec![cosign(&req, "bob", 0x22, 11), cosign(&req, "carol", 0x33, 12)];
        let mut clock = SharedTestClock::new(1_000_000 + 24 * 3600 * 1000 - 1);
        let d = pol.execute_cross_scope(&req, &cs, &ks, &mut clock);
        match d {
            CrossScopeDecision::TimeLocked { execute_at_ms, .. } => {
                assert_eq!(execute_at_ms, 1_000_000 + 24 * 3600 * 1000);
            }
            other => panic!("expected TimeLocked, got {other:?}"),
        }
    }

    /// INVARIANT #1: a co-sign logged BEFORE the request is rejected by seq
    /// ordering even though, in the buggy Python, its wall timestamp would
    /// have passed. Here ordering is seq-vs-seq, period.
    #[test]
    fn cosign_predating_request_rejected_by_seq_invariant_1() {
        let ks = keystore();
        let req = request(10);
        // log_seq 9 < req_seq 10 — the historical bug scenario.
        let early = cosign(&req, "bob", 0x22, 9);
        let err = PolicyEngine::validate_cosign(&req, &early, &ks).unwrap_err();
        assert!(err.contains("predates request"), "reason: {err}");
        // A co-sign at or after the request seq is structurally fine.
        let ontime = cosign(&req, "bob", 0x22, 10);
        assert!(PolicyEngine::validate_cosign(&req, &ontime, &ks).is_ok());
    }

    #[test]
    fn cosigner_cannot_be_requester() {
        let ks = keystore();
        let req = request(10);
        let self_sign = cosign(&req, "alice", 0x11, 11);
        let err = PolicyEngine::validate_cosign(&req, &self_sign, &ks).unwrap_err();
        assert!(err.contains("self-approval"));
    }

    #[test]
    fn unknown_cosigner_and_bad_sig_rejected() {
        let ks = keystore();
        let req = request(10);
        let ghost = CoSign { log_seq: 11, signer: "ghost".into(), sig_hex: "00".into() };
        assert!(PolicyEngine::validate_cosign(&req, &ghost, &ks).is_err());
        let tampered = CoSign { sig_hex: "aa".repeat(64), ..cosign(&req, "bob", 0x22, 11) };
        assert!(PolicyEngine::validate_cosign(&req, &tampered, &ks).is_err());
    }

    #[test]
    fn insufficient_quorum_lists_valid_signers() {
        let ks = keystore();
        let mut pol = PolicyEngine::new(2, 0);
        let req = request(10);
        let cs = vec![cosign(&req, "bob", 0x22, 11), cosign(&req, "ghost", 0x44, 12)];
        let mut clock = SharedTestClock::new(1_000_000);
        let d = pol.execute_cross_scope(&req, &cs, &ks, &mut clock);
        match d {
            CrossScopeDecision::InsufficientQuorum { valid_signers, needed, .. } => {
                assert_eq!(valid_signers, vec!["bob".to_string()]);
                assert_eq!(needed, 2);
            }
            other => panic!("expected InsufficientQuorum, got {other:?}"),
        }
    }

    #[test]
    fn double_execution_rejected_single_use() {
        let ks = keystore();
        let mut pol = PolicyEngine::new(2, 0);
        let req = request(10);
        let cs = vec![cosign(&req, "bob", 0x22, 11), cosign(&req, "carol", 0x33, 12)];
        let mut clock = SharedTestClock::new(1_000_000);
        assert_eq!(
            pol.execute_cross_scope(&req, &cs, &ks, &mut clock),
            CrossScopeDecision::Approved { req_id: req.req_id.clone() }
        );
        match pol.execute_cross_scope(&req, &cs, &ks, &mut clock) {
            CrossScopeDecision::Rejected { reason, .. } => {
                assert!(reason.contains("single-use"));
            }
            other => panic!("expected Rejected, got {other:?}"),
        }
    }

    /// F-TIME-1 in the authority path: degraded time refuses cross-scope.
    #[test]
    fn degraded_time_refuses_crossscope_fail_closed() {
        let ks = keystore();
        let mut pol = PolicyEngine::new(2, 0);
        let req = request(10);
        let cs = vec![cosign(&req, "bob", 0x22, 11), cosign(&req, "carol", 0x33, 12)];
        let clock = SharedTestClock::new(1_000_000);
        clock.set_confidence(TimeConfidence::Degraded);
        let mut clock = clock;
        match pol.execute_cross_scope(&req, &cs, &ks, &mut clock) {
            CrossScopeDecision::Rejected { reason, .. } => {
                assert!(reason.contains("degraded"), "reason: {reason}");
            }
            other => panic!("expected Rejected, got {other:?}"),
        }
    }

    #[test]
    fn duplicate_cosign_signer_counted_once() {
        let ks = keystore();
        let req = request(10);
        let c = cosign(&req, "bob", 0x22, 11);
        let dup = c.clone();
        let mut pol = PolicyEngine::new(2, 0);
        let mut clock = SharedTestClock::new(1_000_000);
        let d = pol.execute_cross_scope(&req, &[c, dup], &ks, &mut clock);
        assert!(matches!(d, CrossScopeDecision::InsufficientQuorum { .. }));
    }
}

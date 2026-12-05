//! # Liveness state machine and authority model (spec §7–8)
//!
//! Liveness: `alive → stale → anomaly → dormant` as the primary axis, plus
//! `planned_offline` / `snoozed` (declared silence is not suspicion) and
//! reduced-confidence handling. Authority: U0 (frozen/none), U1 (read +
//! safe automations), U2 (device control). U3 is *refused at parse time* —
//! v1 of the product does not carry that authority class.
//!
//! Effective authority folds liveness over the granted level:
//!
//! - `dormant` (or explicitly frozen) → U0 regardless of grant (F-STATE-1);
//! - `anomaly` → capped at U1 and the demotion is sticky until an operator
//!   explicitly restores it;
//! - `planned_offline` / `snoozed` → silence is expected, grant unchanged;
//! - unknown principals → U0 (fail-closed).
//!
//! All transitions are driven by explicit `tick(now)` calls so the machine is
//! fully deterministic and testable — no wall-clock sleeps anywhere.

use std::collections::HashMap;

use serde::Serialize;

use crate::schema::{Event, EventKind};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Liveness {
    Alive,
    Stale,
    Anomaly,
    Dormant,
    PlannedOffline,
    Snoozed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Authority {
    U0,
    U1,
    U2,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AuthorityError {
    /// U3 exists in the long-term roadmap; v1 refuses it by construction.
    RefusedLevel(String),
    Unknown(String),
}

impl std::fmt::Display for AuthorityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RefusedLevel(l) => write!(f, "authority level {l} is refused in v1 (spec §8)"),
            Self::Unknown(l) => write!(f, "unknown authority level `{l}`"),
        }
    }
}

impl std::error::Error for AuthorityError {}

impl Authority {
    pub fn parse(s: &str) -> Result<Self, AuthorityError> {
        match s {
            "U0" => Ok(Self::U0),
            "U1" => Ok(Self::U1),
            "U2" => Ok(Self::U2),
            "U3" => Err(AuthorityError::RefusedLevel(s.to_string())),
            other => Err(AuthorityError::Unknown(other.to_string())),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::U0 => "U0",
            Self::U1 => "U1",
            Self::U2 => "U2",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PrincipalState {
    pub principal: String,
    pub granted: Authority,
    pub liveness: Liveness,
    pub last_seen_ms: Option<u64>,
    pub anomaly_reasons: Vec<String>,
    pub frozen: bool,
    /// Sticky authority demotion set by an anomaly; survives the liveness
    /// recovery and is only cleared by an explicit operator restore.
    pub demoted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StateTransition {
    pub principal: String,
    pub from: Liveness,
    pub to: Liveness,
    pub at_ms: u64,
    pub reason: String,
}

pub struct StateEngine {
    stale_after_ms: u64,
    dormant_after_ms: u64,
    principals: HashMap<String, PrincipalState>,
}

impl StateEngine {
    pub fn new(stale_after_ms: u64, dormant_after_ms: u64) -> Self {
        Self { stale_after_ms, dormant_after_ms, principals: HashMap::new() }
    }

    /// Register a principal with its granted authority. New principals start
    /// `stale` — never seen is not alive.
    pub fn register(&mut self, principal: &str, granted: Authority) {
        self.principals.insert(
            principal.to_string(),
            PrincipalState {
                principal: principal.to_string(),
                granted,
                liveness: Liveness::Stale,
                last_seen_ms: None,
                anomaly_reasons: Vec::new(),
                frozen: false,
                demoted: false,
            },
        );
    }

    /// Feed one event; returns any transitions it caused.
    pub fn on_event(&mut self, ev: &Event) -> Vec<StateTransition> {
        let Some(ps) = self.principals.get_mut(&ev.principal) else {
            return Vec::new(); // unknown principals are ignored here (auth rejects them upstream)
        };
        let mut out = Vec::new();
        match ev.kind {
            EventKind::Heartbeat | EventKind::Presence | EventKind::Observation => {
                ps.last_seen_ms = Some(ev.ts);
                // Any observation from any non-alive state re-activates the
                // principal — including a return from planned_offline or
                // dormancy. A frozen authority survives the return (see
                // effective_authority) until an explicit operator restore.
                if ps.liveness != Liveness::Alive {
                    let from = ps.liveness;
                    ps.liveness = Liveness::Alive;
                    out.push(StateTransition {
                        principal: ps.principal.clone(),
                        from,
                        to: Liveness::Alive,
                        at_ms: ev.ts,
                        reason: "observation received".to_string(),
                    });
                }
            }
            EventKind::Anomaly => {
                let reason = ev
                    .payload
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unspecified")
                    .to_string();
                let from = ps.liveness;
                ps.liveness = Liveness::Anomaly;
                ps.anomaly_reasons.push(reason.clone());
                // F-STATE-1: the demotion is STORED, not derived — it must
                // survive the principal's liveness recovering to alive.
                if ps.granted > Authority::U1 {
                    ps.demoted = true;
                }
                out.push(StateTransition {
                    principal: ps.principal.clone(),
                    from,
                    to: Liveness::Anomaly,
                    at_ms: ev.ts,
                    reason: format!("anomaly reported: {reason} (F-STATE-1)"),
                });
            }
            _ => {}
        }
        out
    }

    /// Advance time-driven transitions; returns everything that changed.
    pub fn tick(&mut self, now_ms: u64) -> Vec<StateTransition> {
        let mut out = Vec::new();
        for ps in self.principals.values_mut() {
            let Some(last) = ps.last_seen_ms else { continue };
            let from = ps.liveness;
            match ps.liveness {
                Liveness::Alive if now_ms.saturating_sub(last) > self.stale_after_ms => {
                    ps.liveness = Liveness::Stale;
                    out.push(StateTransition {
                        principal: ps.principal.clone(),
                        from,
                        to: Liveness::Stale,
                        at_ms: now_ms,
                        reason: "no observation within stale_after_ms".to_string(),
                    });
                }
                Liveness::Stale if now_ms.saturating_sub(last) > self.dormant_after_ms => {
                    ps.liveness = Liveness::Dormant;
                    ps.frozen = true;
                    out.push(StateTransition {
                        principal: ps.principal.clone(),
                        from,
                        to: Liveness::Dormant,
                        at_ms: now_ms,
                        reason: "silence exceeded dormant_after_ms; authority frozen to U0 (F-STATE-1)"
                            .to_string(),
                    });
                }
                _ => {}
            }
        }
        out
    }

    /// The authority actually in force right now.
    pub fn effective_authority(&self, principal: &str) -> Authority {
        let Some(ps) = self.principals.get(principal) else {
            return Authority::U0; // unknown → fail-closed
        };
        // A frozen principal stays at U0 even after its heartbeat returns —
        // unfreezing is an explicit operator action (restore_authority).
        if ps.frozen || ps.liveness == Liveness::Dormant {
            return Authority::U0;
        }
        // Sticky anomaly demotion: U2 acts as U1 until an operator restores.
        if ps.demoted {
            return if ps.granted <= Authority::U1 { ps.granted } else { Authority::U1 };
        }
        match ps.liveness {
            Liveness::Anomaly => {
                if ps.granted <= Authority::U1 {
                    ps.granted
                } else {
                    Authority::U1
                }
            }
            _ => ps.granted,
        }
    }

    pub fn state_of(&self, principal: &str) -> Option<&PrincipalState> {
        self.principals.get(principal)
    }

    pub fn all(&self) -> Vec<&PrincipalState> {
        let mut v: Vec<&PrincipalState> = self.principals.values().collect();
        v.sort_by(|a, b| a.principal.cmp(&b.principal));
        v
    }

    /// Operator declares an upcoming offline window: later silence is not an
    /// anomaly and does not freeze the principal.
    pub fn mark_planned_offline(&mut self, principal: &str, at_ms: u64) -> Vec<StateTransition> {
        self.set_liveness(principal, Liveness::PlannedOffline, at_ms, "planned offline window declared")
    }

    /// Operator snoozes monitoring for a principal.
    pub fn mark_snoozed(&mut self, principal: &str, at_ms: u64) -> Vec<StateTransition> {
        self.set_liveness(principal, Liveness::Snoozed, at_ms, "monitoring snoozed by operator")
    }

    /// Operator clears an anomaly. Liveness returns to alive, but the
    /// authority demotion stays sticky until `restore_authority`.
    pub fn clear_anomaly(&mut self, principal: &str, at_ms: u64) -> Vec<StateTransition> {
        self.set_liveness(principal, Liveness::Alive, at_ms, "operator cleared anomaly")
    }

    /// Operator explicitly restores a demoted grant.
    pub fn restore_authority(&mut self, principal: &str) {
        if let Some(ps) = self.principals.get_mut(principal) {
            ps.anomaly_reasons.clear();
            ps.frozen = false;
            ps.demoted = false;
        }
    }

    fn set_liveness(
        &mut self,
        principal: &str,
        to: Liveness,
        at_ms: u64,
        reason: &str,
    ) -> Vec<StateTransition> {
        let Some(ps) = self.principals.get_mut(principal) else { return Vec::new() };
        if ps.liveness == to {
            return Vec::new();
        }
        let from = ps.liveness;
        ps.liveness = to;
        vec![StateTransition {
            principal: principal.to_string(),
            from,
            to,
            at_ms,
            reason: reason.to_string(),
        }]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::EventKind;
    use serde_json::json;

    fn eng() -> StateEngine {
        let mut e = StateEngine::new(1_000, 10_000);
        e.register("alice", Authority::U2);
        e.register("bob", Authority::U1);
        e
    }

    fn heartbeat(principal: &str, ts: u64) -> Event {
        Event {
            ts,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "test".to_string(),
            kind: EventKind::Heartbeat,
            scope: String::new(),
            payload: json!({}),
        }
    }

    fn anomaly(principal: &str, ts: u64, reason: &str) -> Event {
        Event {
            ts,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "watchdog".to_string(),
            kind: EventKind::Anomaly,
            scope: String::new(),
            payload: json!({"reason": reason}),
        }
    }

    #[test]
    fn new_principals_start_stale() {
        let e = eng();
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Stale);
    }

    #[test]
    fn heartbeat_brings_to_alive() {
        let mut e = eng();
        let tr = e.on_event(&heartbeat("alice", 100));
        assert_eq!(tr.len(), 1);
        assert_eq!(tr[0].to, Liveness::Alive);
        assert_eq!(e.state_of("alice").unwrap().last_seen_ms, Some(100));
    }

    #[test]
    fn silence_transitions_to_stale_via_tick() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        assert!(e.tick(1_100).is_empty(), "exactly at the boundary nothing changes");
        let tr = e.tick(1_101);
        assert_eq!(tr.len(), 1);
        assert_eq!(tr[0].to, Liveness::Stale);
    }

    #[test]
    fn stale_recovers_on_heartbeat() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        e.tick(2_000);
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Stale);
        let tr = e.on_event(&heartbeat("alice", 2_100));
        assert_eq!(tr[0].to, Liveness::Alive);
    }

    /// F-STATE-1: long silence freezes authority to U0.
    #[test]
    fn stale_to_dormant_freezes_u0() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        e.tick(1_101);
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Stale);
        e.tick(10_101);
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Dormant);
        assert!(e.state_of("alice").unwrap().frozen);
        assert_eq!(e.effective_authority("alice"), Authority::U0);
        // A returning heartbeat re-activates liveness but NOT the authority.
        e.on_event(&heartbeat("alice", 10_200));
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Alive);
        assert_eq!(e.effective_authority("alice"), Authority::U0, "frozen is sticky");
        e.restore_authority("alice");
        assert_eq!(e.effective_authority("alice"), Authority::U2);
    }

    /// F-STATE-1: anomaly demotes effective U2 → U1, and it is sticky.
    #[test]
    fn anomaly_demotes_u2_to_u1_f_state_1() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        e.on_event(&anomaly("alice", 150, "impossible heart rate"));
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Anomaly);
        assert_eq!(e.effective_authority("alice"), Authority::U1);
        // recovery of liveness does not restore authority
        e.on_event(&heartbeat("alice", 200));
        assert_eq!(e.state_of("alice").unwrap().liveness, Liveness::Alive);
        assert_eq!(e.effective_authority("alice"), Authority::U1);
        // explicit operator restore does
        e.restore_authority("alice");
        assert_eq!(e.effective_authority("alice"), Authority::U2);
    }

    #[test]
    fn dormant_beats_any_grant() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        e.tick(1_101);
        e.tick(50_000);
        assert_eq!(e.effective_authority("alice"), Authority::U0);
    }

    /// Planned offline: silence produces no transitions.
    #[test]
    fn planned_offline_silence_is_not_suspicion() {
        let mut e = eng();
        e.on_event(&heartbeat("alice", 100));
        let tr = e.mark_planned_offline("alice", 200);
        assert_eq!(tr[0].to, Liveness::PlannedOffline);
        assert!(e.tick(100_000).is_empty());
        assert_eq!(e.effective_authority("alice"), Authority::U2);
        // coming back re-activates
        let tr2 = e.on_event(&heartbeat("alice", 100_100));
        assert_eq!(tr2[0].to, Liveness::Alive);
    }

    #[test]
    fn u3_parse_is_refused_v1() {
        assert!(matches!(Authority::parse("U3"), Err(AuthorityError::RefusedLevel(_))));
        assert!(matches!(Authority::parse("U9"), Err(AuthorityError::Unknown(_))));
        assert_eq!(Authority::parse("U2").unwrap(), Authority::U2);
        // ordering: U0 < U1 < U2
        assert!(Authority::U0 < Authority::U1 && Authority::U1 < Authority::U2);
    }

    #[test]
    fn unknown_principal_effective_u0_fail_closed() {
        let e = eng();
        assert_eq!(e.effective_authority("nobody"), Authority::U0);
    }

    #[test]
    fn snoozed_retains_grant_and_skips_ticks() {
        let mut e = eng();
        e.on_event(&heartbeat("bob", 100));
        e.mark_snoozed("bob", 150);
        assert!(e.tick(100_000).is_empty());
        assert_eq!(e.effective_authority("bob"), Authority::U1);
    }
}

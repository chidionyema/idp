//! # Strict event schema (spec §5)
//!
//! Everything that enters the ledger passes `validate_ingest`:
//!
//! - unknown event kinds are rejected at deserialization and at validation
//!   (internal kinds — checkpoint/audit/command/cross-scope — can never be
//!   injected through the ingest path);
//! - `principal` / `source` must match the Tempo identifier charset
//!   (`[a-z0-9_-]{1,64}`);
//! - payloads must be JSON objects (or absent) and are size-capped
//!   (F-ING-2); anything that fails to parse into the envelope is rejected
//!   before it can reach the ledger (F-ING-3);
//! - `device_ts` is advisory: a device timestamp in the future beyond the
//!   configured skew flags the record with `low_time_confidence` instead of
//!   rejecting it — the observation is kept, the *time* is not trusted
//!   (F-TIME-2).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The full set of ledger record kinds. Only a subset may arrive over the
/// ingest path; the rest are produced internally by the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    Heartbeat,
    Presence,
    Observation,
    Anomaly,
    Command,
    CoSign,
    CrossScopeRequest,
    Audit,
    Checkpoint,
}

impl EventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Heartbeat => "heartbeat",
            Self::Presence => "presence",
            Self::Observation => "observation",
            Self::Anomaly => "anomaly",
            Self::Command => "command",
            Self::CoSign => "co_sign",
            Self::CrossScopeRequest => "cross_scope_request",
            Self::Audit => "audit",
            Self::Checkpoint => "checkpoint",
        }
    }

    /// Kinds accepted over the authenticated ingest path. Everything else is
    /// engine-internal and refused at ingest (defense in depth beyond the
    /// serde-level unknown-kind rejection).
    pub fn ingest_allowed(self) -> bool {
        matches!(
            self,
            Self::Heartbeat | Self::Presence | Self::Observation | Self::Anomaly | Self::CoSign
        )
    }
}

/// A validated event. `ts` is the trusted receive time; `device_ts` is what
/// the device claimed (advisory). The ledger assigns `seq`/hashes around this.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub ts: u64,
    #[serde(default)]
    pub device_ts: Option<u64>,
    #[serde(default)]
    pub low_time_confidence: bool,
    pub principal: String,
    pub source: String,
    pub kind: EventKind,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub payload: Value,
}

/// Hard cap on serialized payload size (F-ING-2).
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
/// Device timestamps further ahead than this are flagged (F-TIME-2).
pub const FUTURE_DEVICE_TS_SKEW_MS: u64 = 10 * 60 * 1000;

#[derive(Clone, Debug, PartialEq)]
pub enum SchemaError {
    KindNotAllowed(String),
    BadPrincipal(String),
    BadSource(String),
    PayloadNotObject,
    PayloadTooLarge { len: usize, max: usize },
    BadPayload(String),
}

impl std::fmt::Display for SchemaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::KindNotAllowed(k) => {
                write!(f, "event kind `{k}` is engine-internal and refused at ingest")
            }
            Self::BadPrincipal(p) => write!(f, "invalid principal id `{p}`"),
            Self::BadSource(s) => write!(f, "invalid source id `{s}`"),
            Self::PayloadNotObject => write!(f, "payload must be a JSON object"),
            Self::PayloadTooLarge { len, max } => {
                write!(f, "payload is {len} bytes, cap is {max} (F-ING-2)")
            }
            Self::BadPayload(e) => write!(f, "payload not serializable: {e}"),
        }
    }
}

impl std::error::Error for SchemaError {}

/// Tempo identifiers: lowercase ASCII, digits, `_`, `-`; 1..=64 chars.
pub fn valid_principal_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// Source (adapter) ids use the same charset as principal ids.
pub fn valid_source_id(s: &str) -> bool {
    valid_principal_id(s)
}

/// Validate an event that arrived over the authenticated ingest path.
pub fn validate_ingest(ev: &Event) -> Result<(), SchemaError> {
    if !ev.kind.ingest_allowed() {
        return Err(SchemaError::KindNotAllowed(ev.kind.as_str().to_string()));
    }
    if !valid_principal_id(&ev.principal) {
        return Err(SchemaError::BadPrincipal(ev.principal.clone()));
    }
    if !valid_source_id(&ev.source) {
        return Err(SchemaError::BadSource(ev.source.clone()));
    }
    if !ev.payload.is_null() && !ev.payload.is_object() {
        return Err(SchemaError::PayloadNotObject);
    }
    let len =
        serde_json::to_vec(&ev.payload).map_err(|e| SchemaError::BadPayload(e.to_string()))?.len();
    if len > MAX_PAYLOAD_BYTES {
        return Err(SchemaError::PayloadTooLarge { len, max: MAX_PAYLOAD_BYTES });
    }
    Ok(())
}

/// F-TIME-2: a device timestamp in the future beyond the skew does not reject
/// the event — it flags the event. Returns true when the flag was raised.
pub fn flag_future_device_ts(ev: &mut Event, now_ms: u64, skew_ms: u64) -> bool {
    if let Some(d) = ev.device_ts {
        if d > now_ms.saturating_add(skew_ms) {
            ev.low_time_confidence = true;
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base_event() -> Event {
        Event {
            ts: 1,
            device_ts: None,
            low_time_confidence: false,
            principal: "alice".into(),
            source: "ble".into(),
            kind: EventKind::Heartbeat,
            scope: String::new(),
            payload: json!({"seq": 1}),
        }
    }

    #[test]
    fn valid_event_passes() {
        assert!(validate_ingest(&base_event()).is_ok());
    }

    /// Internal kinds can never enter through ingest.
    #[test]
    fn internal_kinds_rejected_at_ingest() {
        for kind in [
            EventKind::Checkpoint,
            EventKind::Audit,
            EventKind::Command,
            EventKind::CrossScopeRequest,
        ] {
            let mut ev = base_event();
            ev.kind = kind;
            assert!(
                matches!(validate_ingest(&ev), Err(SchemaError::KindNotAllowed(_))),
                "kind {kind:?} must be refused"
            );
        }
    }

    /// Unknown kinds are rejected at deserialization — the schema is closed.
    #[test]
    fn unknown_kind_string_rejected_by_serde() {
        let raw = r#"{"ts":1,"principal":"alice","source":"ble","kind":"telepathy","payload":{}}"#;
        assert!(serde_json::from_str::<Event>(raw).is_err());
    }

    #[test]
    fn bad_principal_rejected() {
        for p in ["", "Alice", "a b", "principaL", &"a".repeat(65)] {
            let mut ev = base_event();
            ev.principal = p.to_string();
            assert!(matches!(validate_ingest(&ev), Err(SchemaError::BadPrincipal(_))), "{p}");
        }
        for p in ["resident-01", "aabbccddeeff", "x"] {
            let mut ev = base_event();
            ev.principal = p.to_string();
            assert!(validate_ingest(&ev).is_ok(), "{p}");
        }
    }

    /// F-ING-2: oversized payloads are rejected before the ledger.
    #[test]
    fn oversize_payload_rejected_f_ing_2() {
        let mut ev = base_event();
        ev.payload = json!({"blob": "x".repeat(MAX_PAYLOAD_BYTES + 1)});
        assert!(matches!(validate_ingest(&ev), Err(SchemaError::PayloadTooLarge { .. })));
    }

    #[test]
    fn non_object_payload_rejected() {
        let mut ev = base_event();
        ev.payload = json!(7);
        assert!(matches!(validate_ingest(&ev), Err(SchemaError::PayloadNotObject)));
        let mut ev2 = base_event();
        ev2.payload = Value::Null;
        assert!(validate_ingest(&ev2).is_ok(), "absent payload allowed");
    }

    /// F-TIME-2: future device time flags, never rejects.
    #[test]
    fn future_device_ts_flagged_f_time_2() {
        let mut ev = base_event();
        ev.device_ts = Some(FUTURE_DEVICE_TS_SKEW_MS + 2);
        assert!(flag_future_device_ts(&mut ev, 1, FUTURE_DEVICE_TS_SKEW_MS));
        assert!(ev.low_time_confidence);

        let mut ev2 = base_event();
        ev2.device_ts = Some(1 + FUTURE_DEVICE_TS_SKEW_MS);
        assert!(!flag_future_device_ts(&mut ev2, 1, FUTURE_DEVICE_TS_SKEW_MS));
        assert!(!ev2.low_time_confidence);
    }

    #[test]
    fn serde_roundtrip_preserves_fields() {
        let ev = Event {
            device_ts: Some(42),
            low_time_confidence: true,
            scope: "estate:home".into(),
            payload: json!({"bpm": 72}),
            ..base_event()
        };
        let s = serde_json::to_string(&ev).unwrap();
        let back: Event = serde_json::from_str(&s).unwrap();
        assert_eq!(back.ts, ev.ts);
        assert_eq!(back.device_ts, Some(42));
        assert!(back.low_time_confidence);
        assert_eq!(back.scope, "estate:home");
        assert_eq!(back.payload, json!({"bpm": 72}));
        assert_eq!(back.kind, EventKind::Heartbeat);
    }
}

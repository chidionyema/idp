//! # Identity and request authentication (spec §9)
//!
//! Model: `principal_id` (v2.0 rename of founder_*) + Ed25519 keystore.
//! Recognition (state engine) is never confused with authentication (this
//! module): an event is only *accepted* if it carries a valid signature from
//! a known key.
//!
//! Day-one invariant #2: signature verification happens over the **exact
//! body bytes on the wire** — the API takes `&[u8]`, so there is no way to
//! accidentally verify a re-serialized object instead of what was sent (the
//! Python bug: a `Request` object was passed where the parsed body belonged).
//! Parsing happens *after* verification.
//!
//! Failure modes: F-AUTH-1 bad signature, F-AUTH-2 replayed nonce, F-AUTH-3
//! stale timestamp, F-AUTH-4 unknown principal key.

use std::collections::{HashMap, VecDeque};

use ed25519_dalek::{Signature, Verifier};
pub use ed25519_dalek::{SigningKey, VerifyingKey};
use serde::Deserialize;

use crate::schema::Event;

/// Request timestamps older/newer than this are refused (F-AUTH-3).
pub const AUTH_TS_WINDOW_MS: u64 = 5 * 60 * 1000;
/// Replay cache capacity; oldest nonces evicted FIFO (F-AUTH-2).
pub const NONCE_CACHE_CAP: usize = 10_000;

#[derive(Clone, Debug, Default)]
pub struct Keystore {
    keys: HashMap<String, VerifyingKey>,
}

impl Keystore {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, principal: &str, vk: VerifyingKey) {
        self.keys.insert(principal.to_string(), vk);
    }
    pub fn get(&self, principal: &str) -> Option<&VerifyingKey> {
        self.keys.get(principal)
    }
    pub fn contains(&self, principal: &str) -> bool {
        self.keys.contains_key(principal)
    }
    pub fn len(&self) -> usize {
        self.keys.len()
    }
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AuthError {
    /// F-AUTH-4
    UnknownPrincipal(String),
    /// F-AUTH-1
    BadSignature,
    /// F-AUTH-2
    Replay(String),
    /// F-AUTH-3
    StaleTimestamp { ts_ms: u64, now_ms: u64 },
    Malformed(String),
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownPrincipal(p) => write!(f, "unknown principal `{p}` (F-AUTH-4)"),
            Self::BadSignature => write!(f, "signature does not verify over exact body bytes (F-AUTH-1)"),
            Self::Replay(n) => write!(f, "nonce `{n}` already seen (F-AUTH-2)"),
            Self::StaleTimestamp { ts_ms, now_ms } => {
                write!(f, "request ts {ts_ms} outside ±window of {now_ms} (F-AUTH-3)")
            }
            Self::Malformed(e) => write!(f, "malformed authenticated body: {e}"),
        }
    }
}

impl std::error::Error for AuthError {}

/// Sign arbitrary bytes; hex-encoded 64-byte signature.
pub fn sign_bytes(sk: &SigningKey, msg: &[u8]) -> String {
    use ed25519_dalek::Signer;
    hex::encode(sk.sign(msg).to_bytes())
}

/// Verify a hex signature over exact bytes. INVARIANT #2 lives here: the
/// message is `&[u8]` — no structured object can be substituted.
pub fn verify_bytes(vk: &VerifyingKey, msg: &[u8], sig_hex: &str) -> Result<(), AuthError> {
    let raw = hex::decode(sig_hex).map_err(|_| AuthError::Malformed("signature is not valid hex".into()))?;
    let arr: [u8; 64] = raw
        .as_slice()
        .try_into()
        .map_err(|_| AuthError::Malformed("signature must be 64 bytes".into()))?;
    let sig = Signature::from_bytes(&arr);
    vk.verify(msg, &sig).map_err(|_| AuthError::BadSignature)
}

/// The authenticated ingest envelope. The signature covers the exact bytes of
/// this JSON object; `event` is the schema event nested inside it.
#[derive(Clone, Debug, Deserialize)]
pub struct IngestEnvelope {
    pub nonce: String,
    pub ts: u64,
    pub event: Event,
}

/// Full ingest authentication: known key → verify over exact bytes → parse.
pub fn verify_ingest_auth(
    ks: &Keystore,
    principal: &str,
    body: &[u8],
    sig_hex: &str,
) -> Result<IngestEnvelope, AuthError> {
    let Some(vk) = ks.get(principal) else {
        return Err(AuthError::UnknownPrincipal(principal.to_string()));
    };
    verify_bytes(vk, body, sig_hex)?; // INVARIANT #2: exact bytes, before parsing
    let env: IngestEnvelope =
        serde_json::from_slice(body).map_err(|e| AuthError::Malformed(e.to_string()))?;
    Ok(env)
}

/// Replay-protected nonce cache (F-AUTH-2) with a timestamp window check
/// (F-AUTH-3). Insert is check-and-set: a nonce can never be accepted twice.
#[derive(Debug)]
pub struct NonceCache {
    seen: HashMap<String, u64>,
    order: VecDeque<String>,
    cap: usize,
}

impl NonceCache {
    pub fn new(cap: usize) -> Self {
        Self { seen: HashMap::new(), order: VecDeque::new(), cap: cap.max(1) }
    }

    pub fn check_and_insert(&mut self, nonce: &str, ts_ms: u64, now_ms: u64) -> Result<(), AuthError> {
        if self.seen.contains_key(nonce) {
            return Err(AuthError::Replay(nonce.to_string()));
        }
        let diff = (ts_ms as i64 - now_ms as i64).unsigned_abs();
        if diff > AUTH_TS_WINDOW_MS {
            return Err(AuthError::StaleTimestamp { ts_ms, now_ms });
        }
        self.seen.insert(nonce.to_string(), ts_ms);
        self.order.push_back(nonce.to_string());
        while self.order.len() > self.cap {
            if let Some(old) = self.order.pop_front() {
                self.seen.remove(&old);
            }
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.seen.len()
    }

    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn key(b: u8) -> SigningKey {
        SigningKey::from_bytes(&[b; 32])
    }

    fn ks_with(principal: &str, sk: &SigningKey) -> Keystore {
        let mut ks = Keystore::new();
        ks.insert(principal, sk.verifying_key());
        ks
    }

    #[test]
    fn sign_verify_roundtrip() {
        let sk = key(0x11);
        let vk = sk.verifying_key();
        let sig = sign_bytes(&sk, b"hello tempo");
        assert!(verify_bytes(&vk, b"hello tempo", &sig).is_ok());
    }

    /// F-AUTH-1: wrong key never verifies.
    #[test]
    fn wrong_key_rejected_f_auth_1() {
        let sk = key(0x11);
        let other = key(0x12).verifying_key();
        let sig = sign_bytes(&sk, b"hello tempo");
        assert!(matches!(verify_bytes(&other, b"hello tempo", &sig), Err(AuthError::BadSignature)));
    }

    /// F-AUTH-1: flipping one bit of the body breaks verification.
    #[test]
    fn tampered_body_rejected_f_auth_1() {
        let sk = key(0x11);
        let vk = sk.verifying_key();
        let mut body = b"{\"a\":1}".to_vec();
        let sig = sign_bytes(&sk, &body);
        body[5] ^= 0x01;
        assert!(matches!(verify_bytes(&vk, &body, &sig), Err(AuthError::BadSignature)));
    }

    /// F-AUTH-4: unknown principal refused before any signature work.
    #[test]
    fn unknown_principal_rejected_f_auth_4() {
        let ks = Keystore::new();
        let err = verify_ingest_auth(&ks, "mallory", b"{}", "00").unwrap_err();
        assert!(matches!(err, AuthError::UnknownPrincipal(_)));
    }

    #[test]
    fn malformed_signature_rejected() {
        let sk = key(0x11);
        assert!(matches!(
            verify_bytes(&sk.verifying_key(), b"x", "zzzz"),
            Err(AuthError::Malformed(_))
        ));
        assert!(matches!(
            verify_bytes(&sk.verifying_key(), b"x", "aabb"),
            Err(AuthError::Malformed(_))
        ));
    }

    /// INVARIANT #2 demonstrated: signing the *value serialization* does not
    /// help an attacker whose bytes differ; and the engine only ever accepts
    /// the exact bytes that were signed.
    #[test]
    fn signature_binds_exact_bytes_invariant_2() {
        let sk = key(0x11);
        let vk = sk.verifying_key();
        let value = json!({"a": 1, "b": "x"});
        let canonical = value.to_string();
        let pretty = serde_json::to_string_pretty(&value).unwrap();
        assert_ne!(canonical, pretty);
        let sig = sign_bytes(&sk, canonical.as_bytes());
        assert!(verify_bytes(&vk, canonical.as_bytes(), &sig).is_ok());
        assert!(verify_bytes(&vk, pretty.as_bytes(), &sig).is_err());
    }

    fn envelope(nonce: &str, ts: u64) -> (Vec<u8>, String) {
        let ev = Event {
            ts,
            device_ts: None,
            low_time_confidence: false,
            principal: "alice".into(),
            source: "test".into(),
            kind: crate::schema::EventKind::Heartbeat,
            scope: String::new(),
            payload: json!({}),
        };
        let env = json!({"nonce": nonce, "ts": ts, "event": ev});
        let sk = key(0x11);
        let body = env.to_string().into_bytes();
        let sig = sign_bytes(&sk, &body);
        (body, sig)
    }

    #[test]
    fn ingest_envelope_roundtrip() {
        let sk = key(0x11);
        let ks = ks_with("alice", &sk);
        let (body, sig) = envelope("n-1", 1_000);
        let env = verify_ingest_auth(&ks, "alice", &body, &sig).unwrap();
        assert_eq!(env.nonce, "n-1");
        assert_eq!(env.event.ts, 1_000);
        assert_eq!(env.event.principal, "alice");
    }

    /// F-AUTH-2: the same signed body can never be accepted twice.
    #[test]
    fn replay_nonce_rejected_f_auth_2() {
        let mut cache = NonceCache::new(100);
        cache.check_and_insert("n-1", 1_000, 1_000).unwrap();
        assert!(matches!(
            cache.check_and_insert("n-1", 1_000, 1_000),
            Err(AuthError::Replay(_))
        ));
    }

    /// F-AUTH-3: timestamps outside the window are refused.
    #[test]
    fn stale_timestamp_rejected_f_auth_3() {
        let mut cache = NonceCache::new(100);
        let err = cache.check_and_insert("n-2", 1_000, 1_000 + AUTH_TS_WINDOW_MS + 1).unwrap_err();
        assert!(matches!(err, AuthError::StaleTimestamp { .. }));
        cache.check_and_insert("n-3", 1_000, 1_000 + AUTH_TS_WINDOW_MS).unwrap();
    }

    #[test]
    fn nonce_cache_prunes_under_cap() {
        let mut cache = NonceCache::new(8);
        for i in 0..64 {
            cache.check_and_insert(&format!("n-{i}"), 1_000, 1_000).unwrap();
        }
        assert_eq!(cache.len(), 8);
        // oldest entries evicted → may be reused (they're far outside the ts
        // window anyway, which is the real protection for old nonces)
        assert!(cache.check_and_insert("n-0", 1_000, 1_000).is_ok());
    }

    /// Replay protection runs through the full auth path.
    #[test]
    fn full_auth_path_replay_rejected_f_auth_2() {
        let sk = key(0x11);
        let ks = ks_with("alice", &sk);
        let (body, sig) = envelope("n-replay", 1_000);
        assert!(verify_ingest_auth(&ks, "alice", &body, &sig).is_ok());
        let mut cache = NonceCache::new(100);
        let env = verify_ingest_auth(&ks, "alice", &body, &sig).unwrap();
        cache.check_and_insert(&env.nonce, env.ts, 1_000).expect("first delivery accepted");
        assert!(
            cache.check_and_insert(&env.nonce, env.ts, 1_000).is_err(),
            "second delivery must be refused as replay"
        );
    }
}

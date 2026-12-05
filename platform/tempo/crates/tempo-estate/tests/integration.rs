//! # Estate node integration + failure-mode test suite
//!
//! Every failure-mode ID from FAILURE_MODES.md that is software-verifiable
//! has a named test here or in the core/adapter unit tests. The test names
//! carry the IDs so the matrix's "Verified by" column is greppable.

use ed25519_dalek::SigningKey;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

use tempo_core::identity::{sign_bytes, AuthError};
use tempo_core::log::{FileStore, LogError, MemStore};
use tempo_core::policy::{cosign_message, CrossScopeDecision};
use tempo_core::schema::{Event, EventKind};
use tempo_core::state::Liveness;
use tempo_core::timeutil::SharedTestClock;

use tempo_estate::estate::{App, Config, PrincipalCfg, TempoError};

fn sk(b: u8) -> SigningKey {
    SigningKey::from_bytes(&[b; 32])
}

fn principal_cfg(id: &str, seed: u8, granted: &str) -> PrincipalCfg {
    PrincipalCfg {
        id: id.to_string(),
        pubkey_hex: hex::encode(sk(seed).verifying_key().as_bytes()),
        granted: granted.to_string(),
    }
}

fn test_config() -> Config {
    Config {
        node_id: "test-node".to_string(),
        listen: "127.0.0.1:0".to_string(),
        log_path: String::new(),
        node_seed_hex: Some(hex::encode([0x09u8; 32])),
        checkpoint_every: 5,
        stale_after_ms: 1_000,
        dormant_after_ms: 5_000,
        max_backstep_ms: 2_000,
        device_ts_skew_ms: 600_000,
        quorum: 2,
        time_lock_ms: 24 * 3600 * 1000,
        bus_queue_capacity: 16,
        network_leases_path: None,
        principals: vec![
            principal_cfg("alice", 0x11, "U2"),
            principal_cfg("bob", 0x22, "U2"),
            principal_cfg("carol", 0x33, "U1"),
        ],
    }
}

fn test_app() -> (Arc<App>, SharedTestClock) {
    let clock = SharedTestClock::new(1_000_000);
    let app = App::init_with_clock(
        test_config(),
        Box::new(MemStore::new()),
        Box::new(clock.clone()),
    )
    .unwrap();
    (app, clock)
}

fn signed_event_body(
    key: &SigningKey,
    principal: &str,
    kind: EventKind,
    nonce: &str,
    ts: u64,
    payload: Value,
) -> (Vec<u8>, String) {
    let ev = Event {
        ts,
        device_ts: None,
        low_time_confidence: false,
        principal: principal.to_string(),
        source: "test".to_string(),
        kind,
        scope: String::new(),
        payload,
    };
    let env = json!({"nonce": nonce, "ts": ts, "event": ev});
    let body = env.to_string().into_bytes();
    let sig = sign_bytes(key, &body);
    (body, sig)
}

/// Signed API body: `fields` plus nonce/ts, signed over the exact bytes.
fn signed_action_body(key: &SigningKey, mut fields: Value, nonce: &str, ts: u64) -> (Vec<u8>, String) {
    if let Value::Object(ref mut m) = fields {
        m.insert("nonce".into(), json!(nonce));
        m.insert("ts".into(), json!(ts));
    }
    let body = fields.to_string().into_bytes();
    let sig = sign_bytes(key, &body);
    (body, sig)
}

fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("tempo_it_{}_{}", std::process::id(), tag));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn find<'a>(snap: &'a Value, id: &str) -> &'a Value {
    snap["principals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id)
        .unwrap()
}

// ---------------------------------------------------------------------------
// Ingest pipeline
// ---------------------------------------------------------------------------

#[test]
fn full_ingest_pipeline_logs_and_states() {
    let (app, _c) = test_app();
    let (body, sig) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    let out = app.ingest("test", &body, "alice", &sig).unwrap();
    assert_eq!(out.seq, 1);
    assert_eq!(out.kind, "heartbeat");
    assert!(!out.duplicated);
    let snap = app.snapshot();
    assert_eq!(snap["ledger"]["last_seq"], 1);
    assert_eq!(find(&snap, "alice")["liveness"], "alive");
}

/// F-AUTH-1: a flipped byte is a different fact — refused, nothing lands.
#[test]
fn tampered_body_rejected_at_ingest_f_auth_1() {
    let (app, _c) = test_app();
    let (mut body, sig) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    body[10] ^= 0x01;
    let err = app.ingest("test", &body, "alice", &sig).unwrap_err();
    assert!(matches!(err, TempoError::Auth(AuthError::BadSignature)), "got {err:?}");
    assert_eq!(app.last_seq(), 0);
}

/// F-AUTH-2: the same signed body can never be accepted twice.
#[test]
fn replay_rejected_f_auth_2() {
    let (app, _c) = test_app();
    let (body, sig) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    app.ingest("test", &body, "alice", &sig).unwrap();
    let err = app.ingest("test", &body, "alice", &sig).unwrap_err();
    assert!(matches!(err, TempoError::Auth(AuthError::Replay(_))), "got {err:?}");
    assert_eq!(app.last_seq(), 1);
}

/// F-AUTH-4: unsigned, unknown senders do not exist for the node.
#[test]
fn unknown_principal_rejected_f_auth_4() {
    let (app, _c) = test_app();
    let (body, sig) =
        signed_event_body(&sk(0x44), "mallory", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    let err = app.ingest("test", &body, "mallory", &sig).unwrap_err();
    assert!(matches!(err, TempoError::Auth(AuthError::UnknownPrincipal(_))));
}

/// F-AUTH-3: request timestamps outside the ±5 min window are refused.
#[test]
fn stale_timestamp_rejected_f_auth_3() {
    let (app, clock) = test_app();
    let (body, sig) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    clock.set(1_000_000 + 6 * 60 * 1000);
    let err = app.ingest("test", &body, "alice", &sig).unwrap_err();
    assert!(matches!(err, TempoError::Auth(AuthError::StaleTimestamp { .. })));
}

/// F-TIME-2: a device lying about the future is flagged, never trusted.
#[test]
fn future_device_ts_flagged_f_time_2() {
    let (app, _c) = test_app();
    let ev = Event {
        ts: 1_000_000,
        device_ts: Some(1_000_000 + 20 * 60 * 1000),
        low_time_confidence: false,
        principal: "alice".to_string(),
        source: "test".to_string(),
        kind: EventKind::Observation,
        scope: String::new(),
        payload: json!({"bpm": 70}),
    };
    let env = json!({"nonce": "n1", "ts": 1_000_000, "event": ev});
    let body = env.to_string().into_bytes();
    let sig = sign_bytes(&sk(0x11), &body);
    app.ingest("ble", &body, "alice", &sig).unwrap();
    let recs = app.records_since(0);
    assert!(recs[0].event.low_time_confidence, "device_ts 20 min ahead must flag");
}

/// F-ING-1: duplicate deliveries dedupe to the original seq.
#[test]
fn duplicate_event_id_deduped_f_ing_1() {
    let (app, _c) = test_app();
    let (b1, s1) = signed_event_body(
        &sk(0x11),
        "alice",
        EventKind::Heartbeat,
        "n1",
        1_000_000,
        json!({"event_id": "e-1"}),
    );
    let o1 = app.ingest("test", &b1, "alice", &s1).unwrap();
    let (b2, s2) = signed_event_body(
        &sk(0x11),
        "alice",
        EventKind::Heartbeat,
        "n2",
        1_000_000,
        json!({"event_id": "e-1"}),
    );
    let o2 = app.ingest("test", &b2, "alice", &s2).unwrap();
    assert!(o2.duplicated);
    assert_eq!(o1.seq, o2.seq);
    assert_eq!(app.last_seq(), 1);
}

/// F-ING-2: oversized bodies are refused before touching the ledger.
#[test]
fn oversized_payload_rejected_f_ing_2() {
    let (app, _c) = test_app();
    let (body, sig) = signed_event_body(
        &sk(0x11),
        "alice",
        EventKind::Heartbeat,
        "n1",
        1_000_000,
        json!({"blob": "x".repeat(200_000)}),
    );
    let err = app.ingest("test", &body, "alice", &sig).unwrap_err();
    assert!(matches!(err, TempoError::Schema(_)), "got {err:?}");
    assert_eq!(app.last_seq(), 0);
}

// ---------------------------------------------------------------------------
// Commands and authority
// ---------------------------------------------------------------------------

/// F-STATE-1 end-to-end: anomaly demotes effective U2 → U1 → device control
/// denied; the action-bound challenge itself stays valid.
#[test]
fn anomaly_demotes_device_control_f_state_1() {
    let (app, _c) = test_app();
    let (b, s) = signed_action_body(&sk(0x11), json!({"action": "unlock_door"}), "c1", 1_000_000);
    assert_eq!(app.command("alice", &b, &s).unwrap()["approved"], true);
    let (ab, asg) = signed_event_body(
        &sk(0x11),
        "alice",
        EventKind::Anomaly,
        "a1",
        1_000_000,
        json!({"reason": "impossible heart rate"}),
    );
    app.ingest("watchdog", &ab, "alice", &asg).unwrap();
    let (b2, s2) = signed_action_body(&sk(0x11), json!({"action": "unlock_door"}), "c2", 1_000_000);
    let r = app.command("alice", &b2, &s2).unwrap();
    assert_eq!(r["approved"], false);
    assert!(r["reason"].as_str().unwrap().contains("U1"), "reason: {}", r["reason"]);
}

#[test]
fn command_unknown_action_fail_closed() {
    let (app, _c) = test_app();
    let (b, s) =
        signed_action_body(&sk(0x11), json!({"action": "teleport_device"}), "c1", 1_000_000);
    let r = app.command("alice", &b, &s).unwrap();
    assert_eq!(r["approved"], false);
    assert!(r["reason"].as_str().unwrap().contains("fail-closed"));
}

#[test]
fn carol_u1_cannot_device_control() {
    let (app, _c) = test_app();
    let (b, s) = signed_action_body(&sk(0x33), json!({"action": "unlock_door"}), "c1", 1_000_000);
    assert_eq!(app.command("carol", &b, &s).unwrap()["approved"], false);
}

// ---------------------------------------------------------------------------
// Cross-scope: quorum + seq-bound co-signs + 24 h time-lock
// ---------------------------------------------------------------------------

#[test]
fn crossscope_happy_path_with_timelock() {
    let (app, clock) = test_app();
    let (b, s) = signed_action_body(&sk(0x11), json!({"action": "unlock_door"}), "n1", 1_000_000);
    let created = app.create_cross_scope("alice", &b, &s).unwrap();
    let req_id = created["req_id"].as_str().unwrap().to_string();
    assert_eq!(created["req_seq"], 1);

    let csig = sign_bytes(&sk(0x22), &cosign_message(&req_id, "unlock_door", "bob"));
    let (b2, s2) = signed_action_body(
        &sk(0x22),
        json!({"req_id": req_id, "action": "unlock_door", "cosign_sig": csig}),
        "n2",
        1_000_000,
    );
    app.submit_cosign("bob", &b2, &s2).unwrap();

    match app.evaluate_cross_scope(&req_id).unwrap() {
        CrossScopeDecision::InsufficientQuorum { valid_signers, needed, .. } => {
            assert_eq!(valid_signers.len(), 1);
            assert_eq!(needed, 2);
        }
        other => panic!("expected InsufficientQuorum, got {other:?}"),
    }

    let csig2 = sign_bytes(&sk(0x33), &cosign_message(&req_id, "unlock_door", "carol"));
    let (b3, s3) = signed_action_body(
        &sk(0x33),
        json!({"req_id": req_id, "action": "unlock_door", "cosign_sig": csig2}),
        "n3",
        1_000_000,
    );
    app.submit_cosign("carol", &b3, &s3).unwrap();

    match app.evaluate_cross_scope(&req_id).unwrap() {
        CrossScopeDecision::TimeLocked { execute_at_ms, now_ms, .. } => {
            assert_eq!(now_ms, 1_000_000);
            assert_eq!(execute_at_ms, 1_000_000 + 24 * 3600 * 1000);
        }
        other => panic!("expected TimeLocked, got {other:?}"),
    }

    clock.set(1_000_000 + 24 * 3600 * 1000 + 1);
    assert_eq!(
        app.evaluate_cross_scope(&req_id).unwrap(),
        CrossScopeDecision::Approved { req_id: req_id.clone() }
    );
    let recs = app.records_since(0);
    assert!(recs
        .iter()
        .any(|r| r.event.kind == EventKind::Audit
            && r.event.payload["type"] == "cross_scope_executed"));
    // single-use
    match app.evaluate_cross_scope(&req_id).unwrap() {
        CrossScopeDecision::Rejected { reason, .. } => assert!(reason.contains("single-use")),
        other => panic!("expected Rejected, got {other:?}"),
    }
}

/// A co-sign referencing a fabricated req_id never counts toward quorum.
#[test]
fn ghost_cosign_ignored_insufficient_quorum() {
    let (app, _c) = test_app();
    let (b, s) = signed_action_body(&sk(0x11), json!({"action": "unlock_door"}), "n1", 1_000_000);
    let created = app.create_cross_scope("alice", &b, &s).unwrap();
    let req_id = created["req_id"].as_str().unwrap().to_string();

    let csig = sign_bytes(&sk(0x22), &cosign_message(&req_id, "unlock_door", "bob"));
    let (b2, s2) = signed_action_body(
        &sk(0x22),
        json!({"req_id": req_id, "action": "unlock_door", "cosign_sig": csig}),
        "n2",
        1_000_000,
    );
    app.submit_cosign("bob", &b2, &s2).unwrap();

    let ghost_id = "csr:999:unlock_door";
    let gsig = sign_bytes(&sk(0x33), &cosign_message(ghost_id, "unlock_door", "carol"));
    let (b3, s3) = signed_action_body(
        &sk(0x33),
        json!({"req_id": ghost_id, "action": "unlock_door", "cosign_sig": gsig}),
        "n3",
        1_000_000,
    );
    app.submit_cosign("carol", &b3, &s3).unwrap();

    match app.evaluate_cross_scope(&req_id).unwrap() {
        CrossScopeDecision::InsufficientQuorum { valid_signers, .. } => {
            assert_eq!(valid_signers, vec!["bob".to_string()]);
        }
        other => panic!("expected InsufficientQuorum, got {other:?}"),
    }
}

/// INVARIANT #1 at the API level: the request is a ledger fact FIRST and its
/// req_id embeds its own seq — so a co-sign can only ever be logged AFTER the
/// request it approves. The seq-bounded ordering is structural, not a check
/// that can be forgotten.
#[test]
fn cosign_ordering_is_structural_invariant_1() {
    let (app, _c) = test_app();
    let (b, s) =
        signed_action_body(&sk(0x11), json!({"action": "power_off_device"}), "n1", 1_000_000);
    let created = app.create_cross_scope("alice", &b, &s).unwrap();
    let req_id = created["req_id"].as_str().unwrap().to_string();
    assert_eq!(created["req_seq"], 1);
    let csig = sign_bytes(&sk(0x22), &cosign_message(&req_id, "power_off_device", "bob"));
    let (b2, s2) = signed_action_body(
        &sk(0x22),
        json!({"req_id": req_id, "action": "power_off_device", "cosign_sig": csig}),
        "n2",
        1_000_000,
    );
    let seq = app.submit_cosign("bob", &b2, &s2).unwrap();
    assert!(seq > created["req_seq"].as_u64().unwrap(), "co-sign must postdate request");
}

// ---------------------------------------------------------------------------
// Restarts, tamper, torn writes (on real files)
// ---------------------------------------------------------------------------

fn app_with_file(path: &std::path::Path) -> (Arc<App>, SharedTestClock) {
    let clock = SharedTestClock::new(1_000_000);
    let app = App::init_with_clock(
        test_config(),
        Box::new(FileStore::open(path).unwrap()),
        Box::new(clock.clone()),
    )
    .unwrap();
    (app, clock)
}

#[test]
fn restart_preserves_chain_and_rebuilds_state() {
    let dir = tmpdir("restart");
    let path = dir.join("ledger.jsonl");
    {
        let (app, _c) = app_with_file(&path);
        let (b, s) =
            signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
        app.ingest("test", &b, "alice", &s).unwrap();
        assert_eq!(app.last_seq(), 1);
    }
    let app2 = App::init_with_clock(
        test_config(),
        Box::new(FileStore::open(&path).unwrap()),
        Box::new(SharedTestClock::new(1_000_000)),
    )
    .unwrap();
    assert_eq!(app2.last_seq(), 1);
    let snap = app2.snapshot();
    assert_eq!(find(&snap, "alice")["liveness"], "alive", "state rebuilt from ledger");
    let (b2, s2) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n2", 1_000_000, json!({}));
    assert_eq!(app2.ingest("test", &b2, "alice", &s2).unwrap().seq, 2, "seq continues");
}

/// F-LOG-1 at boot: a modified ledger refuses to start the node.
#[test]
fn tampered_log_refuses_boot_f_log_1() {
    let dir = tmpdir("tamper");
    let path = dir.join("ledger.jsonl");
    {
        let (app, _c) = app_with_file(&path);
        for i in 0..2 {
            let (b, s) = signed_event_body(
                &sk(0x11),
                "alice",
                EventKind::Heartbeat,
                &format!("n{i}"),
                1_000_000,
                json!({"i": i}),
            );
            app.ingest("test", &b, "alice", &s).unwrap();
        }
    }
    let raw = std::fs::read_to_string(&path).unwrap();
    let tampered = raw.replace("\"i\":1", "\"i\":99");
    assert_ne!(raw, tampered, "test must actually change content");
    std::fs::write(&path, tampered).unwrap();
    let err = App::init_with_clock(
        test_config(),
        Box::new(FileStore::open(&path).unwrap()),
        Box::new(SharedTestClock::new(1_000_000)),
    )
    .unwrap_err();
    assert!(matches!(err, TempoError::Log(LogError::Integrity { .. })), "got {err:?}");
}

/// F-LOG-4 at boot: a torn tail is recovered, not fatal.
#[test]
fn torn_tail_boots_and_recovers_f_log_4() {
    let dir = tmpdir("torn");
    let path = dir.join("ledger.jsonl");
    {
        let (app, _c) = app_with_file(&path);
        for i in 0..3 {
            let (b, s) = signed_event_body(
                &sk(0x11),
                "alice",
                EventKind::Heartbeat,
                &format!("n{i}"),
                1_000_000,
                json!({}),
            );
            app.ingest("test", &b, "alice", &s).unwrap();
        }
    }
    let mut raw = std::fs::read_to_string(&path).unwrap();
    raw.truncate(raw.len() - 10);
    std::fs::write(&path, raw).unwrap();
    let app2 = App::init_with_clock(
        test_config(),
        Box::new(FileStore::open(&path).unwrap()),
        Box::new(SharedTestClock::new(1_000_000)),
    )
    .unwrap();
    let snap = app2.snapshot();
    assert_eq!(snap["ledger"]["torn_recovered"], 1);
    assert_eq!(snap["ledger"]["last_seq"], 2);
}

// ---------------------------------------------------------------------------
// Bus losses (invariants #3/#5) and liveness timing
// ---------------------------------------------------------------------------

#[test]
fn bus_loss_audit_recorded_in_ledger_f_bus_1_invariants_3_5() {
    let (app, _c) = test_app();
    {
        app.bus.lock().unwrap().subscribe("events", 1);
    }
    for i in 0..3 {
        let (b, s) = signed_event_body(
            &sk(0x11),
            "alice",
            EventKind::Heartbeat,
            &format!("n{i}"),
            1_000_000,
            json!({}),
        );
        app.ingest("test", &b, "alice", &s).unwrap();
    }
    assert_eq!(app.bus.lock().unwrap().loss_count("events"), 2, "drops counted");
    assert_eq!(app.loss_log.lock().unwrap().len(), 2, "callback wired (invariant #3)");
    assert_eq!(app.flush_loss_audit(), 2, "two loss reports flushed as one audit batch");
    assert!(app.loss_log.lock().unwrap().is_empty());
    let recs = app.records_since(0);
    let last = recs.last().unwrap();
    assert_eq!(last.event.kind, EventKind::Audit);
    assert_eq!(last.event.payload["type"], "bus_loss");
    assert_eq!(last.event.payload["losses"].as_array().unwrap().len(), 2);
}

#[test]
fn silence_progresses_to_dormant_and_freezes() {
    let (app, clock) = test_app();
    let (b, s) =
        signed_event_body(&sk(0x11), "alice", EventKind::Heartbeat, "n1", 1_000_000, json!({}));
    app.ingest("test", &b, "alice", &s).unwrap();
    clock.set(1_000_000 + 1_001);
    let tr = app.tick_state();
    assert!(tr.iter().any(|t| t.to == Liveness::Stale));
    clock.set(1_000_000 + 5_001);
    let tr2 = app.tick_state();
    assert!(tr2.iter().any(|t| t.to == Liveness::Dormant));
    let snap = app.snapshot();
    assert_eq!(find(&snap, "alice")["effective_authority"], "U0");
}

// ---------------------------------------------------------------------------
// Configuration boundary
// ---------------------------------------------------------------------------

/// U3 is refused at the config boundary — v1 does not carry that class.
#[test]
fn u3_refused_at_config_load() {
    let mut cfg = test_config();
    cfg.principals.push(principal_cfg("dave", 0x44, "U3"));
    let err = App::init_with_clock(
        cfg,
        Box::new(MemStore::new()),
        Box::new(SharedTestClock::new(1_000_000)),
    )
    .unwrap_err();
    match err {
        TempoError::Config(msg) => assert!(msg.contains("refused"), "msg: {msg}"),
        other => panic!("expected Config error, got {other:?}"),
    }
}

/// F-NET-1 runtime path: lease file → presence transitions with hysteresis.
#[test]
fn network_presence_poll_emits_and_damps() {
    let dir = tmpdir("net");
    let path = dir.join("leases");
    let now_s = 1_700_000_000u64;
    std::fs::write(
        &path,
        format!("{} aa:bb:cc:dd:ee:ff 192.168.1.50 laptop *\n", now_s + 3600),
    )
    .unwrap();
    let mut cfg = test_config();
    cfg.network_leases_path = Some(path.to_string_lossy().to_string());
    let app = App::init_with_clock(
        cfg,
        Box::new(MemStore::new()),
        Box::new(SharedTestClock::new(now_s * 1000)),
    )
    .unwrap();
    let n = app.poll_network().unwrap();
    assert_eq!(n, 1, "first evaluation: present transition");
    let n2 = app.poll_network().unwrap();
    assert_eq!(n2, 0, "stable state emits nothing");
}

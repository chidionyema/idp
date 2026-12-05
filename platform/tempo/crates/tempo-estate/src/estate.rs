//! # Estate node wiring
//!
//! Every operation of the node is a method on [`App`], synchronous and
//! testable; the HTTP layer is a thin adapter over it.
//!
//! Pipeline per ingest (order matters):
//!
//! 1. verify signature over the **exact body bytes** (invariant #2) — before
//!    any parsing;
//! 2. parse envelope, check nonce replay (F-AUTH-2) and timestamp window
//!    (F-AUTH-3);
//! 3. schema-validate (F-ING-1/2/3, F-TIME-2 flag);
//! 4. append to the ledger (the append-only fact);
//! 5. update liveness/authority state;
//! 6. publish to the bus (drops counted + reported, invariants #3/#5).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use tempo_adapters::network::{parse_dnsmasq_leases, PresenceEngine};
use tempo_core::bus::Bus;
use tempo_core::identity::{
    verify_bytes, verify_ingest_auth, AuthError, Keystore, NonceCache, AUTH_TS_WINDOW_MS,
    NONCE_CACHE_CAP,
};
use tempo_core::log::{sha256_hex, Ledger, LogError, LogStore};
use tempo_core::policy::{
    authorize, classify, cosign_message, CrossScopeDecision, CoSign, CrossScopeRequest,
    PolicyEngine,
};
use tempo_core::schema::{
    flag_future_device_ts, validate_ingest, Event, EventKind, SchemaError,
};
use tempo_core::state::{Authority, StateEngine, StateTransition};
use tempo_core::timeutil::{system_now_ms, TimeSource, TrustedClock};

/// Hard cap for authenticated request bodies (envelope + 64 KiB payload).
pub const MAX_BODY_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrincipalCfg {
    pub id: String,
    pub pubkey_hex: String,
    pub granted: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Config {
    pub node_id: String,
    pub listen: String,
    pub log_path: String,
    /// Hex Ed25519 seed for the node's checkpoint-signing key. If absent, the
    /// key is derived deterministically from `node_id` (development mode).
    #[serde(default)]
    pub node_seed_hex: Option<String>,
    #[serde(default = "default_checkpoint_every")]
    pub checkpoint_every: u64,
    #[serde(default = "default_stale_after")]
    pub stale_after_ms: u64,
    #[serde(default = "default_dormant_after")]
    pub dormant_after_ms: u64,
    #[serde(default = "default_backstep")]
    pub max_backstep_ms: u64,
    #[serde(default = "default_skew")]
    pub device_ts_skew_ms: u64,
    #[serde(default = "default_quorum")]
    pub quorum: usize,
    #[serde(default = "default_time_lock")]
    pub time_lock_ms: u64,
    #[serde(default = "default_bus_cap")]
    pub bus_queue_capacity: usize,
    /// Optional dnsmasq lease file → network presence adapter (F-NET-1).
    #[serde(default)]
    pub network_leases_path: Option<String>,
    pub principals: Vec<PrincipalCfg>,
}

fn default_checkpoint_every() -> u64 {
    100
}
fn default_stale_after() -> u64 {
    30 * 60 * 1000
}
fn default_dormant_after() -> u64 {
    24 * 60 * 60 * 1000
}
fn default_backstep() -> u64 {
    2_000
}
fn default_skew() -> u64 {
    10 * 60 * 1000
}
fn default_quorum() -> usize {
    2
}
fn default_time_lock() -> u64 {
    24 * 60 * 60 * 1000
}
fn default_bus_cap() -> usize {
    256
}

impl Config {
    pub fn load(path: &str) -> Result<Config, TempoError> {
        let raw = std::fs::read_to_string(path)
            .map_err(|e| TempoError::Config(format!("read {path}: {e}")))?;
        serde_json::from_str(&raw).map_err(|e| TempoError::Config(format!("parse {path}: {e}")))
    }
}

#[derive(Debug)]
pub enum TempoError {
    Config(String),
    Io(String),
    Log(LogError),
    Auth(AuthError),
    Schema(SchemaError),
    Policy(String),
}

impl std::fmt::Display for TempoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Config(e) => write!(f, "configuration: {e}"),
            Self::Io(e) => write!(f, "i/o: {e}"),
            Self::Log(e) => write!(f, "ledger: {e}"),
            Self::Auth(e) => write!(f, "authentication: {e}"),
            Self::Schema(e) => write!(f, "schema: {e}"),
            Self::Policy(e) => write!(f, "policy: {e}"),
        }
    }
}

impl std::error::Error for TempoError {}

impl From<LogError> for TempoError {
    fn from(e: LogError) -> Self {
        Self::Log(e)
    }
}
impl From<AuthError> for TempoError {
    fn from(e: AuthError) -> Self {
        Self::Auth(e)
    }
}
impl From<SchemaError> for TempoError {
    fn from(e: SchemaError) -> Self {
        Self::Schema(e)
    }
}
impl From<std::io::Error> for TempoError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.to_string())
    }
}

/// Event-id dedupe (F-ING-1): duplicate deliveries return the original seq
/// with `duplicated: true` instead of double-logging.
struct DedupeCache {
    map: HashMap<String, u64>,
    order: VecDeque<String>,
    cap: usize,
}

impl DedupeCache {
    fn new(cap: usize) -> Self {
        Self { map: HashMap::new(), order: VecDeque::new(), cap }
    }
    fn seen(&self, id: &str) -> Option<u64> {
        self.map.get(id).copied()
    }
    fn insert(&mut self, id: &str, seq: u64) {
        if self.map.insert(id.to_string(), seq).is_none() {
            self.order.push_back(id.to_string());
        }
        while self.order.len() > self.cap {
            if let Some(old) = self.order.pop_front() {
                self.map.remove(&old);
            }
        }
    }
}

#[derive(Debug, Serialize)]
pub struct IngestOutcome {
    pub seq: u64,
    pub kind: String,
    pub duplicated: bool,
    pub state_transitions: Vec<StateTransition>,
}

pub struct App {
    pub config: Config,
    pub keys: Keystore,
    /// INVARIANT #5 consumer: (topic, cumulative count) batches awaiting the
    /// audit ledger. Wired into the bus at construction (invariant #3).
    pub loss_log: Arc<Mutex<Vec<String>>>,
    clock: Mutex<Box<dyn TimeSource + Send>>,
    ledger: Mutex<Ledger>,
    state: Mutex<StateEngine>,
    policy: Mutex<PolicyEngine>,
    pub bus: Mutex<Bus>,
    nonce: Mutex<NonceCache>,
    dedupe: Mutex<DedupeCache>,
    presence: Mutex<PresenceEngine>,
}

impl std::fmt::Debug for App {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("App")
            .field("node_id", &self.config.node_id)
            .field("last_seq", &self.last_seq())
            .finish()
    }
}

impl App {
    /// Production init with the real system clock.
    pub fn init(config: Config, store: Box<dyn LogStore>) -> Result<Arc<App>, TempoError> {
        let clock = TrustedClock::new(config.max_backstep_ms);
        Self::init_with_clock(config, store, Box::new(clock))
    }

    /// Init with an injected time source (tests, or a hardware RTC backend).
    ///
    /// Any integrity failure in the existing ledger refuses the boot — the
    /// node never continues on a chain it cannot trust (F-LOG-1..4).
    pub fn init_with_clock(
        config: Config,
        store: Box<dyn LogStore>,
        clock: Box<dyn TimeSource + Send>,
    ) -> Result<Arc<App>, TempoError> {
        if !tempo_core::schema::valid_principal_id(&config.node_id) {
            return Err(TempoError::Config(format!("invalid node_id `{}`", config.node_id)));
        }
        if config.quorum == 0 {
            return Err(TempoError::Config("quorum must be >= 1".into()));
        }
        let node_sk = match &config.node_seed_hex {
            Some(seed_hex) => {
                let raw = hex::decode(seed_hex)
                    .map_err(|e| TempoError::Config(format!("node_seed_hex: {e}")))?;
                let arr: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
                    TempoError::Config("node_seed_hex must be 32 bytes (64 hex chars)".into())
                })?;
                ed25519_dalek::SigningKey::from_bytes(&arr)
            }
            // Development fallback: derive from node id. Documented; config
            // should pin a real seed for anything beyond a demo.
            None => {
                let digest = sha256_hex(config.node_id.as_bytes());
                let mut arr = [0u8; 32];
                for (i, b) in hex::decode(&digest).unwrap().into_iter().enumerate() {
                    arr[i] = b;
                }
                ed25519_dalek::SigningKey::from_bytes(&arr)
            }
        };
        let mut keys = Keystore::new();
        let mut state = StateEngine::new(config.stale_after_ms, config.dormant_after_ms);
        for p in &config.principals {
            let raw = hex::decode(&p.pubkey_hex)
                .map_err(|e| TempoError::Config(format!("principal {} pubkey: {e}", p.id)))?;
            let arr: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
                TempoError::Config(format!(
                    "principal {} pubkey must be 32 bytes (64 hex chars)",
                    p.id
                ))
            })?;
            let vk = ed25519_dalek::VerifyingKey::from_bytes(&arr)
                .map_err(|e| TempoError::Config(format!("principal {} pubkey: {e}", p.id)))?;
            keys.insert(&p.id, vk);
            // U3 (and anything else) refused right here, at the config boundary.
            let granted = Authority::parse(&p.granted)
                .map_err(|e| TempoError::Config(format!("principal {}: {e}", p.id)))?;
            state.register(&p.id, granted);
        }
        let ledger = Ledger::open(
            store,
            node_sk,
            config.node_id.clone(),
            config.checkpoint_every,
            Box::new(system_now_ms),
        )?;
        // Rebuild liveness from the ledger so a restart doesn't forget what
        // the node knew before it died.
        for rec in ledger.records() {
            if matches!(
                rec.event.kind,
                EventKind::Heartbeat | EventKind::Presence | EventKind::Observation | EventKind::Anomaly
            ) {
                let _ = state.on_event(&rec.event);
            }
        }
        let loss_log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = loss_log.clone();
        let bus = Bus::new(Arc::new(move |topic: &str, count: u64| {
            sink.lock().expect("loss log lock").push(format!("{topic}:{count}"));
        }));
        Ok(Arc::new(Self {
            bus: Mutex::new(bus),
            loss_log,
            clock: Mutex::new(clock),
            ledger: Mutex::new(ledger),
            state: Mutex::new(state),
            policy: Mutex::new(PolicyEngine::new(config.quorum, config.time_lock_ms)),
            nonce: Mutex::new(NonceCache::new(NONCE_CACHE_CAP)),
            dedupe: Mutex::new(DedupeCache::new(4096)),
            presence: Mutex::new(PresenceEngine::new()),
            keys,
            config,
        }))
    }

    /// Authenticated ingest from any adapter (BLE gateway, network probe,
    /// manual entry). Returns the ledger seq of the fact.
    pub fn ingest(
        &self,
        source: &str,
        body: &[u8],
        principal: &str,
        sig_hex: &str,
    ) -> Result<IngestOutcome, TempoError> {
        if body.len() > MAX_BODY_BYTES {
            return Err(TempoError::Schema(SchemaError::PayloadTooLarge {
                len: body.len(),
                max: MAX_BODY_BYTES,
            }));
        }
        // INVARIANT #2: verify over the exact bytes on the wire — BEFORE any
        // parsing. There is no code path that verifies a re-serialization.
        let env = verify_ingest_auth(&self.keys, principal, body, sig_hex)?;
        let now = { self.clock.lock().expect("clock").now() };
        self.nonce
            .lock()
            .expect("nonce")
            .check_and_insert(&env.nonce, env.ts, now.ts_ms)?;
        let mut ev = env.event;
        ev.source = source.to_string(); // the authenticated path is authoritative
        validate_ingest(&ev)?;
        // F-ING-1: duplicate suppression on an optional caller event_id.
        let event_id =
            ev.payload.get("event_id").and_then(Value::as_str).map(str::to_string);
        if let Some(id) = &event_id {
            if let Some(prev_seq) = self.dedupe.lock().expect("dedupe").seen(id) {
                return Ok(IngestOutcome {
                    seq: prev_seq,
                    kind: ev.kind.as_str().to_string(),
                    duplicated: true,
                    state_transitions: Vec::new(),
                });
            }
        }
        // F-TIME-2: future device time flags the record, never rejects it.
        flag_future_device_ts(&mut ev, now.ts_ms, self.config.device_ts_skew_ms);
        let seq = self.ledger.lock().expect("ledger").append(ev.clone())?;
        if let Some(id) = &event_id {
            self.dedupe.lock().expect("dedupe").insert(id, seq);
        }
        let mut transitions = self.state.lock().expect("state").on_event(&ev);
        transitions.extend(self.state.lock().expect("state").tick(now.ts_ms));
        self.bus.lock().expect("bus").publish(
            "events",
            json!({"seq": seq, "kind": ev.kind.as_str(), "principal": ev.principal}),
        );
        Ok(IngestOutcome {
            seq,
            kind: ev.kind.as_str().to_string(),
            duplicated: false,
            state_transitions: transitions,
        })
    }

    /// Engine-internal observation (network presence probe, watchdog): no
    /// remote authentication by definition, but the same validation, ledger
    /// and state path. `ts` is overwritten with trusted receive time.
    pub fn observe_internal(&self, mut ev: Event) -> Result<u64, TempoError> {
        validate_ingest(&ev)?;
        let now = { self.clock.lock().expect("clock").now() };
        ev.ts = now.ts_ms;
        flag_future_device_ts(&mut ev, now.ts_ms, self.config.device_ts_skew_ms);
        let seq = self.ledger.lock().expect("ledger").append(ev.clone())?;
        let mut transitions = self.state.lock().expect("state").on_event(&ev);
        transitions.extend(self.state.lock().expect("state").tick(now.ts_ms));
        self.bus.lock().expect("bus").publish(
            "events",
            json!({"seq": seq, "kind": ev.kind.as_str(), "principal": ev.principal}),
        );
        Ok(seq)
    }

    /// Verify an authenticated API body (command / cosign / cross-scope) and
    /// return the parsed request. Same invariant #2 ordering as ingest.
    pub fn verify_api_auth<T: DeserializeOwned>(
        &self,
        principal: &str,
        body: &[u8],
        sig_hex: &str,
    ) -> Result<T, TempoError> {
        let Some(vk) = self.keys.get(principal) else {
            return Err(TempoError::Auth(AuthError::UnknownPrincipal(principal.to_string())));
        };
        verify_bytes(vk, body, sig_hex)?;
        serde_json::from_slice(body)
            .map_err(|e| TempoError::Auth(AuthError::Malformed(e.to_string())))
    }

    /// Authorized command execution decision. The action-bound challenge IS
    /// the signed body (action + nonce + ts inside the signed bytes), which
    /// is the v1 Ed25519 realization of the spec's FIDO2 action-bound
    /// challenge; hardware authenticators are the physical-spike item.
    pub fn command(
        &self,
        principal: &str,
        body: &[u8],
        sig_hex: &str,
    ) -> Result<Value, TempoError> {
        #[derive(Deserialize)]
        struct CommandBody {
            action: String,
            nonce: String,
            ts: u64,
        }
        let parsed: CommandBody = self.verify_api_auth(principal, body, sig_hex)?;
        let now = { self.clock.lock().expect("clock").now() };
        self.nonce
            .lock()
            .expect("nonce")
            .check_and_insert(&parsed.nonce, parsed.ts, now.ts_ms)?;
        let class = classify(&parsed.action);
        let decision = match class {
            Some(c) => {
                let st = self.state.lock().expect("state");
                authorize(&st, principal, c)
            }
            None => tempo_core::policy::Decision {
                allowed: false,
                reason: format!("unknown action `{}` — fail-closed", parsed.action),
            },
        };
        self.ledger.lock().expect("ledger").append(Event {
            ts: now.ts_ms,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "api".to_string(),
            kind: EventKind::Audit,
            scope: String::new(),
            payload: json!({
                "type": "command",
                "action": parsed.action,
                "allowed": decision.allowed,
                "reason": decision.reason,
            }),
        })?;
        Ok(json!({
            "approved": decision.allowed,
            "reason": decision.reason,
            "action_class": class.map(|c| serde_json::to_value(c).unwrap()),
        }))
    }

    /// Log a cross-scope request. The request is a ledger fact BEFORE any
    /// co-sign can exist: req_id embeds the request's own seq, which is what
    /// makes invariant #1 enforceable at the API level too.
    pub fn create_cross_scope(
        &self,
        from_principal: &str,
        body: &[u8],
        sig_hex: &str,
    ) -> Result<Value, TempoError> {
        #[derive(Deserialize)]
        struct CreateBody {
            action: String,
            nonce: String,
            ts: u64,
        }
        let parsed: CreateBody = self.verify_api_auth(from_principal, body, sig_hex)?;
        let now = { self.clock.lock().expect("clock").now() };
        self.nonce
            .lock()
            .expect("nonce")
            .check_and_insert(&parsed.nonce, parsed.ts, now.ts_ms)?;
        let seq = self.ledger.lock().expect("ledger").append(Event {
            ts: now.ts_ms,
            device_ts: None,
            low_time_confidence: false,
            principal: from_principal.to_string(),
            source: "api".to_string(),
            kind: EventKind::CrossScopeRequest,
            scope: String::new(),
            payload: json!({"action": parsed.action}),
        })?;
        let req_id = format!("csr:{seq}:{}", parsed.action);
        Ok(json!({
            "req_id": req_id,
            "req_seq": seq,
            "action": parsed.action,
            "execute_at_ms": now.ts_ms + self.config.time_lock_ms,
        }))
    }

    /// Submit a co-sign for a pending cross-scope request. The canonical
    /// co-sign signature is validated before it enters the ledger — garbage
    /// co-signs never become facts.
    pub fn submit_cosign(
        &self,
        principal: &str,
        body: &[u8],
        sig_hex: &str,
    ) -> Result<u64, TempoError> {
        #[derive(Deserialize)]
        struct CosignBody {
            req_id: String,
            action: String,
            cosign_sig: String,
            nonce: String,
            ts: u64,
        }
        let parsed: CosignBody = self.verify_api_auth(principal, body, sig_hex)?;
        let now = { self.clock.lock().expect("clock").now() };
        self.nonce
            .lock()
            .expect("nonce")
            .check_and_insert(&parsed.nonce, parsed.ts, now.ts_ms)?;
        let Some(vk) = self.keys.get(principal) else {
            return Err(TempoError::Auth(AuthError::UnknownPrincipal(principal.to_string())));
        };
        verify_bytes(
            vk,
            &cosign_message(&parsed.req_id, &parsed.action, principal),
            &parsed.cosign_sig,
        )?;
        let seq = self.ledger.lock().expect("ledger").append(Event {
            ts: now.ts_ms,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "api".to_string(),
            kind: EventKind::CoSign,
            scope: String::new(),
            payload: json!({
                "req_id": parsed.req_id,
                "action": parsed.action,
                "sig": parsed.cosign_sig,
            }),
        })?;
        Ok(seq)
    }

    /// Evaluate a cross-scope request: quorum (seq-bounded co-signs, invariant
    /// #1) + 24 h time-lock on trusted time.
    pub fn evaluate_cross_scope(&self, req_id: &str) -> Result<CrossScopeDecision, TempoError> {
        let parts: Vec<&str> = req_id.splitn(3, ':').collect();
        if parts.len() != 3 || parts[0] != "csr" {
            return Err(TempoError::Policy(format!("malformed req_id `{req_id}`")));
        }
        let req_seq: u64 = parts[1]
            .parse()
            .map_err(|_| TempoError::Policy(format!("malformed seq in `{req_id}`")))?;
        let action = parts[2].to_string();
        let (req, cosigns) = {
            let led = self.ledger.lock().expect("ledger");
            let rec = led
                .records()
                .iter()
                .find(|r| r.seq == req_seq)
                .ok_or_else(|| TempoError::Policy(format!("no ledger record at seq {req_seq}")))?;
            if rec.event.kind != EventKind::CrossScopeRequest
                || rec.event.payload.get("action").and_then(Value::as_str) != Some(action.as_str())
            {
                return Err(TempoError::Policy(format!(
                    "record at seq {req_seq} is not the request `{req_id}`"
                )));
            }
            let req = CrossScopeRequest {
                req_id: req_id.to_string(),
                req_seq,
                from_principal: rec.event.principal.clone(),
                from_scope: if rec.event.scope.is_empty() {
                    format!("personal:{}", rec.event.principal)
                } else {
                    rec.event.scope.clone()
                },
                to_scope: "estate".to_string(),
                action,
                requested_ts_ms: rec.event.ts,
            };
            let cosigns: Vec<CoSign> = led
                .records()
                .iter()
                .filter(|r| {
                    r.event.kind == EventKind::CoSign
                        && r.event.payload.get("req_id").and_then(Value::as_str) == Some(req_id)
                })
                .map(|r| CoSign {
                    log_seq: r.seq,
                    signer: r.event.principal.clone(),
                    sig_hex: r
                        .event
                        .payload
                        .get("sig")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                })
                .collect();
            (req, cosigns)
        };
        let decision = {
            let mut pol = self.policy.lock().expect("policy");
            let mut clock = self.clock.lock().expect("clock");
            pol.execute_cross_scope(&req, &cosigns, &self.keys, &mut **clock)
        };
        if let CrossScopeDecision::Approved { .. } = &decision {
            let now = { self.clock.lock().expect("clock").now() };
            self.ledger.lock().expect("ledger").append(Event {
                ts: now.ts_ms,
                device_ts: None,
                low_time_confidence: false,
                principal: self.config.node_id.clone(),
                source: "estate".to_string(),
                kind: EventKind::Audit,
                scope: String::new(),
                payload: json!({"type": "cross_scope_executed", "req_id": req_id}),
            })?;
        }
        Ok(decision)
    }

    /// Advance time-driven state; publishes transitions on the bus.
    pub fn tick_state(&self) -> Vec<StateTransition> {
        let now = { self.clock.lock().expect("clock").now() };
        let transitions = self.state.lock().expect("state").tick(now.ts_ms);
        for t in &transitions {
            let v = serde_json::to_value(t).unwrap_or(Value::Null);
            self.bus.lock().expect("bus").publish("state", v);
        }
        transitions
    }

    /// Poll the network presence adapter (when configured).
    pub fn poll_network(&self) -> Result<usize, TempoError> {
        let Some(path) = &self.config.network_leases_path else { return Ok(0) };
        let raw = std::fs::read_to_string(path)
            .map_err(|e| TempoError::Io(format!("leases {path}: {e}")))?;
        let now = { self.clock.lock().expect("clock").now() };
        let events = {
            let mut pe = self.presence.lock().expect("presence");
            pe.evaluate(now.ts_ms, &parse_dnsmasq_leases(&raw), &[])
        };
        let mut n = 0usize;
        for ev in events {
            self.observe_internal(ev)?;
            n += 1;
        }
        Ok(n)
    }

    /// INVARIANT #5 sink: bus losses are recorded in the audit ledger, not
    /// just printed. Called periodically and on demand.
    pub fn flush_loss_audit(&self) -> usize {
        let losses: Vec<String> = {
            let mut ll = self.loss_log.lock().expect("loss log");
            std::mem::take(&mut *ll)
        };
        if losses.is_empty() {
            return 0;
        }
        let n = losses.len();
        let now = { self.clock.lock().expect("clock").now() };
        let res = self.ledger.lock().expect("ledger").append(Event {
            ts: now.ts_ms,
            device_ts: None,
            low_time_confidence: false,
            principal: self.config.node_id.clone(),
            source: "bus".to_string(),
            kind: EventKind::Audit,
            scope: String::new(),
            payload: json!({"type": "bus_loss", "losses": losses}),
        });
        if res.is_err() {
            // Ledger refused (storage): the counts remain visible in
            // bus.loss_counts; nothing is silently lost.
            eprintln!("[tempo] warning: bus-loss audit could not be appended");
        }
        self.bus
            .lock()
            .expect("bus")
            .publish("audit", json!({"type": "bus_loss", "batches": n}));
        n
    }

    pub fn snapshot(&self) -> Value {
        let now = { self.clock.lock().expect("clock").now() };
        let led = self.ledger.lock().expect("ledger");
        let st = self.state.lock().expect("state");
        let bus = self.bus.lock().expect("bus");
        let principals: Vec<Value> = st
            .all()
            .iter()
            .map(|p| {
                json!({
                    "id": p.principal,
                    "granted": p.granted.as_str(),
                    "liveness": p.liveness,
                    "effective_authority": st.effective_authority(&p.principal).as_str(),
                    "last_seen_ms": p.last_seen_ms,
                    "anomaly_reasons": p.anomaly_reasons,
                    "frozen": p.frozen,
                    "demoted": p.demoted,
                })
            })
            .collect();
        let recent: Vec<Value> = led
            .records()
            .iter()
            .rev()
            .take(20)
            .map(|r| {
                json!({
                    "seq": r.seq,
                    "ts": r.event.ts,
                    "kind": r.event.kind.as_str(),
                    "principal": r.event.principal,
                    "source": r.event.source,
                    "low_time_confidence": r.event.low_time_confidence,
                    "payload": r.event.payload,
                })
            })
            .collect();
        json!({
            "node_id": self.config.node_id,
            "version": tempo_core::VERSION,
            "time": {"ts": now.ts_ms, "confidence": now.confidence.as_str()},
            "ledger": {
                "last_seq": led.last_seq(),
                "records": led.len(),
                "torn_recovered": led.torn_recovered(),
                "refused": led.refused_reason(),
            },
            "bus": {"loss_counts": bus.loss_counts(), "total_dropped": bus.total_dropped()},
            "principals": principals,
            "recent": recent,
        })
    }

    pub fn health(&self) -> Value {
        let now = { self.clock.lock().expect("clock").now() };
        let led = self.ledger.lock().expect("ledger");
        json!({
            "ok": led.refused_reason().is_none(),
            "node_id": self.config.node_id,
            "last_seq": led.last_seq(),
            "time_confidence": now.confidence.as_str(),
        })
    }

    pub fn records_since(&self, since: u64) -> Vec<tempo_core::log::Record> {
        self.ledger.lock().expect("ledger").records_since(since)
    }

    pub fn last_seq(&self) -> u64 {
        self.ledger.lock().expect("ledger").last_seq()
    }

    pub fn final_checkpoint(&self) -> Result<u64, LogError> {
        self.ledger.lock().expect("ledger").final_checkpoint()
    }
}

/// Keep the AUTH window import referenced even if config tunes change; the
/// constant documents the window in one place.
#[allow(dead_code)]
pub const AUTH_WINDOW_DOC: u64 = AUTH_TS_WINDOW_MS;

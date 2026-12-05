//! # Append-only hash-chain ledger (spec §6)
//!
//! A JSONL file where every record is hash-chained to its predecessor:
//!
//! `hash = sha256(canonical_json(record_without_hash_and_sig))`, with
//! `prev_hash` linking records and `GENESIS` seeding the chain. `serde_json`
//! maps are B-tree ordered, so serialization is canonical across runs.
//!
//! Failure-mode coverage (each maps to a named test):
//!
//! - F-LOG-1 tamper — recomputed hash mismatch refuses boot; a *fully
//!   rewritten* chain with recomputed hashes is still refused because signed
//!   checkpoints can't be forged without the node key.
//! - F-LOG-2 delete — sequence gaps refuse boot.
//! - F-LOG-3 insert / reorder — chain-link mismatches refuse boot.
//! - F-LOG-4 torn write — a torn final line is recovered (truncated) at load
//!   and counted; a *mid-file* unparseable line is corruption and refuses.
//!   Storage failure on append rolls back the partial line and the ledger
//!   refuses further writes (fail-closed) instead of continuing on a broken
//!   chain.
//!
//! Signed checkpoints every N records anchor the chain off-node (the
//! checkpoint signature is produced by the node key and re-verified on load).

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::schema::{Event, EventKind};

/// Seed value for `prev_hash` of the first record.
pub const GENESIS_HASH: &str = "GENESIS";

/// One ledger line: a schema event wrapped with chain fields.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Record {
    pub seq: u64,
    #[serde(flatten)]
    pub event: Event,
    pub prev_hash: String,
    pub hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
}

/// Canonical serialization: serde_json maps are B-tree ordered by default, so
/// `Value::to_string()` is byte-stable across runs and platforms.
pub fn canonical_json(v: &Value) -> String {
    v.to_string()
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

/// The hash input excludes `hash` itself and the checkpoint signature — both
/// are metadata ABOUT the record, not part of it.
pub fn hash_record(r: &Record) -> String {
    let mut v = serde_json::to_value(r).expect("record always serializes");
    if let Value::Object(ref mut m) = v {
        m.remove("hash");
        m.remove("sig");
    }
    sha256_hex(canonical_json(&v).as_bytes())
}

#[derive(Clone, Debug)]
pub enum LogError {
    Integrity { seq: u64, reason: String },
    Io(String),
    Serialization(String),
    Refused(String),
}

impl std::fmt::Display for LogError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Integrity { seq, reason } => {
                write!(f, "ledger integrity failure at seq {seq}: {reason}")
            }
            Self::Io(e) => write!(f, "ledger i/o: {e}"),
            Self::Serialization(e) => write!(f, "ledger serialization: {e}"),
            Self::Refused(r) => write!(f, "ledger refused: {r}"),
        }
    }
}

impl std::error::Error for LogError {}

/// Storage abstraction so disk-full, torn writes and tampering are all
/// testable deterministically.
pub trait LogStore: Send {
    /// Append one line (the `\n` is added here) and make it durable.
    fn write_line(&mut self, line: &str) -> io::Result<()>;
    /// Roll back to a byte offset (used when a write fails mid-flight).
    fn truncate_to(&mut self, len: u64) -> io::Result<()>;
    fn read_all(&mut self) -> io::Result<String>;
    fn len_bytes(&self) -> u64;
}

/// Real on-disk store: append + fsync per record.
pub struct FileStore {
    file: File,
}

impl FileStore {
    pub fn open(path: &Path) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir)?;
            }
        }
        let file = OpenOptions::new().create(true).append(true).read(true).open(path)?;
        Ok(Self { file })
    }
}

impl LogStore for FileStore {
    fn write_line(&mut self, line: &str) -> io::Result<()> {
        self.file.write_all(line.as_bytes())?;
        self.file.write_all(b"\n")?;
        self.file.sync_data()?;
        Ok(())
    }

    fn truncate_to(&mut self, len: u64) -> io::Result<()> {
        self.file.set_len(len)?;
        self.file.sync_data()?;
        self.file.seek(SeekFrom::End(0))?;
        Ok(())
    }

    fn read_all(&mut self) -> io::Result<String> {
        let mut s = String::new();
        self.file.seek(SeekFrom::Start(0))?;
        self.file.read_to_string(&mut s)?;
        self.file.seek(SeekFrom::End(0))?;
        Ok(s)
    }

    fn len_bytes(&self) -> u64 {
        self.file.metadata().map(|m| m.len()).unwrap_or(0)
    }
}

/// In-memory store with an optional byte budget. `fail_after` simulates
/// ENOSPC atomically: when a line would not fully fit, the whole write fails
/// and nothing lands (matching the rollback contract).
pub struct MemStore {
    buf: Vec<u8>,
    fail_after: Option<usize>,
}

impl MemStore {
    pub fn new() -> Self {
        Self { buf: Vec::new(), fail_after: None }
    }
    pub fn with_fail_after(cap_bytes: usize) -> Self {
        Self { buf: Vec::new(), fail_after: Some(cap_bytes) }
    }
    /// Seed with raw file content (tamper / torn-write tests).
    pub fn from_content(content: &str) -> Self {
        Self { buf: content.as_bytes().to_vec(), fail_after: None }
    }
}

impl Default for MemStore {
    fn default() -> Self {
        Self::new()
    }
}

impl LogStore for MemStore {
    fn write_line(&mut self, line: &str) -> io::Result<()> {
        let need = line.len() + 1;
        if let Some(cap) = self.fail_after {
            if self.buf.len() + need > cap {
                return Err(io::Error::new(io::ErrorKind::StorageFull, "simulated disk full"));
            }
        }
        self.buf.extend_from_slice(line.as_bytes());
        self.buf.push(b'\n');
        Ok(())
    }

    fn truncate_to(&mut self, len: u64) -> io::Result<()> {
        let l = (len as usize).min(self.buf.len());
        self.buf.truncate(l);
        Ok(())
    }

    fn read_all(&mut self) -> io::Result<String> {
        String::from_utf8(self.buf.clone())
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    fn len_bytes(&self) -> u64 {
        self.buf.len() as u64
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct VerifyReport {
    pub records: usize,
    pub checkpoints: usize,
    pub torn_recovered: usize,
}

/// The ledger. Owns the node signing key (checkpoints), the store, and the
/// in-memory index of verified records.
pub struct Ledger {
    store: Box<dyn LogStore>,
    records: Vec<Record>,
    last_hash: String,
    node_sk: SigningKey,
    node_vk: VerifyingKey,
    node_id: String,
    checkpoint_every: u64,
    torn_recovered: usize,
    refused: Option<String>,
    now_fn: Box<dyn Fn() -> u64 + Send>,
}

impl std::fmt::Debug for Ledger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ledger")
            .field("last_seq", &self.last_seq())
            .field("records", &self.records.len())
            .field("torn_recovered", &self.torn_recovered)
            .field("refused", &self.refused)
            .finish()
    }
}

impl Ledger {
    /// Open (or create) a ledger, loading and verifying everything already on
    /// storage. Any integrity failure refuses the boot — the caller must not
    /// continue on a chain it cannot trust.
    pub fn open(
        store: Box<dyn LogStore>,
        node_sk: SigningKey,
        node_id: String,
        checkpoint_every: u64,
        now_fn: Box<dyn Fn() -> u64 + Send>,
    ) -> Result<Self, LogError> {
        let node_vk = node_sk.verifying_key();
        let mut led = Self {
            store,
            records: Vec::new(),
            last_hash: GENESIS_HASH.to_string(),
            node_sk,
            node_vk,
            node_id,
            checkpoint_every,
            torn_recovered: 0,
            refused: None,
            now_fn,
        };
        led.load_and_verify()?;
        Ok(led)
    }

    fn load_and_verify(&mut self) -> Result<(), LogError> {
        let raw = self.store.read_all().map_err(|e| LogError::Io(e.to_string()))?;
        if raw.is_empty() {
            return Ok(());
        }
        let mut lines: Vec<&str> = raw.lines().collect();
        // F-LOG-4 (torn write): a final line without its newline never made it
        // to disk durably — drop it and count the recovery.
        if !raw.ends_with('\n') {
            if let Some(last) = lines.pop() {
                if !last.trim().is_empty() {
                    self.torn_recovered += 1;
                }
            }
        }
        let total = lines.len();
        let mut prev = GENESIS_HASH.to_string();
        let mut expected_seq: u64 = 1;
        for (i, line) in lines.iter().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            let rec: Record = match serde_json::from_str(line) {
                Ok(r) => r,
                Err(e) => {
                    // Only the LAST line may be unparseable-and-recoverable;
                    // mid-file garbage is corruption, not a torn tail.
                    if i + 1 == total {
                        self.torn_recovered += 1;
                        break;
                    }
                    return Err(LogError::Integrity {
                        seq: expected_seq,
                        reason: format!("unparseable record at file position {}: {e}", i + 1),
                    });
                }
            };
            if rec.seq != expected_seq {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: format!(
                        "expected seq {expected_seq}: sequence gap or duplication (F-LOG-2 delete / F-LOG-3 insert)"
                    ),
                });
            }
            if rec.prev_hash != prev {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: "record does not extend the verified chain (F-LOG-3 reorder/insert or F-LOG-2 delete)"
                        .to_string(),
                });
            }
            let h = hash_record(&rec);
            if h != rec.hash {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: "record hash mismatch: content was modified after commit (F-LOG-1 tamper)"
                        .to_string(),
                });
            }
            if rec.event.kind == EventKind::Checkpoint {
                self.verify_checkpoint(&rec)?;
            }
            prev = rec.hash.clone();
            expected_seq += 1;
            self.records.push(rec);
        }
        self.last_hash = prev;
        Ok(())
    }

    fn verify_checkpoint(&self, rec: &Record) -> Result<(), LogError> {
        let upto = rec
            .event
            .payload
            .get("upto_seq")
            .and_then(Value::as_u64)
            .ok_or_else(|| LogError::Integrity {
                seq: rec.seq,
                reason: "checkpoint record without upto_seq".to_string(),
            })?;
        if upto != rec.seq {
            return Err(LogError::Integrity {
                seq: rec.seq,
                reason: format!("checkpoint upto_seq {upto} does not match its own seq {}", rec.seq),
            });
        }
        let sig_hex = rec.sig.clone().ok_or_else(|| LogError::Integrity {
            seq: rec.seq,
            reason: "checkpoint record without signature".to_string(),
        })?;
        let raw = hex::decode(sig_hex).map_err(|_| LogError::Integrity {
            seq: rec.seq,
            reason: "checkpoint signature is not hex".to_string(),
        })?;
        let arr: [u8; 64] = raw.as_slice().try_into().map_err(|_| LogError::Integrity {
            seq: rec.seq,
            reason: "checkpoint signature has wrong length".to_string(),
        })?;
        let sig = Signature::from_bytes(&arr);
        if self.node_vk.verify(rec.hash.as_bytes(), &sig).is_err() {
            return Err(LogError::Integrity {
                seq: rec.seq,
                reason: "checkpoint signature does not verify: log was rewritten (F-LOG-1)".to_string(),
            });
        }
        Ok(())
    }

    /// Append one event; returns its sequence number. On storage failure the
    /// partial line is rolled back and the ledger refuses all further writes —
    /// a ledger that "skipped" a failed append would be a silent fork.
    pub fn append(&mut self, ev: Event) -> Result<u64, LogError> {
        if let Some(reason) = &self.refused {
            return Err(LogError::Refused(reason.clone()));
        }
        let seq = self.last_seq() + 1;
        let mut rec = Record {
            seq,
            event: ev,
            prev_hash: self.last_hash.clone(),
            hash: String::new(),
            sig: None,
        };
        rec.hash = hash_record(&rec);
        let line = serde_json::to_string(&rec).map_err(|e| LogError::Serialization(e.to_string()))?;
        let before = self.store.len_bytes();
        if let Err(e) = self.store.write_line(&line) {
            let _ = self.store.truncate_to(before);
            let msg = format!(
                "storage failure ({e}); ledger refuses further writes until human review (fail-closed)"
            );
            self.refused = Some(msg.clone());
            return Err(LogError::Io(msg));
        }
        let seq_ret = rec.seq;
        let is_ckpt = rec.event.kind == EventKind::Checkpoint;
        self.last_hash = rec.hash.clone();
        self.records.push(rec);
        if !is_ckpt && self.checkpoint_every > 0 && seq_ret % self.checkpoint_every == 0 {
            self.append_checkpoint()?;
        }
        Ok(seq_ret)
    }

    /// Append a signed checkpoint anchoring the chain up to now.
    pub fn append_checkpoint(&mut self) -> Result<u64, LogError> {
        if let Some(reason) = &self.refused {
            return Err(LogError::Refused(reason.clone()));
        }
        let seq = self.last_seq() + 1;
        let payload = serde_json::json!({ "root_hash": self.last_hash, "upto_seq": seq });
        let mut rec = Record {
            seq,
            event: Event {
                ts: (self.now_fn)(),
                device_ts: None,
                low_time_confidence: false,
                principal: self.node_id.clone(),
                source: "ledger".to_string(),
                kind: EventKind::Checkpoint,
                scope: String::new(),
                payload,
            },
            prev_hash: self.last_hash.clone(),
            hash: String::new(),
            sig: None,
        };
        rec.hash = hash_record(&rec);
        let sig = self.node_sk.sign(rec.hash.as_bytes());
        rec.sig = Some(hex::encode(sig.to_bytes()));
        let line = serde_json::to_string(&rec).map_err(|e| LogError::Serialization(e.to_string()))?;
        let before = self.store.len_bytes();
        if let Err(e) = self.store.write_line(&line) {
            let _ = self.store.truncate_to(before);
            let msg = format!("storage failure during checkpoint ({e}); refusing further writes");
            self.refused = Some(msg.clone());
            return Err(LogError::Io(msg));
        }
        self.last_hash = rec.hash.clone();
        self.records.push(rec);
        Ok(seq)
    }

    /// Re-verify the in-memory chain (used by tests and /health deep checks).
    pub fn verify(&self) -> Result<VerifyReport, LogError> {
        let mut prev = GENESIS_HASH.to_string();
        let mut expected: u64 = 1;
        let mut checkpoints = 0usize;
        for rec in &self.records {
            if rec.seq != expected {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: format!("in-memory index out of order: expected seq {expected}"),
                });
            }
            if rec.prev_hash != prev {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: "chain link mismatch".to_string(),
                });
            }
            if hash_record(rec) != rec.hash {
                return Err(LogError::Integrity {
                    seq: rec.seq,
                    reason: "hash mismatch".to_string(),
                });
            }
            if rec.event.kind == EventKind::Checkpoint {
                self.verify_checkpoint(rec)?;
                checkpoints += 1;
            }
            prev = rec.hash.clone();
            expected += 1;
        }
        Ok(VerifyReport {
            records: self.records.len(),
            checkpoints,
            torn_recovered: self.torn_recovered,
        })
    }

    pub fn records(&self) -> &[Record] {
        &self.records
    }

    pub fn records_since(&self, since_excl: u64) -> Vec<Record> {
        self.records.iter().filter(|r| r.seq > since_excl).cloned().collect()
    }

    pub fn last_seq(&self) -> u64 {
        self.records.last().map(|r| r.seq).unwrap_or(0)
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn torn_recovered(&self) -> usize {
        self.torn_recovered
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn refused_reason(&self) -> Option<&str> {
        self.refused.as_deref()
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    /// Diagnostics/testing: current raw on-storage content.
    pub fn raw_snapshot(&mut self) -> String {
        self.store.read_all().unwrap_or_default()
    }

    /// Final signed checkpoint at graceful shutdown.
    pub fn final_checkpoint(&mut self) -> Result<u64, LogError> {
        self.append_checkpoint()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sk() -> SigningKey {
        SigningKey::from_bytes(&[0x09u8; 32])
    }

    fn ev(kind: EventKind, principal: &str, ts: u64, payload: Value) -> Event {
        Event {
            ts,
            device_ts: None,
            low_time_confidence: false,
            principal: principal.to_string(),
            source: "test".to_string(),
            kind,
            scope: String::new(),
            payload,
        }
    }

    fn reopen(raw: &str) -> Result<Ledger, LogError> {
        Ledger::open(
            Box::new(MemStore::from_content(raw)),
            sk(),
            "node-1".to_string(),
            0,
            Box::new(|| 1_000),
        )
    }

    fn filled(count: usize) -> Ledger {
        let mut l = Ledger::open(
            Box::new(MemStore::new()),
            sk(),
            "node-1".to_string(),
            0,
            Box::new(|| 1_000),
        )
        .unwrap();
        for i in 0..count {
            l.append(ev(EventKind::Heartbeat, "alice", i as u64, json!({"n": i}))).unwrap();
        }
        l
    }

    #[test]
    fn append_assigns_sequential_seqs_and_links() {
        let l = filled(3);
        let rs = l.records();
        assert_eq!(rs[0].seq, 1);
        assert_eq!(rs[0].prev_hash, GENESIS_HASH);
        assert_eq!(rs[1].prev_hash, rs[0].hash);
        assert_eq!(rs[2].prev_hash, rs[1].hash);
        assert!(l.verify().is_ok());
    }

    #[test]
    fn empty_store_opens_genesis() {
        let mut l = reopen("").unwrap();
        assert_eq!(l.last_seq(), 0);
        assert!(l.verify().is_ok());
        assert_eq!(l.append(ev(EventKind::Heartbeat, "alice", 1, json!({}))).unwrap(), 1);
    }

    #[test]
    fn restart_preserves_chain_and_continues_seq() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let mut l2 = reopen(&raw).unwrap();
        assert_eq!(l2.last_seq(), 3);
        assert!(l2.verify().is_ok());
        assert_eq!(
            l2.append(ev(EventKind::Heartbeat, "alice", 9, json!({"n": 9}))).unwrap(),
            4
        );
    }

    /// F-LOG-1: any content change after commit refuses the boot.
    #[test]
    fn tampered_payload_rejected_on_load_f_log_1() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let tampered = raw.replacen("\"n\":1", "\"n\":2", 1);
        assert_ne!(raw, tampered, "test must actually change a byte");
        let err = reopen(&tampered).unwrap_err();
        assert!(matches!(err, LogError::Integrity { .. }), "got {err:?}");
    }

    /// F-LOG-2: a deleted record leaves a sequence gap.
    #[test]
    fn deleted_record_rejected_f_log_2() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let lines: Vec<&str> = raw.lines().collect();
        assert!(lines.len() >= 3);
        let kept: Vec<&str> =
            lines.iter().enumerate().filter(|(i, _)| *i != 1).map(|(_, s)| *s).collect();
        let content = kept.join("\n") + "\n";
        let err = reopen(&content).unwrap_err();
        assert!(matches!(err, LogError::Integrity { .. }), "got {err:?}");
    }

    /// F-LOG-3: reordering two records breaks the chain links.
    #[test]
    fn reordered_records_rejected_f_log_3() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let mut lines: Vec<String> = raw.lines().map(String::from).collect();
        lines.swap(1, 2);
        let content = lines.join("\n") + "\n";
        let err = reopen(&content).unwrap_err();
        assert!(matches!(err, LogError::Integrity { .. }), "got {err:?}");
    }

    /// F-LOG-3: an inserted (duplicated) record is caught by seq/link checks.
    #[test]
    fn inserted_record_rejected_f_log_3() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let mut lines: Vec<String> = raw.lines().map(String::from).collect();
        lines.insert(1, lines[0].clone());
        let content = lines.join("\n") + "\n";
        let err = reopen(&content).unwrap_err();
        assert!(matches!(err, LogError::Integrity { .. }), "got {err:?}");
    }

    /// F-LOG-4: a torn final line is recovered at load and the chain continues.
    #[test]
    fn torn_tail_recovered_and_chain_continues_f_log_4() {
        let mut l = filled(3);
        let raw = l.raw_snapshot();
        let cut = &raw[..raw.len() - 12]; // drop newline + part of the last line
        let mut l2 = reopen(cut).unwrap();
        assert_eq!(l2.torn_recovered, 1, "torn tail must be counted");
        assert_eq!(l2.last_seq(), 2);
        assert!(l2.verify().is_ok());
        assert_eq!(
            l2.append(ev(EventKind::Heartbeat, "alice", 9, json!({"n": 9}))).unwrap(),
            3,
            "seq continues from the recovered prefix"
        );
    }

    /// F-LOG-4: storage failure refuses further writes (fail-closed), and the
    /// records that did land remain a valid chain.
    #[test]
    fn disk_full_refuses_and_stays_refused_f_log_4() {
        let mut l = Ledger::open(
            Box::new(MemStore::with_fail_after(900)),
            sk(),
            "node-1".to_string(),
            0,
            Box::new(|| 1_000),
        )
        .unwrap();
        let mut landed = 0usize;
        for i in 0..5 {
            match l.append(ev(EventKind::Heartbeat, "alice", i, json!({"n": i}))) {
                Ok(_) => landed += 1,
                Err(LogError::Io(_)) => break,
                Err(e) => panic!("unexpected error variant: {e}"),
            }
        }
        assert!(landed >= 1, "at least one append must fit in 240 bytes");
        for _ in 0..3 {
            match l.append(ev(EventKind::Heartbeat, "alice", 99, json!({}))) {
                Err(LogError::Refused(_)) => {}
                other => panic!("expected Refused, got ok={}", other.is_ok()),
            }
        }
        assert!(l.verify().is_ok());
        assert!(l.refused_reason().is_some());
        // The intact prefix still reopens cleanly.
        let raw = l.raw_snapshot();
        assert!(reopen(&raw).is_ok());
    }

    /// Checkpoints are signed by the node key and re-verified on load.
    #[test]
    fn checkpoints_signed_and_reverified_on_load() {
        let mut l = Ledger::open(
            Box::new(MemStore::new()),
            sk(),
            "node-1".to_string(),
            3,
            Box::new(|| 1_000),
        )
        .unwrap();
        for i in 0..7 {
            l.append(ev(EventKind::Observation, "alice", i, json!({"n": i}))).unwrap();
        }
        let cps: Vec<&Record> =
            l.records().iter().filter(|r| r.event.kind == EventKind::Checkpoint).collect();
        assert_eq!(cps.len(), 3, "checkpoints after seq 3, 6 and 9");
        assert_eq!(l.last_seq(), 10, "7 events + 3 checkpoints");
        // Root anchors the record before the checkpoint.
        assert_eq!(cps[0].event.payload["root_hash"], l.records()[2].hash.as_str());
        let raw = l.raw_snapshot();
        let l2 = reopen(&raw).unwrap();
        assert!(l2.verify().is_ok());
        assert_eq!(l2.last_seq(), 10);
    }

    /// The core anti-tamper property: an attacker who rewrites EVERY line and
    /// recomputes the whole hash chain still fails — the checkpoint signature
    /// can't be forged without the node key.
    #[test]
    fn full_rewrite_with_recomputed_hashes_rejected_by_checkpoint_sig_f_log_1() {
        let mut l = Ledger::open(
            Box::new(MemStore::new()),
            sk(),
            "node-1".to_string(),
            3,
            Box::new(|| 1_000),
        )
        .unwrap();
        for i in 0..7 {
            l.append(ev(EventKind::Observation, "alice", i, json!({"n": i}))).unwrap();
        }
        let raw = l.raw_snapshot();
        // Attacker edits real content, then rebuilds a fully consistent chain.
        let edited = raw.replacen("\"n\":1", "\"n\":999", 1);
        let mut prev = GENESIS_HASH.to_string();
        let mut out: Vec<String> = Vec::new();
        for line in edited.lines() {
            let mut v: Value = serde_json::from_str(line).unwrap();
            {
                let obj = v.as_object_mut().unwrap();
                obj.remove("hash");
                obj.remove("sig");
                obj.insert("prev_hash".into(), Value::String(prev.clone()));
            }
            let h = sha256_hex(canonical_json(&v).as_bytes());
            v.as_object_mut().unwrap().insert("hash".into(), Value::String(h.clone()));
            prev = h;
            out.push(v.to_string());
        }
        let forged = out.join("\n") + "\n";
        let err = reopen(&forged).unwrap_err();
        match err {
            LogError::Integrity { reason, .. } => {
                assert!(reason.contains("signature"), "reason: {reason}");
            }
            other => panic!("expected integrity failure, got {other:?}"),
        }
    }

    #[test]
    fn record_hash_excludes_sig_and_hash_fields() {
        let mut r = Record {
            seq: 1,
            event: ev(EventKind::Heartbeat, "alice", 1, json!({})),
            prev_hash: GENESIS_HASH.to_string(),
            hash: String::new(),
            sig: None,
        };
        let h0 = hash_record(&r);
        r.hash = "stale".to_string();
        r.sig = Some("deadbeef".to_string());
        assert_eq!(hash_record(&r), h0, "hash must be over content without hash/sig");
    }

    #[test]
    fn unicode_and_nested_payloads_roundtrip() {
        let mut l = filled(1);
        let payload = json!({"note": "héllo 🌡 sensor", "nested": {"a": [1, 2, 3], "b": null}});
        l.append(ev(EventKind::Observation, "bob", 5, payload.clone())).unwrap();
        let raw = l.raw_snapshot();
        let l2 = reopen(&raw).unwrap();
        assert_eq!(l2.records()[1].event.payload, payload);
    }

    #[test]
    fn verify_report_counts_checkpoints() {
        let mut l = Ledger::open(
            Box::new(MemStore::new()),
            sk(),
            "node-1".to_string(),
            3,
            Box::new(|| 1_000),
        )
        .unwrap();
        for i in 0..5 {
            l.append(ev(EventKind::Heartbeat, "alice", i, json!({"n": i}))).unwrap();
        }
        let report = l.verify().unwrap();
        // events at 1,2,3,5,6 with checkpoints after 3 and 6 → 7 records, 2 checkpoints
        assert_eq!(report.records, 7);
        assert_eq!(report.checkpoints, 2);
        assert_eq!(report.torn_recovered, 0);
    }

    /// Final checkpoint at shutdown lands in the file and re-verifies.
    #[test]
    fn final_checkpoint_lands_and_reverifies() {
        let mut l = filled(2);
        let seq = l.final_checkpoint().unwrap();
        assert_eq!(seq, 3);
        let raw = l.raw_snapshot();
        let l2 = reopen(&raw).unwrap();
        assert!(l2.verify().is_ok());
        assert_eq!(l2.records()[2].event.kind, EventKind::Checkpoint);
    }
}

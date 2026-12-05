#![forbid(unsafe_code)]
//! # Tempo core engine
//!
//! Language-agnostic v2.0 spec, implemented in Rust. Modules:
//!
//! - [`timeutil`] — secure time: monotonic-backed trusted clock, backwards-step
//!   hold + confidence degradation (F-TIME-1), future device-timestamp policy
//!   lives in [`schema`].
//! - [`schema`] — strict event schema; unknown kinds are rejected, oversized or
//!   non-object payloads are rejected (F-ING-2/3).
//! - [`log`] — append-only hash-chain ledger over JSONL with signed
//!   checkpoints; tamper / delete / reorder / insert / torn-write / disk-full
//!   are all detected and mapped (F-LOG-1..4).
//! - [`state`] — liveness state machine (alive/stale/anomaly/dormant and
//!   planned_offline/snoozed) and the U0/U1/U2 authority model (U3 refused).
//! - [`identity`] — principal identities, Ed25519 keystore, replay-protected
//!   request authentication. Signature verification is over **exact body
//!   bytes** (day-one invariant #2).
//! - [`policy`] — authority decisions and cross-scope quorum co-sign with a
//!   24 h time-lock. Co-signs are bounded by **ledger sequence numbers**, never
//!   wall-clock timestamps (day-one invariant #1).
//! - [`bus`] — bounded in-process pub/sub; drops are counted and reported
//!   through a constructor-required loss callback (day-one invariants #3/#5).
//!
//! The five day-one invariants come from the post-implementation review of the
//! Python reference implementation; in Rust they are enforced structurally, at
//! the type/API level, not by convention.

pub mod bus;
pub mod identity;
pub mod log;
pub mod policy;
pub mod schema;
pub mod state;
pub mod timeutil;

/// Crate version (mirrors the workspace release).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

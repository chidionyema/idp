#![forbid(unsafe_code)]
//! # Tempo estate node
//!
//! - [`estate`] — the `App`: engine wiring (clock, ledger, state, policy,
//!   bus, keystore) plus every business operation, as a plain synchronous
//!   library. Fully integration-tested without HTTP.
//! - [`http`] — a thin axum layer over `App`. Handlers only extract bytes and
//!   headers; all semantics live in the library.

pub mod estate;
pub mod http;

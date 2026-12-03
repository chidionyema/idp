#![forbid(unsafe_code)]
//! # Tempo adapters
//!
//! Protocol-level, vendor-neutral input adapters (spec §3):
//!
//! - [`ble`] — Bluetooth SIG GATT payload decoding (Heart Rate 0x2A37,
//!   Battery Level 0x2A19). Pure functions, exhaustively unit-tested. The
//!   radio transport behind [`ble_btleplug`] is feature-gated (`--features
//!   ble`) and needs a real adapter — see the failure-mode matrix (F-HW-1..3).
//! - [`network`] — presence from DHCP leases (dnsmasq format) and `ip neigh`
//!   output, with hysteresis against flap (F-NET-1).
//! - [`simulator`] — deterministic device simulator for tests and demos.
//!   Same seed → same events, so integration tests never rely on timing.

pub mod ble;
pub mod network;
pub mod simulator;

#[cfg(feature = "ble")]
pub mod ble_btleplug;

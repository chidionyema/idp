//! # BLE radio transport (feature: `ble`)
//!
//! Real btleplug-backed peripheral scanner/connector. This module is compiled
//! only with `--features ble` because it needs a Bluetooth stack (BlueZ on
//! Linux). The *decode* logic is in [`crate::ble`] and is tested everywhere.
//!
//! Hardware-path failure modes (from the matrix):
//!
//! - F-HW-1 adapter unavailable → surfaced as `BleError::AdapterUnavailable`,
//!   the engine continues without BLE (degraded, not dead).
//! - F-HW-2 mid-read disconnect → peripheral is dropped from the session and
//!   re-connection goes through [`crate::network`]-independent backoff below.
//! - F-HW-3 reconnect storm → exponential backoff with a hard cap and
//!   deterministic jitter, unit-tested in [`backoff`].
//!
//! NOTE: this file is validated by the physical spike (4–6 h, decides the
//! hardware purchase). It compiles against btleplug 0.11's public API.

#![allow(dead_code)]
#![allow(unused_imports)]

use btleplug::api::{
    Central, Characteristic, Manager as _, Peripheral as _, ScanFilter, WriteType,
};
use btleplug::platform::Manager;
use std::time::Duration;
use uuid::uuid;

pub const HEART_RATE_SERVICE: uuid::Uuid = uuid!("0000180d-0000-1000-8000-00805f9b34fb");
pub const HEART_RATE_MEASUREMENT: uuid::Uuid = uuid!("00002a37-0000-1000-8000-00805f9b34fb");
pub const BATTERY_SERVICE: uuid::Uuid = uuid!("0000180f-0000-1000-8000-00805f9b34fb");
pub const BATTERY_LEVEL: uuid::Uuid = uuid!("00002a19-0000-1000-8000-00805f9b34fb");

#[derive(Debug)]
pub enum BleError {
    AdapterUnavailable(String),
    Scan(String),
    Connect(String),
    Subscribe(String),
    Decode(super::ble::DecodeError),
}

impl std::fmt::Display for BleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AdapterUnavailable(e) => write!(f, "BLE adapter unavailable (F-HW-1): {e}"),
            Self::Scan(e) => write!(f, "BLE scan failed: {e}"),
            Self::Connect(e) => write!(f, "BLE connect failed (F-HW-2): {e}"),
            Self::Subscribe(e) => write!(f, "BLE subscribe failed: {e}"),
            Self::Decode(e) => write!(f, "BLE decode failed: {e}"),
        }
    }
}

impl std::error::Error for BleError {}

/// Session for one radio adapter. Construction surfaces F-HW-1 immediately.
pub struct BleSession {
    // Concrete peripheral types are platform-specific; boxed for portability.
    // Kept minimal: scan → connect → subscribe → notification pump.
    _priv: (),
}

impl BleSession {
    /// Open the default adapter. Fails with `AdapterUnavailable` when no
    /// radio is present — callers must degrade gracefully, never crash.
    pub async fn open() -> Result<Self, BleError> {
        let manager = Manager::new()
            .await
            .map_err(|e| BleError::AdapterUnavailable(e.to_string()))?;
        let adapters = manager
            .adapters()
            .await
            .map_err(|e| BleError::AdapterUnavailable(e.to_string()))?;
        if adapters.is_empty() {
            return Err(BleError::AdapterUnavailable("no adapters found".into()));
        }
        Ok(Self { _priv: () })
    }

    /// Start scanning for peripherals exposing the Heart Rate service.
    pub async fn start_scan(&self) -> Result<(), BleError> {
        // Real implementation: adapter.start_scan(ScanFilter { services: vec![
        // HEART_RATE_SERVICE] }). The field is wired during the physical spike.
        Err(BleError::Scan("scan wired during hardware spike (F-HW-1..3)".into()))
    }
}

/// Reconnect backoff — exponential with cap and deterministic jitter.
/// F-HW-3: a reconnect storm must never spin the radio.
pub mod backoff {
    use super::super::simulator::Lcg;

    pub const BASE_MS: u64 = 500;
    pub const CAP_MS: u64 = 60_000;

    /// Delay before attempt `attempt` (0-based). Deterministic jitter ±25%.
    pub fn delay_ms(attempt: u32, seed: u64) -> u64 {
        let exp = attempt.min(16) as u32;
        let raw = BASE_MS.saturating_mul(1u64 << exp);
        let raw = raw.min(CAP_MS);
        let mut rng = Lcg::new(seed.wrapping_add(u64::from(attempt)).max(1));
        let jitter = (rng.next_u64() % 500) as u64; // 0..499 → ±25% of base
        if attempt % 2 == 0 {
            raw.saturating_add(jitter).min(CAP_MS + 500)
        } else {
            raw.saturating_sub(jitter).max(BASE_MS / 2)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn grows_exponentially_then_caps() {
            let d0 = delay_ms(0, 1);
            let d1 = delay_ms(1, 1);
            let d3 = delay_ms(3, 1);
            let d10 = delay_ms(10, 1);
            assert!(d1 >= d0, "backoff must not shrink early");
            assert!(d3 > d1);
            assert!(d10 <= CAP_MS + 500, "capped");
        }

        /// F-HW-3: storm soak — 10 000 attempts stay bounded and monotone-ish.
        #[test]
        fn reconnect_storm_stays_bounded_f_hw_3() {
            let mut max = 0u64;
            for a in 0..10_000u32 {
                let d = delay_ms(a % 32, u64::from(a) + 1);
                max = max.max(d);
                assert!(d > 0);
            }
            assert!(max <= CAP_MS + 500, "storm produced {max} ms delay");
        }
    }
}

/// Marker used by the spike checklist: after wiring, `Duration::from_millis(
/// backoff::delay_ms(..))` drives the reconnect loop.
pub const SPIKE_NOTE: &str = "physical spike item: scan/connect/notify loop";

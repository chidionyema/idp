//! # Deterministic device simulator
//!
//! Used by integration tests and demos. Same seed → same event stream, so
//! tests are fully reproducible and never rely on timing or hardware. The
//! simulator can inject the interesting cases on demand: clock skew, radio
//! dropouts, and anomalies.

use serde_json::json;

use tempo_core::schema::{Event, EventKind};

/// Tiny deterministic LCG (Knuth MMIX constants) — no external rng dep.
pub struct Lcg(u64);

impl Lcg {
    pub fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
}

pub struct SimDevice {
    pub principal: String,
    /// Device clock skew vs the node (ms). Positive = device ahead.
    pub skew_ms: i64,
    pub hr_base: i64,
    dropout_until_ms: u64,
    rng: Lcg,
}

impl SimDevice {
    pub fn new(principal: &str, seed: u64) -> Self {
        Self {
            principal: principal.to_string(),
            skew_ms: 0,
            hr_base: 68,
            dropout_until_ms: 0,
            rng: Lcg::new(seed),
        }
    }

    pub fn with_skew(mut self, skew_ms: i64) -> Self {
        self.skew_ms = skew_ms;
        self
    }

    pub fn with_hr_base(mut self, hr_base: i64) -> Self {
        self.hr_base = hr_base;
        self
    }

    /// Radio dropout: `observation()` returns nothing until this wall time.
    pub fn dropout_until(mut self, until_ms: u64) -> Self {
        self.dropout_until_ms = until_ms;
        self
    }

    /// One observation event at `wall_ms` (None while in dropout).
    pub fn observation(&mut self, wall_ms: u64) -> Option<Event> {
        if wall_ms < self.dropout_until_ms {
            return None;
        }
        let jitter = (self.rng.next_u64() % 7) as i64 - 3;
        let bpm = self.hr_base + jitter;
        let device_ts = (wall_ms as i64 + self.skew_ms).max(0) as u64;
        Some(Event {
            ts: wall_ms,
            device_ts: Some(device_ts),
            low_time_confidence: false,
            principal: self.principal.clone(),
            source: "simulator".to_string(),
            kind: EventKind::Observation,
            scope: String::new(),
            payload: json!({"type": "heart_rate", "bpm": bpm, "device": "sim-band-1"}),
        })
    }

    pub fn heartbeat(&mut self, wall_ms: u64) -> Option<Event> {
        if wall_ms < self.dropout_until_ms {
            return None;
        }
        Some(Event {
            ts: wall_ms,
            device_ts: Some(wall_ms),
            low_time_confidence: false,
            principal: self.principal.clone(),
            source: "simulator".to_string(),
            kind: EventKind::Heartbeat,
            scope: String::new(),
            payload: json!({"uptime_s": wall_ms / 1000}),
        })
    }

    /// Injected anomaly (e.g. impossible reading, F-HW-2 style artifact).
    pub fn anomaly(&mut self, wall_ms: u64, reason: &str) -> Event {
        Event {
            ts: wall_ms,
            device_ts: None,
            low_time_confidence: false,
            principal: self.principal.clone(),
            source: "watchdog".to_string(),
            kind: EventKind::Anomaly,
            scope: String::new(),
            payload: json!({"reason": reason}),
        }
    }
}

/// A cluster of simulated residents for estate-scale tests.
pub struct SimCluster {
    pub devices: Vec<SimDevice>,
}

impl SimCluster {
    pub fn new(count: usize, seed: u64) -> Self {
        Self {
            devices: (0..count)
                .map(|i| SimDevice::new(&format!("resident-{i}"), seed + i as u64))
                .collect(),
        }
    }

    /// Heartbeat + observation from every device at `wall_ms`.
    pub fn tick(&mut self, wall_ms: u64) -> Vec<Event> {
        let mut out = Vec::new();
        for d in &mut self.devices {
            if let Some(e) = d.heartbeat(wall_ms) {
                out.push(e);
            }
            if let Some(e) = d.observation(wall_ms) {
                out.push(e);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_seed_same_events() {
        let mut a = SimCluster::new(3, 42);
        let mut b = SimCluster::new(3, 42);
        let ea = a.tick(1_000);
        let eb = b.tick(1_000);
        assert_eq!(ea.len(), eb.len());
        for (x, y) in ea.iter().zip(eb.iter()) {
            assert_eq!(serde_json::to_string(x).unwrap(), serde_json::to_string(y).unwrap());
        }
    }

    #[test]
    fn different_seed_different_events() {
        let mut a = SimCluster::new(1, 42);
        let mut b = SimCluster::new(1, 43);
        let ea: Vec<String> =
            a.tick(1_000).iter().map(|e| serde_json::to_string(e).unwrap()).collect();
        let eb: Vec<String> =
            b.tick(1_000).iter().map(|e| serde_json::to_string(e).unwrap()).collect();
        assert_ne!(ea, eb);
    }

    #[test]
    fn dropout_produces_no_events_f_hw_3_scenario() {
        let mut d = SimDevice::new("alice", 7).dropout_until(5_000);
        assert!(d.observation(1_000).is_none());
        assert!(d.heartbeat(4_999).is_none());
        assert!(d.observation(5_000).is_some(), "radio back after the window");
    }

    #[test]
    fn jitter_stays_within_bounds() {
        let mut d = SimDevice::new("alice", 7);
        for w in 0..500u64 {
            if let Some(e) = d.observation(w * 10) {
                let bpm = e.payload["bpm"].as_i64().unwrap();
                assert!((65..=71).contains(&bpm), "bpm {bpm} out of jitter bounds");
            }
        }
    }

    #[test]
    fn skew_feeds_future_device_ts_f_time_2() {
        let mut d = SimDevice::new("alice", 7).with_skew(20 * 60 * 1000); // 20 min ahead
        let e = d.observation(1_000_000).unwrap();
        assert!(e.device_ts.unwrap() > e.ts + 10 * 60 * 1000, "device far ahead of node");
    }
}

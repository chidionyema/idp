//! # Network presence (spec §3)
//!
//! Presence from two protocol-level, vendor-neutral sources:
//!
//! - DHCP lease file (dnsmasq format: `<expiry-epoch> <mac> <ip> <hostname>
//!   <clientid>`) — a lease whose expiry is in the future means the device
//!   was recently on the network;
//! - `ip neigh show` output — kernel neighbor table states.
//!
//! F-NET-1: presence flaps (roaming between APs, power-save) are damped with
//! hysteresis — an absence is only emitted after `ABSENT_HYSTERESIS`
//! consecutive absent evaluations, and present/absent transitions are emitted
//! exactly once per state change.

use serde::Serialize;
use std::collections::HashMap;

use tempo_core::schema::{Event, EventKind};

/// Consecutive absent evaluations before emitting an absence (F-NET-1).
pub const ABSENT_HYSTERESIS: u32 = 2;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LeaseEntry {
    /// dnsmasq lease expiry as an epoch (seconds).
    pub expiry_s: u64,
    pub mac: String,
    pub ip: String,
    pub hostname: String,
}

/// Parse dnsmasq lease-file content. Malformed lines are skipped — a single
/// bad line must never take down presence for the whole network.
pub fn parse_dnsmasq_leases(text: &str) -> Vec<LeaseEntry> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 4 {
                return None;
            }
            let expiry_s = f[0].parse().ok()?;
            Some(LeaseEntry {
                expiry_s,
                mac: f[1].to_ascii_lowercase(),
                ip: f[2].to_string(),
                hostname: f[3].to_string(),
            })
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct NeighEntry {
    pub ip: String,
    pub mac: Option<String>,
    pub state: String,
}

/// Parse `ip neigh show` content. Recognized states: REACHABLE, STALE, DELAY,
/// PROBE, PERMANENT, INCOMPLETE, FAILED.
pub fn parse_ip_neigh(text: &str) -> Vec<NeighEntry> {
    text.lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let ip = it.next()?.to_string();
            let mut mac = None;
            let mut state = String::new();
            while let Some(tok) = it.next() {
                if tok == "lladdr" {
                    mac = it.next().map(|s| s.to_ascii_lowercase());
                } else if matches!(
                    tok,
                    "REACHABLE" | "STALE" | "DELAY" | "PROBE" | "PERMANENT" | "INCOMPLETE" | "FAILED"
                ) {
                    state = tok.to_string();
                }
            }
            if state.is_empty() {
                return None;
            }
            Some(NeighEntry { ip, mac, state })
        })
        .collect()
}

/// Tracks presence per MAC and emits *transition* events.
pub struct PresenceEngine {
    present: HashMap<String, bool>,
    absent_votes: HashMap<String, u32>,
}

impl PresenceEngine {
    pub fn new() -> Self {
        Self { present: HashMap::new(), absent_votes: HashMap::new() }
    }

    /// Evaluate inputs at `now_ms` (epoch ms); returns transition events.
    pub fn evaluate(&mut self, now_ms: u64, leases: &[LeaseEntry], neighs: &[NeighEntry]) -> Vec<Event> {
        // MACs currently reachable by either source.
        let mut reachable: HashMap<String, (String, String)> = HashMap::new();
        for l in leases {
            if u128::from(l.expiry_s) * 1000 > u128::from(now_ms) {
                reachable.insert(l.mac.clone(), (l.ip.clone(), l.hostname.clone()));
            }
        }
        for n in neighs {
            if matches!(n.state.as_str(), "REACHABLE" | "DELAY" | "PROBE" | "PERMANENT") {
                if let Some(mac) = &n.mac {
                    reachable.entry(mac.clone()).or_insert_with(|| (n.ip.clone(), String::new()));
                }
            }
        }

        let mut macs: Vec<String> = self.present.keys().cloned().collect();
        for m in reachable.keys() {
            if !self.present.contains_key(m) {
                macs.push(m.clone());
            }
        }
        macs.sort();

        let mut out = Vec::new();
        for mac in macs {
            if reachable.contains_key(&mac) {
                self.absent_votes.remove(&mac);
                if self.present.get(&mac) != Some(&true) {
                    self.present.insert(mac.clone(), true);
                    let (ip, hostname) = reachable.get(&mac).cloned().unwrap_or_default();
                    out.push(self.event(now_ms, &mac, &ip, &hostname, true));
                }
            } else {
                // F-NET-1: damp flaps — only emit absence after N consecutive
                // absent evaluations.
                let votes = self.absent_votes.entry(mac.clone()).or_insert(0);
                *votes += 1;
                if *votes >= ABSENT_HYSTERESIS && self.present.get(&mac) != Some(&false) {
                    self.present.insert(mac.clone(), false);
                    self.absent_votes.remove(&mac);
                    out.push(self.event(now_ms, &mac, "", "", false));
                }
            }
        }
        out
    }

    pub fn is_present(&self, mac: &str) -> Option<bool> {
        self.present.get(mac).copied()
    }

    fn event(&self, now_ms: u64, mac: &str, ip: &str, hostname: &str, present: bool) -> Event {
        let principal = format!("dev-{}", mac.replace(':', ""));
        Event {
            ts: now_ms,
            device_ts: None,
            low_time_confidence: false,
            principal,
            source: "network".to_string(),
            kind: EventKind::Presence,
            scope: String::new(),
            payload: serde_json::json!({
                "mac": mac,
                "ip": ip,
                "hostname": hostname,
                "present": present,
            }),
        }
    }
}

impl Default for PresenceEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lease(expiry_s: u64, mac: &str) -> LeaseEntry {
        LeaseEntry {
            expiry_s,
            mac: mac.to_string(),
            ip: "192.168.1.50".into(),
            hostname: "laptop".into(),
        }
    }

    #[test]
    fn parse_leases_basic_and_malformed() {
        let text = "1700000100 aa:bb:cc:dd:ee:ff 192.168.1.50 laptop01 *\n\
                    garbage\n\
                    1700000200 11:22:33:44:55:66 192.168.1.51 phone *\n";
        let ls = parse_dnsmasq_leases(text);
        assert_eq!(ls.len(), 2);
        assert_eq!(ls[0].mac, "aa:bb:cc:dd:ee:ff");
        assert_eq!(ls[1].hostname, "phone");
    }

    #[test]
    fn parse_neigh_with_and_without_lladdr() {
        let text = "192.168.1.50 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE\n\
                    192.168.1.99 dev eth0 INCOMPLETE\n\
                    192.168.1.51 dev eth0 lladdr 11:22:33:44:55:66 STALE\n";
        let ns = parse_ip_neigh(text);
        assert_eq!(ns.len(), 3);
        assert_eq!(ns[0].mac.as_deref(), Some("aa:bb:cc:dd:ee:ff"));
        assert_eq!(ns[0].state, "REACHABLE");
        assert_eq!(ns[1].mac, None);
        assert_eq!(ns[2].state, "STALE");
    }

    /// Lease expiry drives presence off after the TTL window.
    #[test]
    fn lease_expiry_absent_after_ttl() {
        let mut pe = PresenceEngine::new();
        let now = 1_700_000_000_000u64;
        // fresh lease (expires in the future)
        assert!(!pe.evaluate(now, &[lease(now / 1000 + 600, "aa:bb:cc:dd:ee:ff")], &[]).is_empty());
        // expired lease: two consecutive evaluations → absent event
        assert!(pe
            .evaluate(now + 10_000, &[lease(now / 1000 + 5, "aa:bb:cc:dd:ee:ff")], &[])
            .is_empty(), "first absent vote is damped");
        let evs = pe.evaluate(now + 20_000, &[lease(now / 1000 + 5, "aa:bb:cc:dd:ee:ff")], &[]);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].payload["present"], false);
    }

    /// F-NET-1: a single absent evaluation never flips state (flap damping).
    #[test]
    fn hysteresis_damps_flaps_f_net_1() {
        let mut pe = PresenceEngine::new();
        let now = 1_700_000_000_000u64;
        let fresh = lease(now / 1000 + 600, "aa:bb:cc:dd:ee:ff");
        let expired = lease(now / 1000, "aa:bb:cc:dd:ee:ff");
        pe.evaluate(now, std::slice::from_ref(&fresh), &[]);
        // one absent evaluation → no event
        assert!(pe.evaluate(now + 1_000, std::slice::from_ref(&expired), &[]).is_empty());
        // a fresh evaluation resets the vote counter (flap)
        pe.evaluate(now + 2_000, std::slice::from_ref(&fresh), &[]);
        assert!(pe.evaluate(now + 3_000, std::slice::from_ref(&expired), &[]).is_empty());
        // two consecutive absent evaluations → one absent event
        let evs = pe.evaluate(now + 4_000, std::slice::from_ref(&expired), &[]);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].payload["present"], false);
        // a repeat while still absent stays silent
        assert!(pe.evaluate(now + 5_000, &[expired], &[]).is_empty());
    }

    #[test]
    fn return_to_present_emits_transition_once() {
        let mut pe = PresenceEngine::new();
        let now = 1_700_000_000_000u64;
        let fresh = lease(now / 1000 + 600, "aa:bb:cc:dd:ee:ff");
        assert_eq!(pe.evaluate(now, std::slice::from_ref(&fresh), &[]).len(), 1);
        assert!(pe.evaluate(now + 1_000, std::slice::from_ref(&fresh), &[]).is_empty(), "stable → silent");
        assert!(pe.evaluate(now + 2_000, &[fresh], &[]).is_empty(), "still stable → silent");
    }

    #[test]
    fn present_via_neigh_without_lease() {
        let mut pe = PresenceEngine::new();
        let now = 1_700_000_000_000u64;
        let text = "192.168.1.60 dev wlan0 lladdr aa:bb:cc:dd:ee:ff REACHABLE\n";
        let evs = pe.evaluate(now, &[], &parse_ip_neigh(text));
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].payload["present"], true);
        assert_eq!(evs[0].principal, "dev-aabbccddeeff");
    }
}

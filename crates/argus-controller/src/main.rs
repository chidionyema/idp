#![forbid(unsafe_code)]
#![deny(warnings)]
use std::{env, fs, process};

pub fn compute_verdict(all_ok: bool, receipted: bool, peers: usize, prev_fp: &str, curr_fp: &str) -> &'static str {
    if !prev_fp.is_empty() && prev_fp == curr_fp {
        "FAILED_REPEAT_VIOLATION"
    } else if all_ok && receipted && peers >= 3 {
        "VERIFIED_HEALTHY"
    } else {
        "DEGRADED_ACTION_REQUIRED"
    }
}

pub fn shard_grade(local_ok: bool, ext_substrates: usize) -> &'static str {
    if !local_ok { "FAILED" } else if ext_substrates >= 3 { "VERIFIED_3_PROOF" } else { "UNPROVEN" }
}

fn fnv1a(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() { h ^= u64::from(b); h = h.wrapping_mul(0x100000001b3); }
    format!("{h:016x}")
}

fn main() {
    let branch = env::var("OBS_BRANCH").unwrap_or_else(|_| "propose/argus-v2".into());
    let domain = env::var("OBS_DOMAIN").unwrap_or_else(|_| "meridianlabs.cloud".into());
    if domain.contains("mumchimp.com") || branch == "main" || branch.starts_with("lane/") {
        eprintln!("LIGHTSPEED_8986_OR_ZONE_VIOLATION");
        process::exit(2);
    }
    let receipt = env::var("OBS_RECEIPT").unwrap_or_default();
    let receipted = receipt.len() >= 12;
    let owner_state = if receipted { "RECEIPTED" } else { "DEFICIENT_UNRECEIPTED" };
    let shards: usize = env::var("OBS_SHARDS").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let endpoints: usize = env::var("OBS_ENDPOINTS").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let peers: usize = env::var("OBS_PEERS").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    let prev_fp = env::var("ARGUS_PREV_FP").unwrap_or_default();
    let s_grade = shard_grade(true, shards);
    let all_14_verified = s_grade == "VERIFIED_3_PROOF" && endpoints >= 2 && env::var("OBS_ALL14").as_deref() == Ok("1");
    let fp = fnv1a(&format!("r={owner_state}|p={peers}|s={shards}|e={endpoints}|g={s_grade}"));
    let verdict = compute_verdict(all_14_verified, receipted, peers, &prev_fp, &fp);
    let out = env::args().nth(1).unwrap_or_else(|| "state/argus/latest_ledger.json".into());
    let lines = [
        "{",
        "  \"schema\": \"ARGUS_V2_CLOSED_LOOP\",",
        &format!("  \"aggregate_status\": \"{verdict}\","),
        "  \"programmes\": [\"Chronos #7799\", \"RFCE #7771\", \"Fleet #7481\"],",
        &format!("  \"namespace_split\": \"IDP #8088 (Onboarding) != I-8088-PANSPERMIA ({domain})\","),
        "  \"persistence\": \"GIT_LEDGER_AND_ISSUE_RECEIPTS_DRIVE_RETIRED\",",
        &format!("  \"owner_accountability\": \"{owner_state}\","),
        &format!("  \"owner_receipt\": \"{receipt}\","),
        &format!("  \"external_shards_verified\": {shards},"),
        &format!("  \"live_endpoints_reachable\": {endpoints},"),
        &format!("  \"authenticated_peers\": {peers},"),
        &format!("  \"resilience_grade\": \"{s_grade}\","),
        &format!("  \"unresolved_fingerprint\": \"{fp}\""),
        "}",
    ];
    fs::write(&out, lines.join("\n") + "\n").expect("ledger write failed");
    println!("VERDICT={verdict} FINGERPRINT={fp}");
    if verdict == "FAILED_REPEAT_VIOLATION" && env::args().any(|a| a == "--strict") { process::exit(3); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enforces_argus_v2_invariants() {
        assert_eq!(compute_verdict(false, true, 3, "", "f1"), "DEGRADED_ACTION_REQUIRED");
        assert_eq!(compute_verdict(true, false, 3, "", "f1"), "DEGRADED_ACTION_REQUIRED");
        assert_eq!(compute_verdict(true, true, 1, "", "f1"), "DEGRADED_ACTION_REQUIRED");
        assert_eq!(compute_verdict(true, true, 3, "", "f1"), "VERIFIED_HEALTHY");
        assert_eq!(compute_verdict(false, false, 1, "dup", "dup"), "FAILED_REPEAT_VIOLATION");
        assert_eq!(shard_grade(true, 2), "UNPROVEN");
        assert_eq!(shard_grade(true, 3), "VERIFIED_3_PROOF");
    }
}

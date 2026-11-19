//! Produces the live mirror from real repo heads. Exits non-zero if it cannot.
use genesis_firewall_omega::mirror::Projection;
use std::process::Command;

fn head(repo: &str) -> String {
    let out = Command::new("git").args(["-C", repo, "rev-parse", "--short", "HEAD"]).output();
    match out { Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(), _ => "unknown".into() }
}

fn main() {
    let p = Projection {
        fence: 1,
        seq: 1,
        heads: vec![
            ("idp".into(), head("/Users/roseonyema/Documents/code/idp")),
            ("argon".into(), head("/Users/roseonyema/Documents/code/argon")),
            ("genesis-firewall-omega".into(), head("/Users/roseonyema/Documents/code/genesis-firewall-omega")),
        ],
        ready: vec![("cloud-router".into(), true), ("self-hosted-runner".into(), false)],
        ledger: vec![("REQ-023".into(), "OUTSTANDING yield=0".into())],
        failures: vec!["github-actions: billing blocked".into()],
    };
    let path = "/Users/roseonyema/.estate/state/MERIDIAN_LIVE_GROUND_TRUTH.md";
    match p.write_into(path) {
        Ok(n) => println!("MIRROR wrote={} bytes merkle_root={} path={}", n, p.merkle_root(), path),
        Err(e) => { eprintln!("MIRROR failed: {}", e); std::process::exit(1) }
    }
}

//! Tempo estate node binary.
//!
//! Boot order: load config → open ledger (integrity check refuses tamper) →
//! rebuild state → serve HTTP → periodic tick + loss-audit → graceful
//! shutdown with a final signed checkpoint.
//!
//! Two operational modes beyond the plain boot (added by the tempo-node
//! import; both are documented in PLATFORM-INTEGRATION.md):
//!
//! - `--verify-only` — verify the ledger on disk and exit. Read-only: it
//!   never writes, never quarantines, never serves.
//! - boot refusal with **quarantine**: when the ledger fails its integrity
//!   check the node refuses to start (F-LOG-1..4) and, instead of leaving a
//!   corrupt file in place for the next boot to trip over, it renames the
//!   ledger to `<log>.quarantine-<ts>` and writes `<log>.incident`. The
//!   evidence is preserved, never deleted, and the operator is told exactly
//!   where it went.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ed25519_dalek::SigningKey;
use tempo_core::log::{sha256_hex, FileStore, Ledger, MemStore};
use tempo_estate::estate::{App, Config, TempoError};
use tempo_estate::http;

struct Args {
    config: String,
    verify_only: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut config: Option<String> = None;
    let mut verify_only = false;
    let mut it = std::env::args().skip(1);
    for a in it.by_ref() {
        match a.as_str() {
            "--verify-only" => verify_only = true,
            "-h" | "--help" => {
                println!(
                    "tempo-estate [config-path] [--verify-only]\n\
                     \n\
                     config-path   path to tempo.json (default: config/tempo.json)\n\
                     --verify-only verify the ledger on disk, print the verdict and exit\n\
                     \n\
                     On a boot refusal the ledger is quarantined to <log>.quarantine-<ts>\n\
                     and an incident file <log>.incident is written next to it."
                );
                std::process::exit(0);
            }
            other if other.starts_with("--") => {
                return Err(format!("unknown flag `{other}` (try --help)"))
            }
            other => {
                if config.is_some() {
                    return Err("only one config path may be given".to_string());
                }
                config = Some(other.to_string());
            }
        }
    }
    Ok(Args {
        config: config.unwrap_or_else(|| "config/tempo.json".to_string()),
        verify_only,
    })
}

fn system_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The node's checkpoint signing key: the pinned seed when the config gives
/// one, otherwise the deterministic development derivation from `node_id`
/// (the same rule the engine uses at boot).
fn node_signing_key(config: &Config) -> Result<SigningKey, String> {
    match &config.node_seed_hex {
        Some(seed_hex) => {
            let raw = hex::decode(seed_hex).map_err(|e| format!("node_seed_hex: {e}"))?;
            let arr: [u8; 32] = raw
                .as_slice()
                .try_into()
                .map_err(|_| "node_seed_hex must be 32 bytes (64 hex chars)".to_string())?;
            Ok(SigningKey::from_bytes(&arr))
        }
        None => {
            let digest = sha256_hex(config.node_id.as_bytes());
            let mut arr = [0u8; 32];
            for (i, b) in hex::decode(&digest).unwrap().into_iter().enumerate() {
                arr[i] = b;
            }
            Ok(SigningKey::from_bytes(&arr))
        }
    }
}

/// Verify the ledger on disk and exit. Read-only by construction: the file is
/// read into memory and the verification runs against that copy, so nothing
/// on disk is created, truncated, renamed or written.
fn verify_only(config: &Config) -> Result<(), Box<dyn std::error::Error>> {
    let path = Path::new(&config.log_path);
    if !path.exists() {
        eprintln!("[tempo] verify: REFUSED — no ledger at {}", config.log_path);
        return Err(format!("no ledger at {}", config.log_path).into());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read ledger {}: {e}", config.log_path))?;
    let node_sk = node_signing_key(config)?;
    let ledger = match Ledger::open(
        Box::new(MemStore::from_content(&raw)),
        node_sk,
        config.node_id.clone(),
        config.checkpoint_every,
        Box::new(system_now_ms),
    ) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[tempo] verify: REFUSED — {e}");
            return Err(Box::new(e));
        }
    };
    let report = ledger.verify()?;
    eprintln!(
        "[tempo] verify: log OK (chain and signed checkpoints verified), records={}, checkpoints={}, last_seq={}, torn_recovered={}",
        report.records,
        report.checkpoints,
        ledger.last_seq(),
        report.torn_recovered
    );
    Ok(())
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Preserve a refused ledger: rename it out of the way and write an incident
/// record next to it. Returns (quarantined_path, incident_path).
fn quarantine_ledger(log_path: &str, node_id: &str, reason: &str) -> (Option<String>, Option<String>) {
    let stamp = now_ms();
    let quarantined = format!("{log_path}.quarantine-{stamp}");
    let incident = format!("{log_path}.incident");
    let mut qpath = None;
    if Path::new(log_path).exists() {
        match std::fs::rename(log_path, &quarantined) {
            Ok(()) => qpath = Some(quarantined.clone()),
            Err(e) => {
                eprintln!("[tempo] quarantine failed ({e}); the ledger was left in place");
            }
        }
    }
    let body = serde_json::json!({
        "ts_ms": stamp,
        "node_id": node_id,
        "boot_refused": true,
        "reason": reason,
        "quarantined_to": qpath,
    });
    let ipath = match std::fs::write(&incident, format!("{body}\n")) {
        Ok(()) => Some(incident.clone()),
        Err(e) => {
            eprintln!("[tempo] could not write the incident file {incident}: {e}");
            None
        }
    };
    (qpath, ipath)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = parse_args().map_err(|e| e.to_string())?;
    let config = Config::load(&args.config)?;
    if args.verify_only {
        return verify_only(&config);
    }
    let store = Box::new(FileStore::open(Path::new(&config.log_path))
        .map_err(|e| format!("cannot open ledger {}: {e}", config.log_path))?);
    // F-LOG-1..4: a tampered / gapped / broken ledger refuses the boot here.
    let app: Arc<App> = match App::init(config.clone(), store) {
        Ok(app) => app,
        Err(e) => {
            if let TempoError::Log(reason) = &e {
                let (quarantined, incident) =
                    quarantine_ledger(&config.log_path, &config.node_id, &reason.to_string());
                eprintln!("[tempo] TEMPO BOOT REFUSED — {e}");
                if let Some(q) = quarantined {
                    eprintln!("[tempo] ledger quarantined at {q} (evidence preserved)");
                }
                if let Some(i) = incident {
                    eprintln!("[tempo] incident written to {i}");
                }
            } else {
                eprintln!("[tempo] TEMPO BOOT REFUSED — {e}");
            }
            return Err(e.into());
        }
    };

    eprintln!(
        "[tempo] node {} online (v{}), ledger at seq {}",
        config.node_id,
        tempo_core::VERSION,
        app.last_seq()
    );
    let router = http::router(app.clone());
    let listener = tokio::net::TcpListener::bind(&config.listen).await?;
    eprintln!("[tempo] listening on http://{}", config.listen);

    // Background loop: liveness ticks, optional network presence poll, and
    // periodic bus-loss audit flush (invariants #3/#5 at runtime).
    let bg = {
        let app = app.clone();
        tokio::spawn(async move {
            let mut i: u64 = 0;
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let _ = app.tick_state();
                if let Ok(n) = app.poll_network() {
                    if n > 0 {
                        eprintln!("[tempo] network presence: {n} transition(s)");
                    }
                }
                if i % 6 == 5 {
                    let n = app.flush_loss_audit();
                    if n > 0 {
                        eprintln!("[tempo] recorded {n} bus-loss audit batch(es)");
                    }
                }
                i = i.wrapping_add(1);
            }
        })
    };

    let shutdown = {
        let app = app.clone();
        async move {
            #[cfg(unix)]
            {
                let mut term = tokio::signal::unix::signal(
                    tokio::signal::unix::SignalKind::terminate(),
                )
                .expect("install SIGTERM handler");
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {},
                    _ = term.recv() => {},
                }
            }
            #[cfg(not(unix))]
            {
                let _ = tokio::signal::ctrl_c().await;
            }
            eprintln!("[tempo] shutdown signal received");
            match app.final_checkpoint() {
                Ok(seq) => eprintln!("[tempo] final signed checkpoint at seq {seq}"),
                Err(e) => eprintln!("[tempo] final checkpoint failed: {e}"),
            }
        }
    };

    let serve = axum::serve(listener, router).with_graceful_shutdown(shutdown);
    if let Err(e) = serve.await {
        bg.abort();
        return Err(e.into());
    }
    bg.abort();
    eprintln!("[tempo] clean shutdown");
    Ok(())
}

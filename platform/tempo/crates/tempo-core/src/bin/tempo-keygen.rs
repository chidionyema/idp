//! `tempo-keygen` — generate the keys a real Tempo node needs.
//!
//! A production node must NOT run on the deterministic development seed that
//! ships in `config/tempo.json` (and the shipped principal keys). This binary
//! generates fresh Ed25519 material from the operating system's entropy:
//!
//! ```text
//! tempo-keygen [--count N] [--seed-hex <64 hex>]
//! ```
//!
//! - default: one key. Prints `{"seed_hex": "...", "pubkey_hex": "..."}`.
//! - `--count N`: N keys, one JSON object per line, in order.
//! - `--seed-hex`: derive the public key deterministically from a seed you
//!   already hold (does NOT generate entropy; used to recover a public key
//!   from a backed-up seed).
//!
//! The seed is the private key. It is printed so the caller can store it with
//! mode 0600; nothing here writes it to disk.
//!
//! Entropy is read from `/dev/urandom` directly, so this adds no dependency
//! and no feature flag to the workspace.

use std::io::Read;

use ed25519_dalek::SigningKey;
use tempo_core::identity::VerifyingKey;

fn usage() -> ! {
    eprintln!(
        "tempo-keygen [--count N] [--seed-hex <64 hex>]\n\
         \n\
         Prints one JSON object per key: {{\"seed_hex\": \"...\", \"pubkey_hex\": \"...\"}}\n\
         The seed is the private key: store it with mode 0600 and never commit it."
    );
    std::process::exit(2);
}

fn random_seed() -> Result<[u8; 32], String> {
    let mut buf = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| format!("cannot read OS entropy: {e}"))?;
    Ok(buf)
}

fn print_key(sk: &SigningKey) {
    let vk: VerifyingKey = sk.verifying_key();
    println!(
        "{{\"seed_hex\":\"{}\",\"pubkey_hex\":\"{}\"}}",
        hex::encode(sk.to_bytes()),
        hex::encode(vk.to_bytes())
    );
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut count: usize = 1;
    let mut seed_hex: Option<String> = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--count" => {
                let v = args.next().unwrap_or_else(|| usage());
                count = v.parse().unwrap_or_else(|_| {
                    eprintln!("--count must be a positive integer, got `{v}`");
                    std::process::exit(2);
                });
                if count == 0 {
                    eprintln!("--count must be at least 1");
                    std::process::exit(2);
                }
            }
            "--seed-hex" => {
                seed_hex = Some(args.next().unwrap_or_else(|| usage()));
            }
            "-h" | "--help" => usage(),
            other => {
                eprintln!("unknown argument `{other}`");
                usage();
            }
        }
    }

    if let Some(hex_seed) = seed_hex {
        let raw = hex::decode(&hex_seed).unwrap_or_else(|e| {
            eprintln!("--seed-hex is not valid hex: {e}");
            std::process::exit(2);
        });
        let arr: [u8; 32] = raw.as_slice().try_into().unwrap_or_else(|_| {
            eprintln!("--seed-hex must be 32 bytes (64 hex chars), got {} bytes", raw.len());
            std::process::exit(2);
        });
        print_key(&SigningKey::from_bytes(&arr));
        return;
    }

    for _ in 0..count {
        let seed = random_seed().unwrap_or_else(|e| {
            eprintln!("{e}");
            std::process::exit(1);
        });
        print_key(&SigningKey::from_bytes(&seed));
    }
}

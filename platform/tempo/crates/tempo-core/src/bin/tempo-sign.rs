//! # `tempo-sign` — the signing helper for devices, scripts and smoke tests
//!
//! Every authenticated Tempo endpoint signs **exact body bytes** with
//! Ed25519 (invariant #2). That is correct, and it is painful to do from a
//! shell: `openssl` signs bytes but does not know the Tempo principal model,
//! and hand-rolled `printf | openssl` pipelines are how a signature ends up
//! over a re-serialized body instead of the bytes on the wire.
//!
//! This tool removes that failure mode: it signs the *file* (or stdin) exactly
//! as it will be sent, and prints the hex signature. Nothing is re-serialized.
//!
//! ```text
//! tempo-sign --seed-hex <64 hex chars> --pubkey              # print the public key
//! tempo-sign --seed-hex <64 hex chars> --body-file <path>    # sign the file's bytes
//! tempo-sign --seed-hex <64 hex chars> --body-file -          # sign stdin bytes
//! tempo-sign --seed-hex <64 hex chars> --message <string>     # sign the string's bytes
//! ```
//!
//! The canonical co-sign message (`policy::cosign_message`) is JSON with
//! sorted keys: `{"action":...,"req_id":...,"signer":...}` — `--message` with
//! exactly that string produces the co-sign signature the node expects.

use std::io::Read;

use tempo_core::identity::{sign_bytes, SigningKey};

fn die(msg: &str) -> ! {
    eprintln!("tempo-sign: {msg}");
    std::process::exit(2);
}

fn parse_seed(seed_hex: &str) -> SigningKey {
    let raw = match hex::decode(seed_hex) {
        Ok(r) => r,
        Err(e) => die(&format!("seed is not valid hex: {e}")),
    };
    let arr: [u8; 32] = match raw.as_slice().try_into() {
        Ok(a) => a,
        Err(_) => die("seed must be exactly 32 bytes (64 hex characters)"),
    };
    SigningKey::from_bytes(&arr)
}

fn main() {
    let mut seed_hex: Option<String> = None;
    let mut pubkey = false;
    let mut body_file: Option<String> = None;
    let mut message: Option<String> = None;

    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--seed-hex" => seed_hex = args.next(),
            "--pubkey" => pubkey = true,
            "--body-file" => body_file = args.next(),
            "--message" => message = args.next(),
            "-h" | "--help" => {
                println!(
                    "tempo-sign --seed-hex <64 hex> [--pubkey | --body-file <path|-> | --message <string>]"
                );
                return;
            }
            other => die(&format!("unknown argument `{other}`")),
        }
    }

    let Some(seed_hex) = seed_hex else { die("--seed-hex is required") };
    let sk = parse_seed(&seed_hex);

    if pubkey {
        println!("{}", hex::encode(sk.verifying_key().to_bytes()));
        return;
    }

    let bytes: Vec<u8> = if let Some(path) = body_file {
        if path == "-" {
            let mut buf = Vec::new();
            if let Err(e) = std::io::stdin().read_to_end(&mut buf) {
                die(&format!("read stdin: {e}"));
            }
            buf
        } else {
            match std::fs::read(&path) {
                Ok(b) => b,
                Err(e) => die(&format!("read {path}: {e}")),
            }
        }
    } else if let Some(m) = message {
        m.into_bytes()
    } else {
        die("one of --pubkey, --body-file or --message is required");
    };

    println!("{}", sign_bytes(&sk, &bytes));
}

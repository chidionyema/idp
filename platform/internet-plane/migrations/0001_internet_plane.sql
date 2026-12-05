CREATE TABLE IF NOT EXISTS internet_egress_allowlist (
  hostname TEXT PRIMARY KEY,
  allow_mutations INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS internet_response_cache (
  cache_key TEXT PRIMARY KEY,
  etag TEXT,
  sanitized_body TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS founder_passkeys (
  credential_id TEXT PRIMARY KEY,
  public_key_jwk TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS internet_mutation_escrow (
  escrow_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  method TEXT NOT NULL,
  target_url TEXT NOT NULL,
  request_body TEXT NOT NULL,
  challenge_b64url TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS otto_skills (
  skill_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  intent_signature TEXT NOT NULL,
  tier TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  expected_postcondition_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 0,
  drift_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(domain, intent_signature)
);

CREATE TABLE IF NOT EXISTS founder_passkeys (
  credential_id TEXT PRIMARY KEY,
  public_key_jwk TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS browser_action_escrow (
  escrow_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  target_url TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  action_digest_sha256 TEXT NOT NULL,
  pre_submit_dom_hash TEXT NOT NULL,
  challenge_b64url TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  sealed_at_ms INTEGER,
  passkey_credential_id TEXT
);

CREATE TABLE IF NOT EXISTS browser_execution_receipts (
  receipt_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  tier_used TEXT NOT NULL,
  model_invoked INTEGER NOT NULL,
  escrow_id TEXT,
  post_dom_hash TEXT NOT NULL,
  receipt_hash_sha256 TEXT NOT NULL,
  es256_signature_b64url TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_optimus_counters (
  metric_key TEXT PRIMARY KEY,
  metric_value REAL NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

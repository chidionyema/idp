CREATE TABLE IF NOT EXISTS hardware_heartbeats (
  device_id TEXT PRIMARY KEY,
  owner_namespace TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_intents_json TEXT NOT NULL,
  last_seen_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS founder_passkeys (
  credential_id TEXT PRIMARY KEY,
  public_key_jwk TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phone_action_outbox (
  envelope_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  intent_name TEXT NOT NULL,
  params_json TEXT NOT NULL,
  consequential INTEGER NOT NULL,
  challenge_b64url TEXT,
  es256_envelope_sig TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

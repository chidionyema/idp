CREATE TABLE IF NOT EXISTS computer_sandbox_leases (
  lease_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  command_json TEXT NOT NULL,
  ttl_sec INTEGER NOT NULL,
  stdout_sha256 TEXT,
  artifact_sha256 TEXT,
  es256_receipt_sig TEXT,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

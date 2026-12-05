-- Caller authority for /v1/act (Default Denial, 2026-12-03): scoped, revocable agent grants issued
-- by the founder's Seal of Power. Only the SHA-256 of a grant is stored; the bearer value never is.
CREATE TABLE IF NOT EXISTS agent_grants (
  grant_sha256 TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  issued_at_ms INTEGER NOT NULL
);

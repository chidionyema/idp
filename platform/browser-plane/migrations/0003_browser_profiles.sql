-- Browser Plane encrypted profile custody. Tombstones cannot be silently reused.
CREATE TABLE IF NOT EXISTS browser_profiles_v1 (
  scope_key TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  status TEXT NOT NULL CHECK(status IN ('ACTIVE','REVOKED')),
  envelope_json TEXT,
  CHECK((status='ACTIVE' AND envelope_json IS NOT NULL) OR (status='REVOKED' AND envelope_json IS NULL))
);

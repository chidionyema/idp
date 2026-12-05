CREATE TABLE IF NOT EXISTS presence_inhabitants (
  inhabitant_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  geburah_ring TEXT NOT NULL,
  memory_namespace TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  voice_profile_json TEXT NOT NULL,
  boot_budget_bytes INTEGER NOT NULL DEFAULT 16384,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_presence_inhabitants_ring_ns
  ON presence_inhabitants(geburah_ring, memory_namespace, status);

CREATE TABLE IF NOT EXISTS presence_sessions (
  session_id TEXT PRIMARY KEY,
  inhabitant_id TEXT NOT NULL,
  memory_namespace TEXT NOT NULL,
  surface TEXT NOT NULL,
  turn_seq INTEGER NOT NULL DEFAULT 0,
  active_speech_token TEXT,
  speech_state TEXT NOT NULL DEFAULT 'IDLE',
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_events (
  event_id TEXT PRIMARY KEY,
  memory_namespace TEXT NOT NULL,
  session_id TEXT NOT NULL,
  inhabitant_id TEXT NOT NULL,
  origin_authority TEXT NOT NULL,
  can_authorize_execution INTEGER NOT NULL,
  modality TEXT NOT NULL,
  content_text TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  receipt_ref TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_events_ns_created
  ON memory_events(memory_namespace, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS session_scratchpad (
  entry_id TEXT PRIMARY KEY,
  memory_namespace TEXT NOT NULL,
  session_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  item_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(memory_namespace, session_id, bucket, item_key)
);

CREATE TABLE IF NOT EXISTS memory_wiki (
  wiki_id TEXT PRIMARY KEY,
  memory_namespace TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  keywords TEXT NOT NULL,
  source_event_ids_json TEXT NOT NULL,
  origin_proof TEXT NOT NULL,
  omission_cost REAL NOT NULL DEFAULT 1.0,
  decay_rate REAL NOT NULL DEFAULT 0.02,
  byte_length INTEGER NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  superseded_by TEXT,
  content_sha256 TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_wiki_fts USING fts5(
  wiki_id UNINDEXED,
  memory_namespace UNINDEXED,
  title,
  summary,
  keywords
);

CREATE TABLE IF NOT EXISTS presence_optimus_counters (
  metric_key TEXT PRIMARY KEY,
  metric_value REAL NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

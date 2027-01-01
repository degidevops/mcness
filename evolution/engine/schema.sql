-- Engine-owned tables, prefixed to share one SQLite file with the pi-durable
-- schema (unprefixed tables such as durable_schema, tasks, entries).
-- Written only by the daemon.
CREATE TABLE IF NOT EXISTS mcness_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS mcness_signals (
  sig TEXT PRIMARY KEY,
  signature TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  session_id TEXT NOT NULL,
  entry_ref TEXT,
  task_ref TEXT,
  detail TEXT NOT NULL,
  swarm TEXT,
  ingested_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS mcness_signals_by_ts ON mcness_signals (ts);
CREATE INDEX IF NOT EXISTS mcness_signals_by_signature ON mcness_signals (signature, ts);

CREATE TABLE IF NOT EXISTS mcness_cursor (
  name TEXT PRIMARY KEY,
  offset INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS mcness_approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied')),
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decision TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS mcness_approvals_by_status ON mcness_approvals (status, created_at);

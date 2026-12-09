-- 0003: optimistic concurrency, per-user study budget, per-user integrations,
-- and an explicit, one-time ownership claim for pre-multi-user rows.

-- Optimistic concurrency. Every write must present the version it read; the server
-- increments it on each change. Stale writes get 409 instead of overwriting.
ALTER TABLE users ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE courses ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE study_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE recurrence_rules ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

-- Realistic daily study time the student has available (used to cap suggestions).
ALTER TABLE users ADD COLUMN daily_study_minutes INTEGER NOT NULL DEFAULT 120
  CHECK (daily_study_minutes BETWEEN 0 AND 960);

-- Per-user connections to external calendars/platforms. The URL (a bearer secret) is
-- stored only encrypted (AES-GCM, key from the INTEGRATION_KEY Worker secret), bound to
-- the owner and row via additional authenticated data, so a ciphertext cannot be moved
-- to another user or row. Nothing here is server-wide.
CREATE TABLE integrations (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL CHECK (provider IN ('ical_feed')),
  label           TEXT,
  host            TEXT NOT NULL,            -- display only, never the full URL
  secret_enc      TEXT NOT NULL,            -- base64(iv || ciphertext || tag)
  key_id          TEXT NOT NULL,            -- which INTEGRATION_KEY sealed it (rotation)
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_synced_at  TEXT,
  last_status     TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'error')),
  last_error      TEXT,
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (user_id, provider)
);
CREATE INDEX idx_integrations_enabled ON integrations(enabled, last_synced_at);

-- One-time claim of rows that predate multi-user support. Only the configured legacy
-- owner can create it, and the primary key guarantees at most one claim ever.
CREATE TABLE ownership_claims (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  user_id     TEXT NOT NULL REFERENCES users(id),
  claimed_at  TEXT NOT NULL
);

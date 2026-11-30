-- Per-user workspaces. Every top-level row gets an owner; child rows (study_sessions,
-- task_files) are owned through their task. Ownership is enforced in every query.
--
-- Rows created before this migration have user_id NULL (or '' in external_links). They
-- are assigned to the first user who signs in (see repo/users.ts), so an existing
-- single-user database keeps its data.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  auth_subject  TEXT NOT NULL UNIQUE,   -- stable id from the identity provider (Access `sub`)
  email         TEXT,
  timezone      TEXT NOT NULL,           -- IANA name, e.g. "Europe/Berlin"
  week_start    INTEGER NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 0 AND 6), -- 0 = Sunday
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

ALTER TABLE courses ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE tasks ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE recurrence_rules ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE sync_runs ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX idx_courses_user ON courses(user_id, archived);
CREATE INDEX idx_tasks_user_status_due ON tasks(user_id, status, due_at);
CREATE INDEX idx_rules_user ON recurrence_rules(user_id);
CREATE INDEX idx_sync_runs_user ON sync_runs(user_id, started_at);

-- external_links was keyed by (source, external_id). Two students in the same course see
-- the same Moodle event ids, so the key must include the owner. No table references
-- external_links, so it can be rebuilt safely.
CREATE TABLE external_links_v2 (
  user_id          TEXT NOT NULL DEFAULT '',
  source           TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  entity_type      TEXT NOT NULL CHECK (entity_type IN ('task', 'course')),
  entity_id        TEXT NOT NULL,
  remote_json      TEXT NOT NULL,
  remote_status    TEXT NOT NULL DEFAULT 'present' CHECK (remote_status IN ('present', 'missing')),
  conflicts_json   TEXT,
  first_seen_at    TEXT NOT NULL,
  last_seen_at     TEXT NOT NULL,
  missing_since    TEXT,
  PRIMARY KEY (user_id, source, external_id)
);
INSERT INTO external_links_v2 (user_id, source, external_id, entity_type, entity_id, remote_json,
  remote_status, conflicts_json, first_seen_at, last_seen_at, missing_since)
SELECT '', source, external_id, entity_type, entity_id, remote_json, remote_status, conflicts_json,
  first_seen_at, last_seen_at, missing_since FROM external_links;
DROP TABLE external_links;
ALTER TABLE external_links_v2 RENAME TO external_links;
CREATE INDEX idx_links_entity ON external_links(user_id, entity_type, entity_id);

-- 0010: sign in to Moodle with the user's own account, and course files.

-- One Moodle account per user. The password is stored only encrypted (AES-256-GCM, key from
-- the INTEGRATION_KEY Worker secret, bound to the owner and row). It is never returned by the
-- API, logged or sent anywhere except the login form of the allowed Moodle/university hosts.
CREATE TABLE moodle_accounts (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  site_url         TEXT NOT NULL,           -- e.g. https://moodle.example.edu/2026/
  username         TEXT NOT NULL,
  secret_enc       TEXT NOT NULL,           -- the password, sealed
  key_id           TEXT NOT NULL,
  files_to         TEXT NOT NULL DEFAULT 'app' CHECK (files_to IN ('app', 'drive', 'both', 'none')),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_synced_at   TEXT,
  last_status      TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'error')),
  last_error       TEXT,
  sync_lease_until TEXT,
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- Files found in the user's Moodle courses. external_id is stable per file in Moodle;
-- revision changes when the teacher replaces the file, which triggers a new download.
CREATE TABLE course_files (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  external_id    TEXT NOT NULL,
  course_id      TEXT REFERENCES courses(id) ON DELETE SET NULL,
  name           TEXT NOT NULL,
  folder         TEXT,                     -- Moodle folder name, if the file is inside one
  revision       TEXT NOT NULL,
  size           INTEGER,
  mime           TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'too_large', 'error')),
  storage_key    TEXT,                     -- object in the FILES bucket (in-app downloads)
  drive_file_id  TEXT,                     -- copy in the user's Google Drive
  opened_at      TEXT,                     -- first download in the app (for the "new" badge)
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (user_id, external_id)
);
CREATE INDEX idx_course_files_user ON course_files(user_id, course_id);

-- Google Drive connection (optional, per user). Only the refresh token is kept, sealed.
-- Scope is drive.file: the app can only see files and folders it created.
CREATE TABLE drive_connections (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc     TEXT,                     -- refresh token, sealed; NULL while connecting
  key_id         TEXT,
  oauth_state    TEXT,                     -- pending consent: random state, checked once
  state_expires  TEXT,
  folders_json   TEXT,                     -- {"root": id, "<course_id>": id, ...}
  connected_at   TEXT,
  last_error     TEXT
);

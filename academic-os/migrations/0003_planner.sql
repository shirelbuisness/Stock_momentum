-- Core 4: weekly study hours, app settings, and auto-planned sessions.

-- When the user is willing to study. weekday 0 = Sunday … 6 = Saturday; local times.
CREATE TABLE study_windows (
  id          TEXT PRIMARY KEY,
  weekday     INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time  TEXT NOT NULL,               -- "HH:MM"
  end_time    TEXT NOT NULL,               -- "HH:MM", same day
  created_at  TEXT NOT NULL,
  CHECK (end_time > start_time)
);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- 1 = placed by the auto-planner. Untouched future auto sessions are replanned freely;
-- once the user edits one (updated_at <> created_at) it is treated as their own.
ALTER TABLE study_sessions ADD COLUMN auto INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1));

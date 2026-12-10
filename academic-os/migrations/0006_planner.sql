-- 0006 (Core 4): weekly study hours, auto-planning, and auto-planned sessions.

-- When the user is willing to study. weekday 0 = Sunday … 6 = Saturday; local times in
-- the user's timezone.
CREATE TABLE study_windows (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  weekday     INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time  TEXT NOT NULL,               -- "HH:MM"
  end_time    TEXT NOT NULL,               -- "HH:MM", same day
  created_at  TEXT NOT NULL,
  CHECK (end_time > start_time)
);
CREATE INDEX idx_study_windows_user ON study_windows(user_id, weekday);

-- 1 = the 6-hourly cron re-plans this user's next 14 days.
ALTER TABLE users ADD COLUMN auto_plan INTEGER NOT NULL DEFAULT 0 CHECK (auto_plan IN (0, 1));

-- 1 = placed by the auto-planner. Untouched future auto sessions (version 1) are replanned
-- freely; once the user edits one it is treated as their own.
ALTER TABLE study_sessions ADD COLUMN auto INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1));

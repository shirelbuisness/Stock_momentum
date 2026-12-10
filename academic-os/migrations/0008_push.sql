-- 0008 (Core 5): phone reminders through Web Push.

-- One row per browser/device that allowed notifications. The endpoint is the push service URL
-- the browser handed out; p256dh/auth are its public encryption keys (not secrets of ours).
CREATE TABLE push_subscriptions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  last_ok_at  TEXT,
  failures    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_push_user ON push_subscriptions(user_id);

-- Local hour (0–23) of the daily reminder; NULL = off. last_reminder_on = local date last sent.
ALTER TABLE users ADD COLUMN reminder_hour INTEGER CHECK (reminder_hour IS NULL OR reminder_hour BETWEEN 0 AND 23);
ALTER TABLE users ADD COLUMN last_reminder_on TEXT;

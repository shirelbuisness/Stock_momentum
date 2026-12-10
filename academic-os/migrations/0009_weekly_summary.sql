-- 0009: the Sunday weekly summary goes out once per week; this is the local date it was last sent.
ALTER TABLE users ADD COLUMN last_weekly_on TEXT;

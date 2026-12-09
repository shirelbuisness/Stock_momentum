-- 0004: a per-integration sync lease, so overlapping runs (cron + "Sync now", or two
-- requests) cannot import the same feed at the same time. The lease expires by itself
-- if a run dies, so it can never block an integration permanently.
ALTER TABLE integrations ADD COLUMN sync_lease_until TEXT;

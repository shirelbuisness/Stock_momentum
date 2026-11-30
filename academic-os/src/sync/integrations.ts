import type { Db } from '../db';
import type { IntegrationRow } from '../repo/integrations';
import { openIntegrationUrl } from '../repo/integrations';
import type { KeyRing } from './secrets';
import { MoodleIcalAdapter } from './moodle-ical';
import { runSync } from './merge';
import { safeErrorCode } from './url-policy';

/** A run that has not finished within this time is considered dead and its lease is reclaimed. */
const LEASE_MS = 5 * 60_000;
/** A user-triggered sync is refused if the integration synced this recently. */
export const MANUAL_COOLDOWN_MS = 5 * 60_000;

export interface FeedConfig {
  /** ICAL_ALLOWED_HOSTS: the only hosts a feed may point to. Empty = no feeds. */
  allowedHosts: string[];
  fetchFn?: typeof fetch;
}

export type SyncOutcome = { id: string; ok: boolean; error?: string };

/**
 * The source id is per integration, not per institution or year, so changing the feed
 * later keeps the same import identity.
 */
export function sourceIdFor(integrationId: string): string {
  return `ical_feed:${integrationId}`;
}

/**
 * Syncs one integration of one user. Never throws. Errors are reduced to fixed codes
 * (see url-policy.ts), so neither the URL nor response text is stored or returned.
 */
export async function syncIntegration(
  db: Db, ring: KeyRing | null, row: IntegrationRow, timezone: string, now: Date,
  cfg: FeedConfig, opts: { manual?: boolean } = {},
): Promise<SyncOutcome> {
  const id = row.id;
  if (opts.manual && row.last_synced_at && now.getTime() - Date.parse(row.last_synced_at) < MANUAL_COOLDOWN_MS) {
    return { id, ok: false, error: 'sync_too_soon' };
  }
  // Acquire the lease atomically: only one run may hold it. Owner-scoped.
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + LEASE_MS).toISOString();
  const got = await db.prepare(
    `UPDATE integrations SET sync_lease_until = ? WHERE id = ? AND user_id = ?
       AND (sync_lease_until IS NULL OR sync_lease_until < ?)`,
  ).bind(leaseUntil, id, row.user_id, nowIso).run();
  if (!got.meta.changes) return { id, ok: false, error: 'sync_in_progress' };

  let result: { ok: boolean; error?: string } = { ok: false, error: 'import_failed' };
  try {
    const url = await openIntegrationUrl(ring, row);
    const adapter = new MoodleIcalAdapter(sourceIdFor(id), url, timezone, {
      allowedHosts: cfg.allowedHosts, fetchFn: cfg.fetchFn,
    });
    const r = await runSync(db, row.user_id, adapter, now);
    result = r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (e) {
    result = { ok: false, error: safeErrorCode(e) };
  } finally {
    await db.prepare(
      `UPDATE integrations SET sync_lease_until = NULL, last_synced_at = ?, last_status = ?, last_error = ?
       WHERE id = ? AND user_id = ?`,
    ).bind(nowIso, result.ok ? 'ok' : 'error', result.error ?? null, id, row.user_id).run();
  }
  return { id, ...result };
}

/** Cron: syncs enabled integrations of all users, least-recently-synced first, bounded per run. */
export async function syncDueIntegrations(db: Db, ring: KeyRing | null, now: Date, cfg: FeedConfig, limit = 20): Promise<SyncOutcome[]> {
  const due = (await db.prepare(
    `SELECT i.*, u.timezone AS timezone FROM integrations i JOIN users u ON u.id = i.user_id
     WHERE i.enabled = 1 ORDER BY i.last_synced_at IS NOT NULL, i.last_synced_at LIMIT ?`,
  ).bind(limit).all<IntegrationRow & { timezone: string }>()).results;
  const out: SyncOutcome[] = [];
  for (const row of due) out.push(await syncIntegration(db, ring, row, row.timezone, now, cfg));
  return out;
}

/** One user's enabled integrations ("Sync now"). Only the caller's rows are read. */
export async function syncUserIntegrations(
  db: Db, ring: KeyRing | null, userId: string, timezone: string, now: Date, cfg: FeedConfig, opts: { manual?: boolean } = {},
): Promise<SyncOutcome[]> {
  const rows = (await db.prepare('SELECT * FROM integrations WHERE user_id = ? AND enabled = 1').bind(userId).all<IntegrationRow>()).results;
  const out: SyncOutcome[] = [];
  for (const row of rows) out.push(await syncIntegration(db, ring, row, timezone, now, cfg, opts));
  return out;
}

import type { Db } from '../db';
import type { IntegrationRow } from '../repo/integrations';
import { openIntegrationUrl } from '../repo/integrations';
import type { KeyRing } from './secrets';
import { MoodleIcalAdapter } from './moodle-ical';
import { runSync } from './merge';

/**
 * Syncs one user's integration. The source id is per integration (not per institution or
 * year), so reconnecting or changing the feed later does not change the import identity.
 */
export function sourceIdFor(integrationId: string): string {
  return `ical_feed:${integrationId}`;
}

export async function syncIntegration(
  db: Db, ring: KeyRing | null, row: IntegrationRow, timezone: string, now: Date, fetchFn?: typeof fetch,
): Promise<{ ok: boolean; error?: string }> {
  let result: { ok: boolean; error?: string };
  try {
    const url = await openIntegrationUrl(ring, row);
    const adapter = new MoodleIcalAdapter(sourceIdFor(row.id), url, timezone, fetchFn);
    const r = await runSync(db, row.user_id, adapter, now);
    result = r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (e) {
    // Messages here never include the URL (adapters scrub it; decryption errors are generic).
    result = { ok: false, error: e instanceof Error ? e.message.slice(0, 300) : 'sync failed' };
  }
  await db.prepare(
    `UPDATE integrations SET last_synced_at = ?, last_status = ?, last_error = ? WHERE id = ? AND user_id = ?`,
  ).bind(now.toISOString(), result.ok ? 'ok' : 'error', result.error ?? null, row.id, row.user_id).run();
  return result;
}

/** Cron: syncs enabled integrations, least-recently-synced first, bounded per run. */
export async function syncDueIntegrations(db: Db, ring: KeyRing | null, now: Date, limit = 20, fetchFn?: typeof fetch) {
  const due = (await db.prepare(
    `SELECT i.*, u.timezone AS timezone FROM integrations i JOIN users u ON u.id = i.user_id
     WHERE i.enabled = 1 ORDER BY i.last_synced_at IS NOT NULL, i.last_synced_at LIMIT ?`,
  ).bind(limit).all<IntegrationRow & { timezone: string }>()).results;
  const out: { id: string; ok: boolean }[] = [];
  for (const row of due) {
    const r = await syncIntegration(db, ring, row, row.timezone, now, fetchFn);
    out.push({ id: row.id, ok: r.ok });
  }
  return out;
}

/** Syncs every enabled integration of one user (manual "Sync now"). */
export async function syncUserIntegrations(
  db: Db, ring: KeyRing | null, userId: string, timezone: string, now: Date, fetchFn?: typeof fetch,
) {
  const rows = (await db.prepare('SELECT * FROM integrations WHERE user_id = ? AND enabled = 1').bind(userId).all<IntegrationRow>()).results;
  const out: { id: string; ok: boolean; error?: string }[] = [];
  for (const row of rows) out.push({ id: row.id, ...(await syncIntegration(db, ring, row, timezone, now, fetchFn)) });
  return out;
}

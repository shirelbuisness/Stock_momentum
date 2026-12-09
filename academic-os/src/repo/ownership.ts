import type { Db, DbStatement } from '../db';
import { getUser } from './users';
import { ConflictError } from './util';

/**
 * Pre-multi-user rows (courses, tasks, rules, sync runs, integration-free links) have no
 * owner. Nothing assigns them automatically. The configured legacy owner claims them once.
 *
 *  - Only the identity whose e-mail equals LEGACY_OWNER_EMAIL may claim (else 403).
 *  - A single claim row (primary key fixed to 1) guarantees at most one claim, even under
 *    concurrent requests. A second claim gets 409.
 *  - The claim and every UPDATE run in one transaction. If any step fails, nothing
 *    is assigned and no claim row exists, so the claim can be retried.
 *  - Rows with no owner remain invisible to every user until claimed.
 */

const LEGACY_TABLES = ['courses', 'tasks', 'recurrence_rules', 'sync_runs'] as const;

export interface ClaimStatus {
  claimed: boolean;
  claimed_by: string | null;
  unowned: Record<string, number>;
}

export function isLegacyOwner(email: string | null, configured: string | undefined): boolean {
  if (!email || !configured) return false;
  return email.trim().toLowerCase() === configured.trim().toLowerCase();
}

export async function legacyStatus(db: Db): Promise<ClaimStatus> {
  const claim = await db.prepare('SELECT user_id FROM ownership_claims WHERE id = 1').first<{ user_id: string }>();
  const unowned: Record<string, number> = {};
  for (const t of LEGACY_TABLES) {
    unowned[t] = (await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IS NULL`).first<{ n: number }>())!.n;
  }
  unowned.external_links = (await db.prepare(`SELECT COUNT(*) AS n FROM external_links WHERE user_id = ''`).first<{ n: number }>())!.n;
  return { claimed: !!claim, claimed_by: claim?.user_id ?? null, unowned };
}

/** Assigns every unowned legacy row to `userId`. Throws ConflictError if already claimed. */
export async function claimLegacyRows(db: Db, userId: string, now: string): Promise<ClaimStatus> {
  await getUser(db, userId); // the claimant must exist
  const already = await db.prepare('SELECT user_id FROM ownership_claims WHERE id = 1').first<{ user_id: string }>();
  if (already) throw new ConflictError(already);
  const stmts: DbStatement[] = [
    // First statement: the primary key makes a concurrent second claim fail here, which
    // rolls back the whole transaction, including the updates below.
    db.prepare('INSERT INTO ownership_claims (id, user_id, claimed_at) VALUES (1, ?, ?)').bind(userId, now),
    ...LEGACY_TABLES.map((t) => db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id IS NULL`).bind(userId)),
    db.prepare(`UPDATE external_links SET user_id = ? WHERE user_id = ''`).bind(userId),
  ];
  try {
    await db.batch(stmts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (/UNIQUE|PRIMARY KEY/i.test(msg)) {
      const winner = await db.prepare('SELECT user_id FROM ownership_claims WHERE id = 1').first<{ user_id: string }>();
      throw new ConflictError(winner ?? { user_id: null });
    }
    throw e;
  }
  return legacyStatus(db);
}

import { newId, type Db } from '../db';
import { isValidTimeZone } from '../domain/time';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import { ConflictError, NotFoundError, updateWhere } from './util';

export interface User {
  id: string;
  auth_subject: string;
  email: string | null;
  timezone: string;
  week_start: number;
  daily_study_minutes: number;
  /** 1 = the cron re-plans this user's next 14 days into their study hours. */
  auto_plan: 0 | 1;
  /** Local hour of the daily phone reminder; null = off. */
  reminder_hour: number | null;
  last_reminder_on: string | null;
  last_weekly_on: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Identity {
  /** Stable subject from the identity provider. Never the e-mail alone (e-mails can be reassigned). */
  subject: string;
  email: string | null;
}

/**
 * Returns the user for a verified identity, creating it on first sign-in.
 * Sign-in never touches existing rows: rows without an owner stay invisible to everyone
 * until the explicit, one-time claim in repo/ownership.ts.
 */
export async function resolveUser(db: Db, identity: Identity, defaultTz: string, now: string): Promise<User> {
  const find = () => db.prepare('SELECT * FROM users WHERE auth_subject = ?').bind(identity.subject).first<User>();
  const existing = await find();
  if (existing) {
    // The verified e-mail can change (or be reassigned by the provider). Ownership checks use this
    // stored value, so it must track the latest verified identity, not the first sign-in.
    if (existing.email !== identity.email) {
      await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(identity.email, existing.id).run();
      return { ...existing, email: identity.email };
    }
    return existing;
  }
  // OR IGNORE: two concurrent first requests must not fail; the loser re-reads below.
  await db.prepare(
    `INSERT OR IGNORE INTO users (id, auth_subject, email, timezone, week_start, daily_study_minutes, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 120, 1, ?, ?)`,
  ).bind(newId(), identity.subject, identity.email, isValidTimeZone(defaultTz) ? defaultTz : 'UTC', now, now).run();
  const user = await find();
  if (!user) throw new Error('user provisioning failed');
  return user;
}

export async function getUser(db: Db, id: string): Promise<User> {
  const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<User>();
  if (!u) throw new NotFoundError('user', id);
  return u;
}

export function parseUserPatch(body: unknown) {
  const o = asObject(body);
  const timezone = read.string(o, 'timezone', { max: 64 });
  if (timezone !== undefined && (timezone === null || !isValidTimeZone(timezone))) {
    throw new ValidationError('timezone', 'must be an IANA timezone such as "Europe/Berlin"');
  }
  const week_start = read.int(o, 'week_start', { min: 0, max: 6 });
  if (week_start === null) throw new ValidationError('week_start', 'must not be null');
  const daily_study_minutes = read.int(o, 'daily_study_minutes', { min: 0, max: 960 });
  if (daily_study_minutes === null) throw new ValidationError('daily_study_minutes', 'must not be null');
  if (o.auto_plan !== undefined && typeof o.auto_plan !== 'boolean') throw new ValidationError('auto_plan', 'must be true or false');
  const auto_plan = o.auto_plan === undefined ? undefined : o.auto_plan ? 1 : 0;
  const reminder_hour = read.int(o, 'reminder_hour', { min: 0, max: 23 });
  return defined({ timezone: timezone ?? undefined, week_start, daily_study_minutes, auto_plan, reminder_hour });
}

export async function updateUser(db: Db, id: string, patch: ReturnType<typeof parseUserPatch>, expectedVersion: number, now: string): Promise<User> {
  const cur = await getUser(db, id);
  if (cur.version !== expectedVersion) throw new ConflictError(cur);
  const stmt = updateWhere(db, 'users', { ...patch, updated_at: now, version: expectedVersion + 1 },
    ['timezone', 'week_start', 'daily_study_minutes', 'auto_plan', 'reminder_hour', 'updated_at', 'version'], 'id = ? AND version = ?', [id, expectedVersion]);
  const r = stmt ? await stmt.run() : { meta: { changes: 1 } };
  if (!r.meta.changes) throw new ConflictError(await getUser(db, id));
  return getUser(db, id);
}

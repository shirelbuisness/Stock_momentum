import { newId, type Db } from '../db';
import { isValidTimeZone } from '../domain/time';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import { NotFoundError, updateRow } from './util';

export interface User {
  id: string;
  auth_subject: string;
  email: string | null;
  timezone: string;
  week_start: number;
  created_at: string;
  updated_at: string;
}

export interface Identity {
  /** Stable subject from the identity provider. Never the e-mail alone (e-mails can be reassigned). */
  subject: string;
  email: string | null;
}

/**
 * Returns the user for an authenticated identity, creating it on first sign-in.
 * Rows created before multi-user support (no owner) are assigned to the first user
 * ever created, so an existing single-user database keeps its data.
 */
export async function resolveUser(db: Db, identity: Identity, defaultTz: string, now: string): Promise<User> {
  const find = () => db.prepare('SELECT * FROM users WHERE auth_subject = ?').bind(identity.subject).first<User>();
  const existing = await find();
  if (existing) return existing;
  const id = newId();
  // OR IGNORE: two concurrent first requests must not fail; the loser re-reads below.
  const r = await db.prepare(
    `INSERT OR IGNORE INTO users (id, auth_subject, email, timezone, week_start, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  ).bind(id, identity.subject, identity.email, isValidTimeZone(defaultTz) ? defaultTz : 'UTC', now, now).run();
  const user = await find();
  if (!user) throw new Error('user provisioning failed');
  if (r.meta.changes) await claimLegacyRows(db, user.id);
  return user;
}

async function claimLegacyRows(db: Db, userId: string): Promise<void> {
  const first = await db.prepare('SELECT id FROM users ORDER BY created_at, id LIMIT 1').first<{ id: string }>();
  if (first?.id !== userId) return;
  await db.batch([
    ...['courses', 'tasks', 'recurrence_rules', 'sync_runs'].map((t) =>
      db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id IS NULL`).bind(userId)),
    db.prepare(`UPDATE external_links SET user_id = ? WHERE user_id = ''`).bind(userId),
  ]);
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
  return defined({ timezone: timezone ?? undefined, week_start });
}

export async function updateUser(db: Db, id: string, patch: ReturnType<typeof parseUserPatch>, now: string): Promise<User> {
  await updateRow(db, 'users', id, { ...patch, updated_at: now }, ['timezone', 'week_start', 'updated_at']);
  return getUser(db, id);
}

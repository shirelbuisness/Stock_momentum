import { newId, type Db } from '../db';
import { asObject, read, ValidationError } from '../domain/validate';
import { open, seal, type KeyRing } from '../sync/secrets';
import { parseFeedUrl } from '../sync/url-policy';
import { ConflictError, NotFoundError } from './util';

export const FILES_TO = ['app', 'drive', 'both', 'none'] as const;
export type FilesTo = (typeof FILES_TO)[number];

export interface MoodleAccountRow {
  id: string; user_id: string; site_url: string; username: string; secret_enc: string; key_id: string;
  files_to: FilesTo; enabled: 0 | 1; last_synced_at: string | null; last_status: 'ok' | 'error' | null;
  last_error: string | null; sync_lease_until: string | null; version: number; created_at: string; updated_at: string;
}
/** What the API shows: never the password or its sealed form. */
export type MoodleAccountView = Omit<MoodleAccountRow, 'user_id' | 'secret_enc' | 'key_id' | 'sync_lease_until'>;

export function viewAccount(r: MoodleAccountRow): MoodleAccountView {
  const { user_id: _u, secret_enc: _s, key_id: _k, sync_lease_until: _l, ...rest } = r;
  return rest;
}

const aad = (userId: string, id: string) => `moodle_account:${userId}:${id}`;

/** A Moodle site address: https, an allowed host, normalised to end in "/" with no query. */
export function parseSiteUrl(raw: string, allowedHosts: string[]): string {
  let parsed: { url: string };
  try { parsed = parseFeedUrl(raw, allowedHosts); } catch (e) {
    if (e instanceof ValidationError && /not enabled/.test(e.message)) throw new ValidationError('site_url', 'Moodle sign-in is not enabled on this server (MOODLE_ALLOWED_HOSTS is empty)');
    if (e instanceof ValidationError && /not allowed/.test(e.message)) throw new ValidationError('site_url', 'this Moodle site is not allowed on this server');
    throw new ValidationError('site_url', 'must be the https address of your Moodle site');
  }
  const u = new URL(parsed.url);
  u.search = ''; u.hash = '';
  u.pathname = u.pathname.replace(/\/(login\/index\.php|my\/?.*|index\.php)$/, '/').replace(/\/?$/, '/');
  return u.toString();
}

export function parseAccountInput(body: unknown, partial: boolean, allowedHosts: string[]) {
  const o = asObject(body);
  const site = read.string(o, 'site_url', { required: !partial, max: 500 });
  const username = read.string(o, 'username', { required: !partial, max: 200 });
  // Not trimmed: spaces can be part of a password.
  const pw = o.password;
  if (pw !== undefined && pw !== null && typeof pw !== 'string') throw new ValidationError('password', 'must be a string');
  if (typeof pw === 'string' && pw.length > 500) throw new ValidationError('password', 'must be at most 500 characters');
  if (!partial && (typeof pw !== 'string' || pw === '')) throw new ValidationError('password', 'must not be empty');
  const password = typeof pw === 'string' && pw !== '' ? pw : undefined;
  const files_to = read.oneOf(o, 'files_to', FILES_TO);
  return {
    site_url: site ? parseSiteUrl(site, allowedHosts) : undefined,
    username: username ?? undefined,
    password: password ?? undefined,
    files_to: files_to ?? undefined,
    enabled: o.enabled === undefined ? undefined : o.enabled ? 1 : 0,
  };
}
export type AccountInput = ReturnType<typeof parseAccountInput>;

function ringOrThrow(ring: KeyRing | null): KeyRing {
  if (!ring) throw new ValidationError('moodle', 'not available: INTEGRATION_KEY is not configured on this server');
  return ring;
}

export async function getAccountRow(db: Db, userId: string): Promise<MoodleAccountRow | null> {
  return db.prepare('SELECT * FROM moodle_accounts WHERE user_id = ?').bind(userId).first<MoodleAccountRow>();
}

export async function getAccount(db: Db, userId: string): Promise<MoodleAccountView | null> {
  const r = await getAccountRow(db, userId);
  return r ? viewAccount(r) : null;
}

export async function connectAccount(db: Db, ring: KeyRing | null, userId: string, input: AccountInput, now: string): Promise<MoodleAccountView> {
  const k = ringOrThrow(ring);
  if (!input.site_url || !input.username || !input.password) throw new ValidationError('password', 'is required');
  const cur = await getAccountRow(db, userId);
  if (cur) throw new ConflictError(viewAccount(cur));
  const id = newId();
  await db.prepare(
    `INSERT INTO moodle_accounts (id, user_id, site_url, username, secret_enc, key_id, files_to, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).bind(id, userId, input.site_url, input.username, await seal(k, input.password, aad(userId, id)), k.kid, input.files_to ?? 'app', now, now).run();
  return viewAccount((await getAccountRow(db, userId))!);
}

/** Change the file destination, pause/resume, or replace the username/password. */
export async function updateAccount(
  db: Db, ring: KeyRing | null, userId: string, patch: AccountInput, expectedVersion: number, now: string,
): Promise<MoodleAccountView> {
  const cur = await getAccountRow(db, userId);
  if (!cur) throw new NotFoundError('moodle account', 'me');
  if (cur.version !== expectedVersion) throw new ConflictError(viewAccount(cur));
  const next = { ...cur };
  if (patch.files_to) next.files_to = patch.files_to;
  if (patch.enabled !== undefined) next.enabled = patch.enabled as 0 | 1;
  if (patch.site_url) next.site_url = patch.site_url;
  if (patch.username) next.username = patch.username;
  if (patch.password) {
    const k = ringOrThrow(ring);
    next.secret_enc = await seal(k, patch.password, aad(userId, cur.id));
    next.key_id = k.kid;
  }
  const credsChanged = !!(patch.password || patch.username || patch.site_url);
  const r = await db.prepare(
    `UPDATE moodle_accounts SET site_url = ?, username = ?, secret_enc = ?, key_id = ?, files_to = ?, enabled = ?,
       last_status = CASE WHEN ? THEN NULL ELSE last_status END, last_error = CASE WHEN ? THEN NULL ELSE last_error END,
       version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?`,
  ).bind(next.site_url, next.username, next.secret_enc, next.key_id, next.files_to, next.enabled,
    credsChanged ? 1 : 0, credsChanged ? 1 : 0, now, userId, expectedVersion).run();
  if (!r.meta.changes) throw new ConflictError(viewAccount((await getAccountRow(db, userId))!));
  return viewAccount((await getAccountRow(db, userId))!);
}

/** Forgets the password and the account. Imported courses, tasks and files stay. */
export async function disconnectAccount(db: Db, userId: string): Promise<void> {
  const r = await db.prepare('DELETE FROM moodle_accounts WHERE user_id = ?').bind(userId).run();
  if (!r.meta.changes) throw new NotFoundError('moodle account', 'me');
}

/** For the sync only. */
export async function openPassword(ring: KeyRing | null, row: MoodleAccountRow): Promise<string> {
  return open(ringOrThrow(ring), row.secret_enc, aad(row.user_id, row.id));
}

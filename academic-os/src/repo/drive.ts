import type { Db } from '../db';
import { accessToken, consentUrl, exchangeCode, type GoogleConfig } from '../drive/google';
import { ValidationError } from '../domain/validate';
import { open, seal, type KeyRing } from '../sync/secrets';
import { HttpError } from './util';

const aad = (userId: string) => `drive:${userId}`;
const STATE_MINUTES = 10;

export interface DriveStatus { available: boolean; connected: boolean; connected_at: string | null; last_error: string | null }

export async function driveStatus(db: Db, userId: string, cfg: GoogleConfig | null): Promise<DriveStatus> {
  const r = await db.prepare('SELECT secret_enc, connected_at, last_error FROM drive_connections WHERE user_id = ?')
    .bind(userId).first<{ secret_enc: string | null; connected_at: string | null; last_error: string | null }>();
  return { available: !!cfg, connected: !!r?.secret_enc, connected_at: r?.connected_at ?? null, last_error: r?.last_error ?? null };
}

function need(cfg: GoogleConfig | null, ring: KeyRing | null) {
  if (!cfg || !ring) throw new HttpError(503, 'drive_not_configured', 'Google Drive is not set up on this server');
  return { cfg, ring };
}

/** Step 1: a one-time state, then the Google consent page. */
export async function startDrive(db: Db, cfg: GoogleConfig | null, ring: KeyRing | null, userId: string, redirectUri: string, now: string) {
  const c = need(cfg, ring);
  const state = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const expires = new Date(Date.parse(now) + STATE_MINUTES * 60_000).toISOString();
  await db.prepare(
    `INSERT INTO drive_connections (user_id, oauth_state, state_expires) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET oauth_state = excluded.oauth_state, state_expires = excluded.state_expires`,
  ).bind(userId, state, expires).run();
  return { url: consentUrl(c.cfg, redirectUri, state) };
}

/** Step 2: Google sends the user back with ?code&state. The state must be this user's and fresh, and is used once. */
export async function finishDrive(
  db: Db, cfg: GoogleConfig | null, ring: KeyRing | null, userId: string, state: string | null, code: string | null, redirectUri: string, now: string,
) {
  const c = need(cfg, ring);
  const claimed = await db.prepare(
    `UPDATE drive_connections SET oauth_state = NULL, state_expires = NULL
     WHERE user_id = ? AND oauth_state = ? AND state_expires > ?`,
  ).bind(userId, state ?? '', now).run();
  if (!state || !code || !claimed.meta.changes) throw new ValidationError('state', 'this Google sign-in link is not valid any more; try again');
  const refresh = await exchangeCode(c.cfg, code, redirectUri);
  await db.prepare('UPDATE drive_connections SET secret_enc = ?, key_id = ?, connected_at = ?, last_error = NULL, folders_json = NULL WHERE user_id = ?')
    .bind(await seal(c.ring, refresh, aad(userId)), c.ring.kid, now, userId).run();
}

export async function disconnectDrive(db: Db, userId: string) {
  await db.prepare('DELETE FROM drive_connections WHERE user_id = ?').bind(userId).run();
}

export interface DriveSession {
  token: string;
  folders: Record<string, string>;
  saveFolders(): Promise<void>;
  fail(code: string): Promise<void>;
}

/** For the sync: a fresh access token, or null when Drive is not connected. */
export async function driveSession(db: Db, cfg: GoogleConfig | null, ring: KeyRing | null, userId: string): Promise<DriveSession | null> {
  if (!cfg || !ring) return null;
  const r = await db.prepare('SELECT secret_enc, folders_json FROM drive_connections WHERE user_id = ?')
    .bind(userId).first<{ secret_enc: string | null; folders_json: string | null }>();
  if (!r?.secret_enc) return null;
  const fail = async (code: string) => { await db.prepare('UPDATE drive_connections SET last_error = ? WHERE user_id = ?').bind(code, userId).run(); };
  let token: string;
  try {
    token = await accessToken(cfg, await open(ring, r.secret_enc, aad(userId)));
  } catch (e) {
    await fail(e instanceof Error && e.message === 'drive_auth' ? 'drive_auth' : 'drive_failed');
    return null;
  }
  const folders = r.folders_json ? JSON.parse(r.folders_json) as Record<string, string> : {};
  return {
    token, folders, fail,
    saveFolders: async () => {
      await db.prepare('UPDATE drive_connections SET folders_json = ?, last_error = NULL WHERE user_id = ?').bind(JSON.stringify(folders), userId).run();
    },
  };
}

import { newId, type Db } from '../db';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import { open, seal, type KeyRing } from '../sync/secrets';
import { parseFeedUrl } from '../sync/url-policy';
import { ConflictError, NotFoundError, updateWhere } from './util';

/**
 * Per-user integration connections. The provider list is deliberately generic: any
 * calendar feed (an LMS calendar export, a course calendar, a shared calendar) is an
 * 'ical_feed'. Nothing here names an institution.
 */
export const PROVIDERS = ['ical_feed'] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface IntegrationRow {
  id: string;
  user_id: string;
  provider: Provider;
  label: string | null;
  host: string;
  secret_enc: string;
  key_id: string;
  enabled: 0 | 1;
  last_synced_at: string | null;
  last_status: 'ok' | 'error' | null;
  last_error: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

/** What the API returns. The URL and its encrypted form never leave the server. */
export type IntegrationView = Omit<IntegrationRow, 'user_id' | 'secret_enc' | 'key_id'>;

const UPDATABLE = ['label', 'enabled', 'host', 'secret_enc', 'key_id', 'updated_at', 'version'] as const;

function view(r: IntegrationRow): IntegrationView {
  const { user_id: _u, secret_enc: _s, key_id: _k, ...rest } = r;
  return rest;
}

/**
 * Validates a connection request. The URL must pass the deployment's host allowlist
 * (see sync/url-policy.ts); the canonical form is what gets encrypted.
 */
export function parseIntegrationInput(body: unknown, partial: boolean, allowedHosts: string[]) {
  const o = asObject(body);
  const provider = read.oneOf(o, 'provider', PROVIDERS, { required: !partial });
  const raw = read.string(o, 'url', { max: 2048 });
  let host: string | undefined;
  let secret: string | undefined;
  if (raw !== undefined) {
    if (raw === null) throw new ValidationError('url', 'must not be empty');
    const parsed = parseFeedUrl(raw, allowedHosts);
    host = parsed.host;
    secret = parsed.url;
  }
  return defined({
    provider,
    label: read.string(o, 'label', { max: 100 }),
    host,
    secret,
    enabled: o.enabled === undefined ? undefined : o.enabled ? 1 : 0,
  });
}

export type IntegrationInput = ReturnType<typeof parseIntegrationInput>;

function requireRing(ring: KeyRing | null): KeyRing {
  if (!ring) throw new ValidationError('integrations', 'not available: INTEGRATION_KEY is not configured on this server');
  return ring;
}

const aadFor = (userId: string, id: string) => `integration:${userId}:${id}`;

export async function listIntegrations(db: Db, userId: string): Promise<IntegrationView[]> {
  const rows = (await db.prepare('SELECT * FROM integrations WHERE user_id = ? ORDER BY created_at').bind(userId).all<IntegrationRow>()).results;
  return rows.map(view);
}

export async function getIntegration(db: Db, userId: string, id: string): Promise<IntegrationRow> {
  const r = await db.prepare('SELECT * FROM integrations WHERE id = ? AND user_id = ?').bind(id, userId).first<IntegrationRow>();
  if (!r) throw new NotFoundError('integration', id);
  return r;
}

export async function createIntegration(db: Db, ring: KeyRing | null, userId: string, input: IntegrationInput, now: string): Promise<IntegrationView> {
  const k = requireRing(ring);
  if (!input.provider || !input.secret || !input.host) throw new ValidationError('url', 'is required');
  const existing = await db.prepare('SELECT * FROM integrations WHERE user_id = ? AND provider = ?').bind(userId, input.provider).first<IntegrationRow>();
  if (existing) throw new ConflictError(view(existing));
  const id = newId();
  const sealed = await seal(k, input.secret, aadFor(userId, id));
  await db.prepare(
    `INSERT INTO integrations (id, user_id, provider, label, host, secret_enc, key_id, enabled, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).bind(id, userId, input.provider, input.label ?? null, input.host, sealed, k.kid, input.enabled ?? 1, now, now).run();
  return view(await getIntegration(db, userId, id));
}

export async function updateIntegration(
  db: Db, ring: KeyRing | null, userId: string, id: string, patch: IntegrationInput, expectedVersion: number, now: string,
): Promise<IntegrationView> {
  const cur = await getIntegration(db, userId, id);
  if (cur.version !== expectedVersion) throw new ConflictError(view(cur));
  const fields: Record<string, unknown> = {
    label: patch.label, enabled: patch.enabled, updated_at: now, version: expectedVersion + 1,
  };
  if (patch.secret) {
    const k = requireRing(ring);
    fields.host = patch.host;
    fields.secret_enc = await seal(k, patch.secret, aadFor(userId, id));
    fields.key_id = k.kid;
    fields.last_status = null;
    fields.last_error = null;
  }
  const stmt = updateWhere(db, 'integrations', fields, [...UPDATABLE, 'last_status', 'last_error'],
    'id = ? AND user_id = ? AND version = ?', [id, userId, expectedVersion]);
  const r = stmt ? await stmt.run() : { meta: { changes: 1 } };
  if (!r.meta.changes) throw new ConflictError(view(await getIntegration(db, userId, id)));
  return view(await getIntegration(db, userId, id));
}

export async function deleteIntegration(db: Db, userId: string, id: string): Promise<void> {
  // The external links it created stay as tombstones, so re-connecting does not duplicate tasks.
  const r = await db.prepare('DELETE FROM integrations WHERE id = ? AND user_id = ?').bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('integration', id);
}

/** Decrypts the feed URL for a sync. Used only by the sync engine, never returned by the API. */
export async function openIntegrationUrl(ring: KeyRing | null, row: IntegrationRow): Promise<string> {
  const k = requireRing(ring);
  return open(k, row.secret_enc, aadFor(row.user_id, row.id));
}

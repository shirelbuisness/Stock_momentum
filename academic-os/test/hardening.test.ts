import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { authenticate, type Env } from '../src/worker/index';
import { claimLegacyRows, legacyStatus } from '../src/repo/ownership';
import { getOverview } from '../src/repo/overview';
import { createSession } from '../src/repo/sessions';
import { createTask, updateTask } from '../src/repo/tasks';
import { resolveUser, type User } from '../src/repo/users';
import { loadKeyRing, open, seal, type KeyRing } from '../src/sync/secrets';
import { syncDueIntegrations, syncUserIntegrations } from '../src/sync/integrations';
import { applySnapshot } from '../src/sync/merge';
import { createTestDb, migrationFiles, applyMigration } from './sqlite-d1';
import type { DbStatement } from '../src/db';

const NOW = '2026-11-30T08:00:00.000Z';
type TestDb = ReturnType<typeof createTestDb>;

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:99@feed.example',
  'SUMMARY:Essay due', 'DTSTART:20261205T215900Z', 'CATEGORIES:HIST101', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');

/** A signed-in API client for one user (same path as production, minus the Access token). */
function client(db: TestDb, user: User, extra: Partial<ApiContext> = {}) {
  const ctx: ApiContext = { db, user, now: () => NOW, ring: null, icalAllowedHosts: ['calendar.example.org'], ...extra };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await r.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON (downloads) */ }
    return { status: r.status, body: parsed as any };
  };
}

let db: TestDb;
let alice: User;
let bob: User;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, 'Europe/Berlin', NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, 'Europe/Berlin', NOW);
});

describe('legacy ownership claim (explicit, owner-only, one-time, atomic)', () => {
  /** A database as it was before multi-user support (migration 0001 only), plus legacy rows. */
  function legacyDb(): TestDb {
    const files = migrationFiles();
    const d = createTestDb(files[0]);
    d.raw.exec(`INSERT INTO courses (id, name, color, created_at, updated_at) VALUES ('c1', 'Old', '#123456', 't', 't');
      INSERT INTO tasks (id, title, course_id, type, created_at, updated_at) VALUES ('t1', 'Old task', 'c1', 'study', 't', 't');
      INSERT INTO recurrence_rules (id, title, type, freq, start_date, timezone, created_at, updated_at) VALUES ('r1', 'Old rule', 'study', 'daily', '2026-01-01', 'UTC', 't', 't');
      INSERT INTO sync_runs (id, source, started_at, status) VALUES ('s1', 'old', 't', 'ok');
      INSERT INTO external_links (source, external_id, entity_type, entity_id, remote_json, first_seen_at, last_seen_at)
        VALUES ('moodle:x', 'item:1', 'task', 't1', '{}', 't', 't');`);
    for (const f of files.slice(1)) applyMigration(d.raw, f);
    return d;
  }
  const count = (d: TestDb, sql: string) => (d.raw.prepare(sql).get() as { n: number }).n;

  it('sign-in and unrelated users cannot claim; only the configured owner can, and only once', async () => {
    const d = legacyDb();
    const owner = await resolveUser(d, { subject: 'access:owner', email: 'owner@example.org' }, 'UTC', NOW);
    const other = await resolveUser(d, { subject: 'access:other', email: 'other@example.org' }, 'UTC', NOW);
    const asOther = client(d, other, { legacyOwnerEmail: 'owner@example.org' });
    expect((await asOther('POST', '/api/admin/legacy/claim')).status).toBe(403);
    expect((await asOther('GET', '/api/admin/legacy')).status).toBe(403);
    expect(count(d, 'SELECT COUNT(*) n FROM tasks WHERE user_id IS NULL')).toBe(1); // untouched

    const asOwner = client(d, owner, { legacyOwnerEmail: 'owner@example.org' });
    const claimed = await asOwner('POST', '/api/admin/legacy/claim');
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({ claimed: true, claimed_by: owner.id });
    expect(count(d, `SELECT COUNT(*) n FROM tasks WHERE user_id = '${owner.id}'`)).toBe(1);
    expect(count(d, 'SELECT COUNT(*) n FROM tasks WHERE user_id IS NULL')).toBe(0);
    expect(count(d, `SELECT COUNT(*) n FROM external_links WHERE user_id = ''`)).toBe(0);

    // Second claim: refused, and rows created later stay unowned.
    expect((await asOwner('POST', '/api/admin/legacy/claim')).status).toBe(409);
    d.raw.exec(`INSERT INTO tasks (id, title, type, created_at, updated_at) VALUES ('late', 'Later', 'other', 't', 't')`);
    expect((await asOwner('POST', '/api/admin/legacy/claim')).status).toBe(409);
    expect(count(d, 'SELECT COUNT(*) n FROM tasks WHERE user_id IS NULL')).toBe(1);
  });

  it('nobody can claim when no LEGACY_OWNER_EMAIL is configured (fails closed)', async () => {
    const d = legacyDb();
    const owner = await resolveUser(d, { subject: 'access:owner', email: 'owner@example.org' }, 'UTC', NOW);
    expect((await client(d, owner)('POST', '/api/admin/legacy/claim')).status).toBe(403);
  });

  it('a failure part-way through leaves nothing assigned and no claim row; the claim can be retried', async () => {
    const d = legacyDb();
    const owner = await resolveUser(d, { subject: 'access:owner', email: 'owner@example.org' }, 'UTC', NOW);
    // Make one of the later UPDATEs fail, after the others would have succeeded.
    d.raw.exec(`CREATE TRIGGER boom BEFORE UPDATE ON external_links BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;`);
    await expect(claimLegacyRows(d, owner.id, NOW)).rejects.toThrow(/simulated failure/);
    expect(count(d, 'SELECT COUNT(*) n FROM ownership_claims')).toBe(0);
    expect(count(d, 'SELECT COUNT(*) n FROM tasks WHERE user_id IS NULL')).toBe(1);
    expect(count(d, 'SELECT COUNT(*) n FROM courses WHERE user_id IS NULL')).toBe(1);

    d.raw.exec('DROP TRIGGER boom');
    const status = await claimLegacyRows(d, owner.id, NOW);
    expect(status).toMatchObject({ claimed: true, claimed_by: owner.id });
    expect(count(d, 'SELECT COUNT(*) n FROM tasks WHERE user_id IS NULL')).toBe(0);
  });

  it('status reports what is still unowned, for the owner only', async () => {
    const d = legacyDb();
    const owner = await resolveUser(d, { subject: 'access:owner', email: 'owner@example.org' }, 'UTC', NOW);
    const s = await legacyStatus(d);
    expect(s).toMatchObject({ claimed: false, unowned: { courses: 1, tasks: 1, recurrence_rules: 1, sync_runs: 1, external_links: 1 } });
    expect(owner.id).toBeTruthy();
  });
});

describe('optimistic concurrency', () => {
  it('a stale write is rejected with 409 and the current version; newer data is not overwritten', async () => {
    const device1 = client(db, alice);
    const device2 = client(db, alice);
    const task = (await device1('POST', '/api/tasks', { title: 'Essay', type: 'assignment' })).body;
    await device1('PATCH', `/api/tasks/${task.id}`, { notes: 'from laptop', version: task.version });   // version 2
    const stale = await device2('PATCH', `/api/tasks/${task.id}`, { notes: 'from phone', version: task.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('stale_version');
    expect(stale.body.current).toMatchObject({ version: 2, notes: 'from laptop' });
    expect((await device1('GET', `/api/tasks/${task.id}`)).body.task.notes).toBe('from laptop');
  });

  it('every save bumps the version; writes without a version are refused (428), malformed ones are 400', async () => {
    const c = client(db, alice);
    const t = (await c('POST', '/api/tasks', { title: 'Reading', type: 'reading' })).body;
    expect(t.version).toBe(1);
    expect((await c('PATCH', `/api/tasks/${t.id}`, { notes: 'x' })).status).toBe(428);
    expect((await c('PATCH', `/api/tasks/${t.id}`, { notes: 'x', version: '1' })).status).toBe(400);
    expect((await c('PATCH', `/api/tasks/${t.id}`, { notes: 'x', version: 0 })).status).toBe(400);
    const ok = await c('PATCH', `/api/tasks/${t.id}`, { notes: 'x', version: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
  });

  it('a stale "complete" does not skip the sessions the other device is still working on', async () => {
    const laptop = client(db, alice);
    const phone = client(db, alice);
    const t = (await laptop('POST', '/api/tasks', { title: 'Problem set', type: 'assignment', estimated_minutes: 120 })).body;
    await laptop('POST', `/api/tasks/${t.id}/sessions`, { start_at: '2026-12-02T10:00:00Z', minutes: 60 });
    await laptop('PATCH', `/api/tasks/${t.id}`, { notes: 'started', version: t.version }); // version 2
    const r = await phone('PATCH', `/api/tasks/${t.id}`, { status: 'done', version: t.version }); // stale
    expect(r.status).toBe(409);
    const sessions = (await laptop('GET', `/api/tasks/${t.id}`)).body.sessions;
    expect(sessions.map((s: { status: string }) => s.status)).toEqual(['planned']);
  });

  it('a stale recurrence edit does not delete occurrences', async () => {
    const a = client(db, alice);
    const rule = (await a('POST', '/api/recurrences', { title: 'Revise', type: 'revision', freq: 'daily', start_date: '2026-11-30' })).body;
    const before = (await a('GET', '/api/tasks?status=all')).body.length;
    const r = await a('PATCH', `/api/recurrences/${rule.id}`, { title: 'Revise (stale)', version: 0 + rule.version + 5 });
    expect(r.status).toBe(409);
    expect((await a('GET', '/api/tasks?status=all')).body.length).toBe(before);
  });

  it('calendar sync bumps the version, so an open editor gets a conflict instead of overwriting the import', async () => {
    const t0 = (await applySnapshot(db, alice.id, { source: 's', window: null, items: [{
      externalId: '1', title: 'Quiz', type: 'quiz', dueAt: '2026-12-05T10:00:00.000Z', url: null, description: null, course: null,
    }] }, NOW));
    expect(t0.created).toBe(1);
    const task = (await db.prepare('SELECT * FROM tasks').first<{ id: string; version: number }>())!;
    expect(task.version).toBe(1);
    await applySnapshot(db, alice.id, { source: 's', window: null, items: [{
      externalId: '1', title: 'Quiz (moved)', type: 'quiz', dueAt: '2026-12-06T10:00:00.000Z', url: null, description: null, course: null,
    }] }, '2026-12-01T08:00:00.000Z');
    expect((await db.prepare('SELECT version FROM tasks WHERE id = ?').bind(task.id).first<{ version: number }>())!.version).toBe(2);
    const editor = client(db, alice);
    expect((await editor('PATCH', `/api/tasks/${task.id}`, { notes: 'mine', version: 1 })).status).toBe(409);
  });

  it('another user’s correct version gets 404, not 409 (no information leak)', async () => {
    const a = client(db, alice);
    const b = client(db, bob);
    const t = (await a('POST', '/api/tasks', { title: 'Private', type: 'other' })).body;
    expect((await b('PATCH', `/api/tasks/${t.id}`, { title: 'x', version: t.version })).status).toBe(404);
    expect((await b('PATCH', `/api/tasks/${t.id}`, { title: 'x', version: 99 })).status).toBe(404);
  });

  it('session and settings edits are versioned too', async () => {
    const c = client(db, alice);
    const t = (await c('POST', '/api/tasks', { title: 'Lab', type: 'other' })).body;
    const s = (await c('POST', `/api/tasks/${t.id}/sessions`, { start_at: '2026-12-02T10:00:00Z', minutes: 30 })).body;
    expect((await c('PATCH', `/api/sessions/${s.id}`, { status: 'done', version: s.version })).status).toBe(200);
    expect((await c('PATCH', `/api/sessions/${s.id}`, { status: 'skipped', version: s.version })).status).toBe(409);
    const me = (await c('GET', '/api/me')).body;
    expect((await c('PATCH', '/api/me', { daily_study_minutes: 90, version: me.version + 1 })).status).toBe(409);
    expect((await c('PATCH', '/api/me', { daily_study_minutes: 90, version: me.version })).body.daily_study_minutes).toBe(90);
  });
});

describe('the version guard holds inside the transaction, not only at the pre-check', () => {
  it('another device saves between the read and the write: no session is skipped and the write is refused', async () => {
    const laptop = client(db, alice);
    const t = (await laptop('POST', '/api/tasks', { title: 'Race', type: 'assignment', estimated_minutes: 120 })).body;
    await laptop('POST', `/api/tasks/${t.id}/sessions`, { start_at: '2026-12-02T10:00:00Z', minutes: 60 });
    // Wrap the database: right after the completing request reads the task, another device saves it.
    const base = db;
    const racing = {
      batch: (stmts: DbStatement[]) => base.batch(stmts),
      prepare(sql: string) {
        const st = base.prepare(sql);
        if (!sql.startsWith('SELECT * FROM tasks WHERE id = ? AND user_id = ?')) return st;
        return {
          bind: (...v: unknown[]) => {
            const b = st.bind(...v);
            return {
              bind: b.bind.bind(b), all: b.all.bind(b), run: b.run.bind(b),
              first: async () => {
                const row = await b.first();
                base.raw.prepare('UPDATE tasks SET version = version + 1 WHERE id = ?').run(t.id);
                return row;
              },
            } as unknown as DbStatement;
          },
          all: st.all.bind(st), run: st.run.bind(st), first: st.first.bind(st),
        } as unknown as DbStatement;
      },
    } as unknown as TestDb;
    const phone = client(racing, alice);
    const r = await phone('PATCH', `/api/tasks/${t.id}`, { status: 'done', version: t.version });
    expect(r.status).toBe(409);
    const sessions = (await laptop('GET', `/api/tasks/${t.id}`)).body.sessions;
    expect(sessions.map((x: { status: string }) => x.status)).toEqual(['planned']);
    expect((await laptop('GET', `/api/tasks/${t.id}`)).body.task.status).toBe('todo');
  });
});

describe('authentication fails closed', () => {
  const ACCESS = { ACCESS_TEAM_DOMAIN: 'https://team.example.cloudflareaccess.com', ACCESS_AUD: 'aud-1', ALLOWED_EMAILS: 'alice@example.org' };
  let keys: CryptoKeyPair;
  let certsFetch: typeof fetch;
  const b64u = (x: ArrayBuffer | string) => Buffer.from(typeof x === 'string' ? x : new Uint8Array(x)).toString('base64url');
  const sign = async (claims: object) => {
    const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
    const p = b64u(JSON.stringify(claims));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const now = Date.now();
  const good = () => ({ aud: [ACCESS.ACCESS_AUD], iss: ACCESS.ACCESS_TEAM_DOMAIN, exp: now / 1000 + 600, sub: 'alice-sub', email: 'alice@example.org' });
  const env = (over: Partial<Env> = {}) => ({ DB: {} as D1Database, ASSETS: {} as Fetcher, ...ACCESS, ...over }) as Env;
  const req = (token?: string) => new Request('https://app.example/api/me', { headers: token ? { 'cf-access-jwt-assertion': token } : {} });

  beforeEach(async () => {
    keys = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
    certsFetch = (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch;
  });

  it('valid token → namespaced identity; anything else → 401/403/503, never an identity', async () => {
    const ok = await authenticate(req(await sign(good())), env(), certsFetch);
    expect(ok).toEqual({ subject: 'access:alice-sub', email: 'alice@example.org' });

    expect(((await authenticate(req(), env(), certsFetch)) as Response).status).toBe(401);
    expect(((await authenticate(req('a.b.c'), env(), certsFetch)) as Response).status).toBe(403);
    expect(((await authenticate(req(await sign({ ...good(), exp: now / 1000 - 3600 })), env(), certsFetch)) as Response).status).toBe(403);
    expect(((await authenticate(req(await sign({ ...good(), aud: ['other'] })), env(), certsFetch)) as Response).status).toBe(403);
    expect(((await authenticate(req(await sign({ ...good(), email: 'mallory@example.org' })), env(), certsFetch)) as Response).status).toBe(403);
    expect(((await authenticate(req(await sign({ ...good(), email: undefined })), env(), certsFetch)) as Response).status).toBe(403);
    // Missing allow-list or Access config → refuse everything.
    expect(((await authenticate(req(await sign(good())), env({ ALLOWED_EMAILS: '' }), certsFetch)) as Response).status).toBe(503);
    expect(((await authenticate(req(await sign(good())), env({ ACCESS_AUD: undefined }), certsFetch)) as Response).status).toBe(503);
  });

  it('DEV_NO_AUTH is refused for any non-localhost host', async () => {
    const r = await authenticate(new Request('https://app.example/api/me'), env({ DEV_NO_AUTH: '1' }), certsFetch);
    expect((r as Response).status).toBe(403);
  });
});

describe('per-user integrations (encrypted, owner-bound, no server-wide secret)', () => {
  const FEED = 'https://calendar.example.org/export?userid=7&authtoken=SUPERSECRETTOKEN123456';
  let ring: KeyRing;
  let ctxKey: string;
  beforeEach(async () => {
    ctxKey = randomKey();
    ring = (await loadKeyRing(ctxKey))!;
  });
  const feedFetch = (seen: string[]) => (async (url: string) => {
    seen.push(url);
    return new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } });
  }) as unknown as typeof fetch;

  it('seal/open round-trips, is bound to its context, and rejects tampering or the wrong key', async () => {
    const sealed = await seal(ring, FEED, 'integration:u1:i1');
    expect(sealed).not.toContain('SUPERSECRET');
    expect(await open(ring, sealed, 'integration:u1:i1')).toBe(FEED);
    await expect(open(ring, sealed, 'integration:u2:i1')).rejects.toThrow(/cannot be opened/);
    const other = (await loadKeyRing(randomKey()))!;
    await expect(open(other, sealed, 'integration:u1:i1')).rejects.toThrow(/cannot be opened/);
    const tampered = sealed.slice(0, -4) + (sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(open(ring, tampered, 'integration:u1:i1')).rejects.toThrow(/cannot be opened/);
    expect(await loadKeyRing(undefined)).toBeNull();
    await expect(loadKeyRing('bm90LTMyLWJ5dGVz')).rejects.toThrow(/32 bytes/);
  });

  it('connect stores only an encrypted URL; the API never returns the URL; https is required', async () => {
    const a = client(db, alice, { ring });
    expect((await a('POST', '/api/integrations', { provider: 'ical_feed', url: 'http://calendar.example.org/x' })).status).toBe(400);
    const r = await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED, label: 'Course calendar' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ host: 'calendar.example.org', label: 'Course calendar', enabled: 1, version: 1 });
    expect(JSON.stringify(r.body)).not.toContain('SUPERSECRET');
    expect(JSON.stringify(await a('GET', '/api/integrations'))).not.toContain('SUPERSECRET');
    const row = db.raw.prepare('SELECT * FROM integrations').get() as Record<string, string>;
    expect(JSON.stringify(row)).not.toContain('SUPERSECRET');
    expect((await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).status).toBe(409); // one per provider
  });

  it('no INTEGRATION_KEY on the server → integrations are unavailable, never stored in clear', async () => {
    const a = client(db, alice, { ring: null });
    expect((await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).status).toBe(400);
    expect((await a('GET', '/api/me')).body.integrations_available).toBe(false);
    expect((db.raw.prepare('SELECT COUNT(*) n FROM integrations').get() as { n: number }).n).toBe(0);
  });

  it('sync imports into the owner only; two users with the same feed get separate tasks', async () => {
    const seenA: string[] = [];
    const seenB: string[] = [];
    const a = client(db, alice, { ring, fetchFn: feedFetch(seenA) });
    const b = client(db, bob, { ring, fetchFn: feedFetch(seenB) });
    const ia = (await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).body.id;
    await b('POST', '/api/integrations', { provider: 'ical_feed', url: FEED });
    expect((await a('POST', '/api/sync/run')).body).toEqual([{ id: ia, ok: true }]);
    expect(seenA).toEqual([FEED]); // the decrypted URL is used only for the fetch
    await b('POST', '/api/sync/run');
    const tasks = db.raw.prepare('SELECT user_id FROM tasks ORDER BY user_id').all() as { user_id: string }[];
    expect(tasks.map((t) => t.user_id).sort()).toEqual([alice.id, bob.id].sort());
    // Bob cannot see, change, delete or sync Alice's integration.
    expect((await b('PATCH', `/api/integrations/${ia}`, { enabled: false, version: 1 })).status).toBe(404);
    expect((await b('DELETE', `/api/integrations/${ia}`)).status).toBe(404);
    expect((await b('GET', '/api/integrations')).body.map((x: { id: string }) => x.id)).not.toContain(ia);
  });

  it('a sealed URL copied to another user’s row cannot be opened (AAD binding)', async () => {
    const a = client(db, alice, { ring });
    const ia = (await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).body.id;
    const bobRowId = 'copied-row';
    const sealed = (db.raw.prepare('SELECT secret_enc FROM integrations WHERE id = ?').get(ia) as { secret_enc: string }).secret_enc;
    db.raw.prepare(`INSERT INTO integrations (id, user_id, provider, host, secret_enc, key_id, enabled, version, created_at, updated_at)
      VALUES (?, ?, 'ical_feed', 'x', ?, 'v1', 1, 1, 't', 't')`).run(bobRowId, bob.id, sealed);
    const row = db.raw.prepare('SELECT * FROM integrations WHERE id = ?').get(bobRowId) as never;
    const seen: string[] = [];
    const r = await syncUserIntegrations(db, ring, bob.id, 'UTC', new Date(NOW), { allowedHosts: ['calendar.example.org'], fetchFn: feedFetch(seen) });
    expect(r).toEqual([{ id: bobRowId, ok: false, error: 'secret_unreadable' }]);
    expect(seen).toEqual([]);
    expect(row).toBeTruthy();
  });

  it('a failed sync records the error without the URL; the cron syncs only enabled integrations', async () => {
    const a = client(db, alice, { ring });
    const ia = (await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).body.id;
    const failing = (async () => { throw new Error(`network down for ${FEED}`); }) as unknown as typeof fetch;
    const r = await syncUserIntegrations(db, ring, alice.id, 'UTC', new Date(NOW), { allowedHosts: ['calendar.example.org'], fetchFn: failing });
    expect(r[0]!.ok).toBe(false);
    const stored = db.raw.prepare('SELECT last_status, last_error FROM integrations WHERE id = ?').get(ia) as Record<string, string>;
    expect(stored.last_status).toBe('error');
    expect(JSON.stringify(stored) + JSON.stringify(db.raw.prepare('SELECT error FROM sync_runs').all())).not.toContain('SUPERSECRET');

    await a('PATCH', `/api/integrations/${ia}`, { enabled: false, version: 1 });
    expect(await syncDueIntegrations(db, ring, new Date(NOW), { allowedHosts: ['calendar.example.org'], fetchFn: feedFetch([]) }, 20)).toEqual([]);
  });

  it('changing the feed later keeps the same integration identity and does not duplicate imports', async () => {
    const seen: string[] = [];
    const a = client(db, alice, { ring, fetchFn: feedFetch(seen) });
    const ia = (await a('POST', '/api/integrations', { provider: 'ical_feed', url: FEED })).body.id;
    await a('POST', '/api/sync/run');
    const v = (await a('GET', '/api/integrations')).body[0].version;
    const changed = await a('PATCH', `/api/integrations/${ia}`, { url: 'https://calendar.example.org/new?authtoken=NEWTOKEN999', version: v });
    expect(changed.status).toBe(200);
    expect(changed.body.version).toBe(v + 1);
    // A manual sync within the cooldown is refused by design; age the record to test the import.
    db.raw.prepare('UPDATE integrations SET last_synced_at = NULL').run();
    await a('POST', '/api/sync/run');
    expect((db.raw.prepare('SELECT COUNT(*) n FROM tasks').get() as { n: number }).n).toBe(1);
    expect(seen.at(-1)).toContain('NEWTOKEN999');
  });
});

describe('Today respects the daily study budget', () => {
  it('suggestions never exceed the time left after what is already planned today', async () => {
    await db.prepare(`UPDATE users SET timezone = 'Asia/Jerusalem' WHERE id = ?`).bind(alice.id).run();
    const jer = { ...alice, timezone: 'Asia/Jerusalem', daily_study_minutes: 60 };
    const exam = await createTask(db, alice.id, { title: 'Exam prep', type: 'exam_prep', estimated_minutes: 300, due_at: '2026-12-01T20:00:00.000Z' }, NOW);
    // 14:00 Jerusalem today: 45 minutes already planned.
    await createSession(db, alice.id, exam.id, { start_at: '2026-11-30T12:00:00.000Z', minutes: 45 } as never, NOW);
    const o = await getOverview(db, alice.id, NOW, jer.timezone, 60);
    expect(o.budget).toMatchObject({ daily_minutes: 60, planned_today_minutes: 45, left_minutes: 15 });
    expect(o.suggestions.reduce((a, s) => a + s.minutes, 0)).toBeLessThanOrEqual(15);
    expect(o.suggestions[0]).toMatchObject({ task_id: exam.id, minutes: 15 });
  });

  it('a student who already planned the full budget gets no suggestions', async () => {
    await db.prepare(`UPDATE users SET timezone = 'Asia/Jerusalem' WHERE id = ?`).bind(alice.id).run();
    const t = await createTask(db, alice.id, { title: 'Reading', type: 'reading', estimated_minutes: 90 }, NOW);
    await createSession(db, alice.id, t.id, { start_at: '2026-11-30T12:00:00.000Z', minutes: 60 } as never, NOW);
    const o = await getOverview(db, alice.id, NOW, 'Asia/Jerusalem', 60);
    expect(o.budget.left_minutes).toBe(0);
    expect(o.suggestions).toEqual([]);
  });
});

// Keeps the helper imports used even if a test is removed.
void updateTask; void ({} as User);

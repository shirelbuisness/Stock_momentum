import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { authenticate, type Env } from '../src/worker/index';
import { createIntegration, parseIntegrationInput } from '../src/repo/integrations';
import { isLegacyOwner } from '../src/repo/ownership';
import { resolveUser, type User } from '../src/repo/users';
import { loadKeyRing, type KeyRing } from '../src/sync/secrets';
import { FEED_LIMITS, MoodleIcalAdapter, readCapped } from '../src/sync/moodle-ical';
import { syncDueIntegrations, syncIntegration, syncUserIntegrations } from '../src/sync/integrations';
import { FeedError, MAX_URL_LENGTH, parseAllowedHosts, parseFeedUrl, safeErrorCode } from '../src/sync/url-policy';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z';
const ALLOWED = ['calendar.example.org', 'feeds.example.net'];
type TestDb = ReturnType<typeof createTestDb>;
const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:99@feed.example',
  'SUMMARY:Essay due', 'DTSTART:20261205T215900Z', 'CATEGORIES:HIST101', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

/** Records every request the Worker would make, and answers from a script. */
function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer(String(url), init ?? {});
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe('feed URL policy: what the Worker is allowed to request', () => {
  const accept = (u: string) => parseFeedUrl(u, ALLOWED).url;
  const reject = (u: string) => expect(() => parseFeedUrl(u, ALLOWED)).toThrow();

  it('accepts an https URL on an allowed host, normalised (lower-case host, default port)', () => {
    expect(accept('https://Calendar.Example.org/export?userid=7&authtoken=abc')).toBe('https://calendar.example.org/export?userid=7&authtoken=abc');
    expect(accept('https://calendar.example.org:443/x')).toBe('https://calendar.example.org/x');
  });

  it.each([
    ['plain http', 'http://calendar.example.org/x'],
    ['other scheme', 'ftp://calendar.example.org/x'],
    ['credentials in URL', 'https://user:pass@calendar.example.org/x'],
    ['username only', 'https://user@calendar.example.org/x'],
    ['non-default port', 'https://calendar.example.org:8443/x'],
    ['IPv4 literal (cloud metadata)', 'https://169.254.169.254/latest/meta-data/'],
    ['IPv4 loopback', 'https://127.0.0.1/x'],
    ['IPv6 loopback', 'https://[::1]/x'],
    ['localhost', 'https://localhost/x'],
    ['single-label internal name', 'https://intranet/x'],
    ['trailing-dot host', 'https://calendar.example.org./x'],
    ['backslash host confusion', 'https://calendar.example.org\\@evil.example/x'],
    ['whitespace inside', 'https://calendar.example.org /x'],
    ['newline inside', 'https://calendar.example.org/x\n'],
    ['control character', 'https://calendar.example.org/\u0007x'],
    ['not on the allowlist', 'https://evil.example.com/x'],
    ['suffix of an allowed host', 'https://notcalendar.example.org/x'],
    ['subdomain of an allowed host', 'https://a.calendar.example.org/x'],
    ['not a URL', 'calendar.example.org/x'],
  ])('rejects %s', (_name, u) => reject(u));

  it('rejects URLs longer than the limit', () => {
    reject(`https://calendar.example.org/${'a'.repeat(MAX_URL_LENGTH)}`);
  });

  it('with no allowlist configured, no feed can be connected (fail closed)', () => {
    expect(() => parseFeedUrl('https://calendar.example.org/x', [])).toThrow(/not enabled/);
  });

  it('the allowlist only admits plausible public host names', () => {
    expect(parseAllowedHosts(' Calendar.Example.org, 169.254.169.254, *.example.org, localhost, ,feeds.example.net. ')).toEqual(['calendar.example.org']);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });

  it('error messages never echo the URL', () => {
    try { parseFeedUrl('https://evil.example.com/x?authtoken=SECRETTOKEN', ALLOWED); } catch (e) {
      expect((e as Error).message).not.toContain('SECRETTOKEN');
    }
  });
});

describe('calendar fetch: redirects, size, time, and what is reported back', () => {
  const FEED = 'https://calendar.example.org/export?authtoken=SECRETTOKEN';
  const adapter = (fetchFn: typeof fetch, extra: Partial<ConstructorParameters<typeof MoodleIcalAdapter>[3]> = {}) =>
    new MoodleIcalAdapter('src', FEED, 'UTC', { allowedHosts: ALLOWED, fetchFn, ...extra });

  it('a redirect is an error and the redirect target is never requested', async () => {
    const r = recorder(() => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/' } }));
    await expect(adapter(r.fetchFn).fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_redirect' });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.url).toBe('https://calendar.example.org/export?authtoken=SECRETTOKEN');
    expect(r.calls[0]!.init.redirect).toBe('manual');
  });

  it('requests carry a timeout signal', async () => {
    const r = recorder(() => new Response(ICS, { status: 200 }));
    await adapter(r.fetchFn).fetchSnapshot(new Date(NOW));
    expect(r.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a feed that never answers is aborted by the timeout and reported as unreachable', async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
    const started = Date.now();
    await expect(adapter(hang, { timeoutMs: 50 }).fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_unreachable' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a declared oversized body is refused without reading it', async () => {
    // Streams pull once at construction, so assert on cancellation: the body was released unread.
    let cancelled = false;
    const body = new ReadableStream({
      pull(c) { c.enqueue(new TextEncoder().encode(ICS)); c.close(); },
      cancel() { cancelled = true; },
    });
    const r = recorder(() => new Response(body, { status: 200, headers: { 'content-length': String(FEED_LIMITS.maxBytes + 1) } }));
    await expect(adapter(r.fetchFn).fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_too_large' });
    expect(cancelled).toBe(true);
  });

  it('an undeclared oversized body is cut off at the cap, not read to the end', async () => {
    const CHUNK = 1024 * 1024;
    let pulls = 0;
    const body = new ReadableStream({
      pull(c) { pulls++; if (pulls > 50) c.close(); else c.enqueue(new Uint8Array(CHUNK)); },
    });
    const r = recorder(() => new Response(body, { status: 200 }));
    await expect(adapter(r.fetchFn, { maxBytes: 2 * CHUNK }).fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_too_large' });
    expect(pulls).toBeLessThanOrEqual(4); // stopped right after the cap, not after 50 MB
  });

  it('readCapped returns the whole body when it is within the cap', async () => {
    expect(await readCapped(new Response('hello world'), 100)).toBe('hello world');
  });

  it('the default limits are pinned (timeout, byte cap, event cap)', () => {
    expect(FEED_LIMITS).toEqual({ timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024, maxEvents: 500 });
  });

  it('too many events is refused', async () => {
    const many = ['BEGIN:VCALENDAR', ...Array.from({ length: 5 }, (_, i) =>
      `BEGIN:VEVENT\r\nUID:${i}@x\r\nSUMMARY:e${i}\r\nDTSTART:20261205T215900Z\r\nEND:VEVENT`), 'END:VCALENDAR'].join('\r\n');
    const r = recorder(() => new Response(many, { status: 200 }));
    await expect(adapter(r.fetchFn, { maxEvents: 3 }).fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_too_large' });
  });

  it('a non-calendar answer is reported as a code, and its text is not part of the error', async () => {
    const r = recorder(() => new Response('<html>SECRETBODY internal admin page</html>', { status: 200 }));
    const err = await adapter(r.fetchFn).fetchSnapshot(new Date(NOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedError);
    expect((err as FeedError).code).toBe('feed_not_calendar');
    expect(String((err as Error).message)).not.toContain('SECRETBODY');
  });

  it('a network error that carries the URL is reported as a code only', async () => {
    const r = recorder(() => { throw new TypeError(`fetch failed for ${FEED}`); });
    const err = await adapter(r.fetchFn).fetchSnapshot(new Date(NOW)).catch((e: unknown) => e);
    expect((err as FeedError).code).toBe('feed_unreachable');
    expect(String((err as Error).message)).not.toContain('SECRETTOKEN');
  });

  it('a host removed from the allowlist after connecting is refused before any request', async () => {
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const narrowed = new MoodleIcalAdapter('src', FEED, 'UTC', { allowedHosts: ['feeds.example.net'], fetchFn: r.fetchFn });
    await expect(narrowed.fetchSnapshot(new Date(NOW))).rejects.toMatchObject({ code: 'feed_host_not_allowed' });
    expect(r.calls).toHaveLength(0);
  });

  it('error codes map to a fixed vocabulary', () => {
    expect(safeErrorCode(new FeedError('feed_redirect'))).toBe('feed_redirect');
    expect(safeErrorCode(new Error('stored secret cannot be opened; reconnect the integration'))).toBe('secret_unreadable');
    expect(safeErrorCode(new Error('UNIQUE constraint failed: tasks.id'))).toBe('import_failed');
  });
});

describe('integration sync: storage hygiene, leases, cooldown and per-user identity', () => {
  let db: TestDb;
  let ring: KeyRing;
  let alice: User;
  let bob: User;
  beforeEach(async () => {
    db = createTestDb();
    ring = (await loadKeyRing(randomKey()))!;
    alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, 'UTC', NOW);
    bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, 'UTC', NOW);
  });
  const connect = async (user: User, url: string) =>
    createIntegration(db, ring, user.id, parseIntegrationInput({ provider: 'ical_feed', url }, false, ALLOWED) as never, NOW);
  const row = (id: string) => db.raw.prepare('SELECT * FROM integrations WHERE id = ?').get(id) as Record<string, unknown>;
  const cfg = (fetchFn: typeof fetch) => ({ allowedHosts: ALLOWED, fetchFn });

  it('a non-calendar response body is never stored or returned through the API', async () => {
    const TOKEN = 'https://calendar.example.org/x?authtoken=SECRETTOKEN999';
    const i = await connect(alice, TOKEN);
    const r = recorder(() => new Response('<html>SECRETBODY admin</html>', { status: 200 }));
    await syncIntegration(db, ring, row(i.id) as never, 'UTC', new Date(NOW), cfg(r.fetchFn));
    const ctx: ApiContext = { db, user: alice, now: () => NOW, ring, icalAllowedHosts: ALLOWED };
    const api = async (path: string) => (await handleApi(ctx, new Request(`http://x${path}`))).text();
    const everything = [await api('/api/integrations'), await api('/api/sync/runs'), JSON.stringify(row(i.id))].join('\n');
    expect(everything).toContain('feed_not_calendar');
    expect(everything).not.toContain('SECRETBODY');
    expect(everything).not.toContain('SECRETTOKEN999');
    expect(everything).not.toContain('calendar.example.org/x');
    // Exports never contain the feed URL or its sealed form.
    const exported = await (await handleApi(ctx, new Request('http://x/api/export.json'))).text();
    expect(exported).not.toContain('SECRETTOKEN999');
    expect(exported).not.toContain('secret_enc');
  });

  it('a second run that starts while one holds the lease is refused and does not fetch', async () => {
    const i = await connect(alice, 'https://calendar.example.org/x?authtoken=A');
    const future = new Date(Date.parse(NOW) + 60_000).toISOString();
    db.raw.prepare('UPDATE integrations SET sync_lease_until = ? WHERE id = ?').run(future, i.id);
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const out = await syncUserIntegrations(db, ring, alice.id, 'UTC', new Date(NOW), cfg(r.fetchFn));
    expect(out).toEqual([{ id: i.id, ok: false, error: 'sync_in_progress' }]);
    expect(r.calls).toHaveLength(0);
  });

  it('an expired lease (a run that died) does not block, and the lease is released after a run', async () => {
    const i = await connect(alice, 'https://calendar.example.org/x?authtoken=A');
    db.raw.prepare('UPDATE integrations SET sync_lease_until = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', i.id);
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const out = await syncUserIntegrations(db, ring, alice.id, 'UTC', new Date(NOW), cfg(r.fetchFn));
    expect(out[0]!.ok).toBe(true);
    expect(row(i.id).sync_lease_until).toBeNull();
  });

  it('a manual "Sync now" within the cooldown is refused; background sync is not limited by it', async () => {
    const i = await connect(alice, 'https://calendar.example.org/x?authtoken=A');
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const first = await syncUserIntegrations(db, ring, alice.id, 'UTC', new Date(NOW), cfg(r.fetchFn), { manual: true });
    expect(first[0]!.ok).toBe(true);
    const soon = new Date(Date.parse(NOW) + 60_000);
    const again = await syncUserIntegrations(db, ring, alice.id, 'UTC', soon, cfg(r.fetchFn), { manual: true });
    expect(again).toEqual([{ id: i.id, ok: false, error: 'sync_too_soon' }]);
    expect(r.calls).toHaveLength(1);
    const cron = await syncDueIntegrations(db, ring, soon, cfg(r.fetchFn));
    expect(cron[0]!.ok).toBe(true);
    expect(r.calls).toHaveLength(2);
  });

  it('background sync uses each owner’s own URL and writes only to that owner', async () => {
    await connect(alice, 'https://calendar.example.org/a?authtoken=TOKEN_ALICE');
    await connect(bob, 'https://feeds.example.net/b?authtoken=TOKEN_BOB');
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const out = await syncDueIntegrations(db, ring, new Date(NOW), cfg(r.fetchFn));
    expect(out.every((x) => x.ok)).toBe(true);
    const byHost = Object.fromEntries(r.calls.map((c) => [new URL(c.url).host, c.url]));
    expect(byHost['calendar.example.org']).toContain('TOKEN_ALICE');
    expect(byHost['feeds.example.net']).toContain('TOKEN_BOB');
    const owners = db.raw.prepare('SELECT title, user_id FROM tasks').all() as { user_id: string }[];
    expect(owners.map((t) => t.user_id).sort()).toEqual([alice.id, bob.id].sort());
    const runs = db.raw.prepare('SELECT user_id, source FROM sync_runs').all() as { user_id: string; source: string }[];
    expect(new Set(runs.map((x) => x.user_id))).toEqual(new Set([alice.id, bob.id]));
  });

  it('background sync refuses a feed whose host was removed from the allowlist (no request made)', async () => {
    await connect(alice, 'https://calendar.example.org/a?authtoken=A');
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const out = await syncDueIntegrations(db, ring, new Date(NOW), { allowedHosts: ['feeds.example.net'], fetchFn: r.fetchFn });
    expect(out[0]).toMatchObject({ ok: false, error: 'feed_host_not_allowed' });
    expect(r.calls).toHaveLength(0);
  });

  it('a sealed URL cannot be used by a different integration row (owner and row are bound)', async () => {
    const i = await connect(alice, 'https://calendar.example.org/a?authtoken=A');
    const sealed = (row(i.id) as { secret_enc: string }).secret_enc;
    // Copy the sealed URL into Bob's row (a different owner): it must not open.
    db.raw.prepare(`INSERT INTO integrations (id, user_id, provider, host, secret_enc, key_id, enabled, version, created_at, updated_at)
      VALUES ('moved', ?, 'ical_feed', 'x', ?, 'v1', 1, 1, 't', 't')`).run(bob.id, sealed);
    const r = recorder(() => new Response(ICS, { status: 200 }));
    const out = await syncUserIntegrations(db, ring, bob.id, 'UTC', new Date(NOW), cfg(r.fetchFn));
    expect(out).toEqual([{ id: 'moved', ok: false, error: 'secret_unreadable' }]);
    expect(r.calls).toHaveLength(0);
  });
});

describe('Access authentication: unauthenticated input cannot cause work', () => {
  const b64u = (x: ArrayBuffer | string) => Buffer.from(typeof x === 'string' ? x : new Uint8Array(x)).toString('base64url');
  let keys: CryptoKeyPair;
  let team = 0;
  beforeEach(async () => {
    keys = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    team++; // a fresh team per test: key caches are per team
  });
  const env = (domain: string): Env => ({
    DB: {} as D1Database, ASSETS: {} as Fetcher, ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: 'aud', ALLOWED_EMAILS: 'a@example.org',
  });
  const certs = (count: { n: number }) => (async () => {
    count.n++;
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
    return new Response(JSON.stringify({ keys: [jwk] }));
  }) as unknown as typeof fetch;
  const req = (token: string) => new Request('https://app.example/api/me', { headers: { 'cf-access-jwt-assertion': token } });
  const headerWithKid = (kid: string) => `${b64u(JSON.stringify({ alg: 'RS256', kid }))}.${b64u('{}')}.${b64u('sig')}`;

  it('forged tokens with unknown key ids cause at most one key refetch per minute', async () => {
    const domain = `https://throttle${team}.cloudflareaccess.com`;
    const count = { n: 0 };
    for (let i = 0; i < 25; i++) {
      const r = await authenticate(req(headerWithKid(`forged-${i}`)), env(domain), certs(count));
      expect((r as Response).status).toBe(403);
    }
    expect(count.n).toBeLessThanOrEqual(2); // initial load + at most one forced refetch
  });

  it('oversized tokens are refused before any key lookup or outbound request', async () => {
    const domain = `https://big${team}.cloudflareaccess.com`;
    const count = { n: 0 };
    const r = await authenticate(req('a'.repeat(9000)), env(domain), certs(count));
    expect((r as Response).status).toBe(403);
    expect(count.n).toBe(0);
  });
});

describe('the verified e-mail is the one used for ownership decisions', () => {
  it('an e-mail change is recorded at sign-in, so a former owner address no longer claims', async () => {
    const db = createTestDb();
    const owner = await resolveUser(db, { subject: 'access:same-person', email: 'owner@example.org' }, 'UTC', NOW);
    expect(isLegacyOwner(owner.email, 'owner@example.org')).toBe(true);
    // The same identity signs in later with another verified address.
    const later = await resolveUser(db, { subject: 'access:same-person', email: 'someone-else@example.org' }, 'UTC', NOW);
    expect(later.email).toBe('someone-else@example.org');
    expect(isLegacyOwner(later.email, 'owner@example.org')).toBe(false);
    const stored = db.raw.prepare('SELECT email FROM users WHERE id = ?').get(owner.id) as { email: string };
    expect(stored.email).toBe('someone-else@example.org');
  });
});

describe('migrations: what is and is not atomic', () => {
  it('a multi-statement migration file is not rolled back by itself (SQLite semantics; D1 unverified)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    raw.exec('CREATE TABLE t (a INTEGER);');
    // Statement 2 fails. Statement 1 has already been applied when the failure happens.
    expect(() => raw.exec('INSERT INTO t VALUES (1); INSERT INTO missing_table VALUES (2); INSERT INTO t VALUES (3);')).toThrow();
    expect(raw.prepare('SELECT COUNT(*) n FROM t').get()).toEqual({ n: 1 });
  });
});

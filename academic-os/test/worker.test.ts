import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { verifyAccessJwt } from '../src/worker/auth';
import worker, { type Env } from '../src/worker/index';
import { resolveUser } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const b64url = (b: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof b === 'string' ? b : new Uint8Array(b)).toString('base64url');

describe('Cloudflare Access JWT verification', () => {
  const team = 'https://team.cloudflareaccess.com';
  const aud = 'aud-123';
  let keys: CryptoKeyPair;
  let certsFetch: typeof fetch;
  beforeAll(async () => {
    keys = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
    ) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
    certsFetch = (async (u: string) => {
      expect(u).toBe(`${team}/cdn-cgi/access/certs`);
      return new Response(JSON.stringify({ keys: [jwk] }));
    }) as typeof fetch;
  });
  const sign = async (claims: object, kid = 'k1') => {
    const h = b64url(JSON.stringify({ alg: 'RS256', kid }));
    const p = b64url(JSON.stringify(claims));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`));
    return `${h}.${p}.${b64url(sig)}`;
  };
  const now = Date.parse('2026-11-30T08:00:00Z');
  const good = { aud: [aud], iss: team, exp: now / 1000 + 600, sub: 'u1', email: 'Me@Example.com' };
  const opts = () => ({ teamDomain: team, audience: aud, now, fetchFn: certsFetch, allowedEmails: ['me@example.com'] });

  it('accepts a valid token', async () => {
    expect(await verifyAccessJwt(await sign(good), opts())).toEqual({ email: 'me@example.com', sub: 'u1' });
  });
  it.each([
    ['wrong audience', { ...good, aud: ['other'] }],
    ['wrong issuer', { ...good, iss: 'https://evil.cloudflareaccess.com' }],
    ['expired', { ...good, exp: now / 1000 - 3600 }],
    ['email not allowed', { ...good, email: 'someone@else.com' }],
  ])('rejects %s', async (msg, claims) => {
    await expect(verifyAccessJwt(await sign(claims), opts())).rejects.toThrow(msg);
  });
  it('rejects a tampered payload', async () => {
    const [h, , s] = (await sign(good)).split('.');
    const forged = `${h}.${b64url(JSON.stringify({ ...good, email: 'me@example.com', sub: 'admin' }))}.${s}`;
    await expect(verifyAccessJwt(forged, opts())).rejects.toThrow('bad signature');
  });
});

describe('Worker auth gate', () => {
  const env = (over: Partial<Env> = {}) => ({ DB: createTestDb(), ASSETS: { fetch: async () => new Response('asset') }, ...over }) as unknown as Env;
  const call = (e: Env, url: string, init?: RequestInit) => worker.fetch(new Request(url, init), e);

  it('refuses API calls when Access is not configured or the header is missing', async () => {
    expect((await call(env(), 'https://app.example/api/tasks')).status).toBe(503);
    // Regression: ALLOWED_EMAILS is mandatory (fail closed), even with Access configured.
    expect((await call(env({ ACCESS_TEAM_DOMAIN: 'https://t.cloudflareaccess.com', ACCESS_AUD: 'a' }), 'https://app.example/api/tasks')).status).toBe(503);
    expect((await call(env({ ACCESS_TEAM_DOMAIN: 'https://t.cloudflareaccess.com', ACCESS_AUD: 'a', ALLOWED_EMAILS: ' , ' }), 'https://app.example/api/tasks')).status).toBe(503);
    expect((await call(env({ ACCESS_TEAM_DOMAIN: 'https://t.cloudflareaccess.com', ACCESS_AUD: 'a', ALLOWED_EMAILS: 'me@example.com' }), 'https://app.example/api/tasks')).status).toBe(401);
  });
  it('DEV_NO_AUTH works only on localhost', async () => {
    expect((await call(env({ DEV_NO_AUTH: '1' }), 'https://app.example/api/tasks')).status).toBe(403);
    expect((await call(env({ DEV_NO_AUTH: '1' }), 'http://localhost:8787/api/tasks')).status).toBe(200);
  });
  it('rejects non-JSON writes (CSRF guard)', async () => {
    const r = await call(env({ DEV_NO_AUTH: '1' }), 'http://localhost:8787/api/tasks', { method: 'POST', body: '{"title":"x","type":"other"}', headers: { 'content-type': 'text/plain' } });
    expect(r.status).toBe(415);
  });
});

describe('HTTP API', () => {
  let ctx: ApiContext;
  beforeEach(async () => {
    const db = createTestDb();
    const user = await resolveUser(db, { subject: 'test:u1', email: 'u1@example.org' }, 'Asia/Jerusalem', '2026-11-30T08:00:00.000Z');
    ctx = { db, user, now: () => '2026-11-30T08:00:00.000Z', ring: null, icalAllowedHosts: [] };
  });
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: r.status, body: await r.json() as any };
  };

  it('end-to-end manual workflow', async () => {
    const c = await api('POST', '/api/courses', { name: 'Statistics', color: '#AA3300' });
    expect(c.status).toBe(201);
    expect(c.body.color).toBe('#aa3300');
    const t = await api('POST', '/api/tasks', {
      title: 'Prepare for the exam', type: 'exam_prep', course_id: c.body.id, estimated_minutes: 180,
      due_at: '2026-12-10T10:00:00+02:00', priority: 1,
    });
    expect(t.status).toBe(201);
    expect(t.body.due_at).toBe('2026-12-10T08:00:00.000Z');
    const split = await api('POST', `/api/tasks/${t.body.id}/split`, { first_start: '2026-12-01T18:00:00+02:00', chunk_minutes: 60 });
    expect(split.body).toHaveLength(3);
    const s = await api('PATCH', `/api/sessions/${split.body[0].id}`, { status: 'done', actual_minutes: 75, version: split.body[0].version });
    expect(s.body.status).toBe('done');
    const detail = await api('GET', `/api/tasks/${t.body.id}`);
    expect(detail.body.progress).toMatchObject({ done: 75, remaining: 105, scheduled: 120, unscheduled: 0 });
    const f = await api('POST', `/api/tasks/${t.body.id}/files`, { name: 'Slides', url: 'https://example.org/slides.pdf' });
    expect(f.status).toBe(201);
    const rule = await api('POST', '/api/recurrences', {
      title: 'Java lecture', type: 'lecture', freq: 'weekly', by_weekday: [1], start_date: '2026-11-30',
      session_time: '14:00', session_minutes: 120,
    });
    expect(rule.status).toBe(201);
    const ov = await api('GET', '/api/overview');
    expect(ov.status).toBe(200);
    expect(ov.body.workload.open_tasks).toBe(5); // exam prep + 4 weekly lectures (30 Nov … 21 Dec)
    expect((await api('DELETE', `/api/tasks/${t.body.id}`)).body).toEqual({ ok: true });
    expect((await api('GET', `/api/tasks/${t.body.id}`)).status).toBe(404);
  });

  it('validation errors are 400 with the field; unknown routes 404; wrong method 405', async () => {
    const bad = await api('POST', '/api/tasks', { title: '', type: 'study' });
    expect(bad).toMatchObject({ status: 400, body: { field: 'title' } });
    expect((await api('POST', '/api/tasks', { title: 'x', type: 'party' })).body.field).toBe('type');
    expect((await api('POST', '/api/tasks', { title: 'x', type: 'other', due_at: '2026-12-01 10:00' })).body.field).toBe('due_at');
    expect((await api('POST', '/api/tasks', { title: 'x', type: 'other', url: 'javascript:alert(1)' })).body.field).toBe('url');
    expect((await api('GET', '/api/nope')).status).toBe(404);
    expect((await api('PUT', '/api/tasks')).status).toBe(405);
    expect((await api('POST', '/api/sync/run')).status).toBe(400);
  });
});

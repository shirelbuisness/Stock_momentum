import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { b64u, encryptPayload, isPushEndpoint, vapidAuthorization, type VapidKeys } from '../src/push/webpush';
import { buildReminder, sendDueReminders, type PushConfig } from '../src/repo/push';
import { getUser, resolveUser, type User } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 in Jerusalem
const TZ = 'Asia/Jerusalem';
type TestDb = ReturnType<typeof createTestDb>;
const dec = new TextDecoder();

function client(db: TestDb, user: User, extra: Partial<ApiContext> = {}) {
  const ctx: ApiContext = { db, user, now: () => NOW, ring: null, icalAllowedHosts: [], ...extra };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as any };
  };
}

async function vapidKeys(): Promise<VapidKeys> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey) as JsonWebKey;
  return { publicKey: b64u.encode(raw), privateKey: jwk.d!, subject: 'mailto:test@example.org' };
}

/** A browser: its own ECDH key pair and auth secret, and the receiving half of RFC 8291. */
async function fakeBrowser(endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const hmac = async (k: Uint8Array, d: Uint8Array) => new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d));
  return {
    subscription: { endpoint, keys: { p256dh: b64u.encode(pub), auth: b64u.encode(auth) } },
    async decrypt(body: Uint8Array): Promise<unknown> {
      const salt = body.slice(0, 16);
      const idlen = body[20]!;
      const asPub = body.slice(21, 21 + idlen);
      const ct = body.slice(21 + idlen);
      const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey } as any, kp.privateKey, 256));
      const te = new TextEncoder();
      const ikm = await hmac(await hmac(auth, secret), new Uint8Array([...te.encode('WebPush: info\0'), ...pub, ...asPub, 1]));
      const prk = await hmac(salt, ikm);
      const cek = (await hmac(prk, te.encode('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
      const nonce = (await hmac(prk, te.encode('Content-Encoding: nonce\0\x01'))).slice(0, 12);
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce },
        await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), ct));
      expect(pt[pt.length - 1]).toBe(2); // last-record delimiter
      return JSON.parse(dec.decode(pt.slice(0, -1)));
    },
  };
}

/** Records every push request; answers with `status`. */
function pushService(status = 201) {
  const calls: { url: string; headers: Headers; body: Uint8Array }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe('Web Push primitives', () => {
  it('matches the RFC 8291 Appendix A test vector', async () => {
    const out = await encryptPayload(
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      new TextEncoder().encode('When I grow up, I want to be a watermelon'),
      {
        salt: b64u.decode('DGv6ra1nlYgDCS1FRnbzlw'),
        asPublic: b64u.decode('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'),
        asPrivate: b64u.decode('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
      },
    );
    expect(b64u.encode(out.slice(0, 86))).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    expect(b64u.encode(out.slice(86))).toBe('8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ');
  });

  it('signs a VAPID token the push service can verify', async () => {
    const keys = await vapidKeys();
    const h = await vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, Date.parse(NOW));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(dec.decode(b64u.decode(m[2]!)));
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: Date.parse(NOW) / 1000 + 43_200, sub: 'mailto:test@example.org' });
    const pub = await crypto.subtle.importKey('raw', b64u.decode(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.decode(m[3]!), new TextEncoder().encode(`${m[1]}.${m[2]}`));
    expect(ok).toBe(true);
  });

  it('only talks to real push services', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://web.push.apple.com/abc', 'https://wns2-db5p.notify.windows.com/w/?token=x']) expect(isPushEndpoint(ok)).toBe(true);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'not a url'])
      expect(isPushEndpoint(bad)).toBe(false);
  });
});

let db: TestDb;
let alice: User;
let bob: User;
let push: PushConfig;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, TZ, NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, TZ, NOW);
  push = { keys: await vapidKeys() };
});

describe('reminder devices API', () => {
  it('saves, moves and removes subscriptions per user, and validates them', async () => {
    const off = client(db, alice);
    expect((await off('GET', '/api/me')).body.push_public_key).toBeNull();
    const b = await fakeBrowser();
    expect((await off('POST', '/api/push/subscriptions', b.subscription)).status).toBe(503);

    const api = client(db, alice, { push });
    expect((await api('GET', '/api/me')).body.push_public_key).toBe(push.keys.publicKey);
    expect((await api('POST', '/api/push/subscriptions', { ...b.subscription, endpoint: 'https://evil.example/x' })).status).toBe(400);
    expect((await api('POST', '/api/push/subscriptions', { ...b.subscription, keys: { p256dh: 'x', auth: 'y' } })).status).toBe(400);
    const notOnCurve = `BA${'A'.repeat(85)}`;
    expect((await api('POST', '/api/push/subscriptions', { ...b.subscription, keys: { ...b.subscription.keys, p256dh: notOnCurve } })).status).toBe(400);
    expect((await api('POST', '/api/push/subscriptions', b.subscription)).body).toEqual({ devices: 1 });
    expect((await api('POST', '/api/push/subscriptions', b.subscription)).body).toEqual({ devices: 1 }); // idempotent

    // Same browser, now signed in as Bob: the device moves to Bob.
    const asBob = client(db, bob, { push });
    expect((await asBob('POST', '/api/push/subscriptions', b.subscription)).body).toEqual({ devices: 1 });
    expect((await api('GET', '/api/push/devices')).body).toEqual({ devices: 0 });
    // Alice cannot remove Bob's device.
    await api('POST', '/api/push/unsubscribe', { endpoint: b.subscription.endpoint });
    expect((await asBob('GET', '/api/push/devices')).body).toEqual({ devices: 1 });
    expect((await asBob('POST', '/api/push/unsubscribe', { endpoint: b.subscription.endpoint })).body).toEqual({ devices: 0 });

    for (let i = 0; i < 10; i++) await api('POST', '/api/push/subscriptions', (await fakeBrowser()).subscription);
    expect(await api('POST', '/api/push/subscriptions', (await fakeBrowser()).subscription)).toMatchObject({ status: 409, body: { code: 'too_many_devices' } });
  });

  it('sets the reminder hour (or turns it off) through /api/me', async () => {
    const api = client(db, alice, { push });
    const me = (await api('GET', '/api/me')).body;
    expect(me.reminder_hour).toBeNull();
    const on = (await api('PATCH', '/api/me', { version: me.version, reminder_hour: 7 })).body;
    expect(on.reminder_hour).toBe(7);
    expect((await api('PATCH', '/api/me', { version: on.version, reminder_hour: 24 })).status).toBe(400);
    expect((await api('PATCH', '/api/me', { version: on.version, reminder_hour: null })).body.reminder_hour).toBeNull();
  });
});

describe('daily reminder', () => {
  const setup = async () => {
    const api = client(db, alice, { push });
    const course = (await api('POST', '/api/courses', { name: 'Bio' })).body;
    const essay = (await api('POST', '/api/tasks', { title: 'Essay', type: 'assignment', course_id: course.id, due_at: '2026-12-05T21:59:00Z' })).body;
    await api('POST', `/api/tasks/${essay.id}/sessions`, { start_at: '2026-11-30T14:00:00Z', minutes: 60 }); // 16:00 local
    await api('POST', '/api/tasks', { title: 'Midterm', type: 'exam_prep', course_id: course.id, due_at: '2026-12-04T07:00:00Z' });
    await api('POST', '/api/tasks', { title: 'Old reading', type: 'reading', due_at: '2026-11-28T10:00:00Z' });
    const topic = (await api('POST', '/api/topics', { name: 'Krebs cycle', course_id: course.id })).body;
    // A rating of 1 two days ago makes its review due yesterday, which is overdue now.
    await db.prepare("INSERT INTO topic_ratings (id, topic_id, rating, rated_at) VALUES ('r1', ?, 1, '2026-11-28T08:00:00Z')").bind(topic.id).run();
    await db.prepare("UPDATE topics SET review_interval_days = 1, next_review_on = '2026-11-29' WHERE id = ?").bind(topic.id).run();
    return api;
  };

  it('says what matters today, in local time', async () => {
    await setup();
    const msg = await buildReminder(db, await getUser(db, alice.id), NOW);
    expect(msg).toEqual({
      title: 'Today: 1 study session · 1 review',
      // The day's quote rides along (30 Nov 2026 falls on Dieter Rams).
      body: 'First at 16:00: Essay. Review: Krebs cycle. Midterm in 4 days. 1 task overdue.\n\n“Less, but better.” (Dieter Rams)',
      url: '/#/overview',
    });
    expect(await buildReminder(db, await getUser(db, bob.id), NOW)).toBeNull(); // empty day: no message
  });

  it('sends once per local day at the chosen hour, encrypted for the device, and drops dead devices', async () => {
    const api = await setup();
    const phone = await fakeBrowser();
    const laptop = await fakeBrowser('https://updates.push.services.mozilla.com/wpush/v2/gone');
    await api('POST', '/api/push/subscriptions', phone.subscription);
    await api('POST', '/api/push/subscriptions', laptop.subscription);
    const me = (await api('GET', '/api/me')).body;
    await api('PATCH', '/api/me', { version: me.version, reminder_hour: 11 });

    const svc = pushService(201);
    const gone = pushService(410);
    const fetchFn = ((url: string, init: RequestInit) => (url.includes('mozilla') ? gone.fetchFn : svc.fetchFn)(url, init)) as typeof fetch;
    const cfg = { ...push, fetchFn };
    expect(await sendDueReminders(db, cfg, NOW)).toEqual({ users: 0, sent: 0 }); // 10:00 local, hour is 11
    expect(await sendDueReminders(db, cfg, '2026-11-30T09:17:00.000Z')).toEqual({ users: 1, sent: 1 }); // 11:17 local
    expect(svc.calls).toHaveLength(1);
    const call = svc.calls[0]!;
    expect(call.url).toBe(phone.subscription.endpoint);
    expect(call.headers.get('content-encoding')).toBe('aes128gcm');
    expect(call.headers.get('authorization')).toMatch(/^vapid t=.+, k=/);
    expect(await phone.decrypt(call.body)).toMatchObject({ title: 'Today: 1 study session · 1 review' });
    expect((await api('GET', '/api/push/devices')).body).toEqual({ devices: 1 }); // the 410 device was removed

    expect(await sendDueReminders(db, cfg, '2026-11-30T10:17:00.000Z')).toEqual({ users: 0, sent: 0 }); // once a day
    expect(await sendDueReminders(db, cfg, '2026-12-01T09:17:00.000Z')).toMatchObject({ users: 1 }); // next day
    // Outside the 3-hour window (e.g. the cron was down all morning), the day is skipped.
    expect(await sendDueReminders(db, cfg, '2026-12-02T13:17:00.000Z')).toEqual({ users: 0, sent: 0 });
  });

  it('keeps a device through a few failures and drops it after five in a row', async () => {
    const api = client(db, alice, { push: { ...push, fetchFn: pushService(500).fetchFn } });
    await api('POST', '/api/push/subscriptions', (await fakeBrowser()).subscription);
    for (let i = 1; i <= 4; i++) {
      expect((await api('POST', '/api/push/test', {})).body).toEqual({ sent: 0, failed: 1 });
      expect((await api('GET', '/api/push/devices')).body).toEqual({ devices: 1 });
    }
    await api('POST', '/api/push/test', {});
    expect((await api('GET', '/api/push/devices')).body).toEqual({ devices: 0 });
  });

  it('"send a test" reports missing setup and devices plainly', async () => {
    expect((await client(db, alice)('POST', '/api/push/test', {})).body).toMatchObject({ code: 'push_not_configured' });
    const api = client(db, alice, { push: { ...push, fetchFn: pushService().fetchFn } });
    expect((await api('POST', '/api/push/test', {})).body).toMatchObject({ code: 'no_devices' });
    const b = await fakeBrowser();
    await api('POST', '/api/push/subscriptions', b.subscription);
    expect((await api('POST', '/api/push/test', {})).body).toEqual({ sent: 1, failed: 0 });
  });
});

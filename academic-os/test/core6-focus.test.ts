import { beforeEach, describe, expect, it } from 'vitest';
import { examCountdown } from '../src/domain/exams';
import { QUOTES, quoteFor } from '../src/domain/quotes';
import { addDays } from '../src/domain/time';
import { b64u, type VapidKeys } from '../src/push/webpush';
import { sendDueReminders, type PushConfig } from '../src/repo/push';
import { getUser, resolveUser, type User } from '../src/repo/users';
import { weeklyMessage, weeklySummary } from '../src/repo/weekly';
import { handleApi, type ApiContext } from '../src/worker/api';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 in Jerusalem
const SUNDAY = '2026-12-06T08:00:00.000Z'; // Sun 6 Dec 2026, 10:00 in Jerusalem
const TZ = 'Asia/Jerusalem';
type TestDb = ReturnType<typeof createTestDb>;

function client(db: TestDb, user: User, now = NOW, extra: Partial<ApiContext> = {}) {
  const ctx: ApiContext = { db, user, now: () => now, ring: null, icalAllowedHosts: [], ...extra };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as any };
  };
}

let db: TestDb;
let alice: User;
let bob: User;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, TZ, NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, TZ, NOW);
});

describe('daily quote', () => {
  it('every quote has text, an author and a source, and none repeats', () => {
    expect(QUOTES.length).toBeGreaterThanOrEqual(20);
    for (const q of QUOTES) for (const v of [q.text, q.author, q.source]) expect(v.trim().length).toBeGreaterThan(1);
    expect(new Set(QUOTES.map((q) => q.text)).size).toBe(QUOTES.length);
  });

  it('is the same all day, changes daily and cycles through the whole list', () => {
    const days = Array.from({ length: QUOTES.length }, (_, i) => quoteFor(addDays('2026-11-30', i)));
    expect(new Set(days).size).toBe(QUOTES.length);
    expect(quoteFor(addDays('2026-11-30', QUOTES.length))).toBe(days[0]);
    expect(quoteFor('2025-03-01')).toBeDefined(); // dates before the anchor still work
  });

  it('comes with the overview', async () => {
    const o = (await client(db, alice)('GET', '/api/overview')).body;
    expect(o.quote).toEqual(quoteFor('2026-11-30'));
  });
});

describe('exam countdown', () => {
  const progress = (estimated: number | null, done: number, scheduled: number) => ({
    estimated, done, scheduled, remaining: estimated === null ? null : Math.max(0, estimated - done),
    unscheduled: estimated === null ? null : Math.max(0, estimated - done - scheduled), overdueSessions: 0,
  });
  const exam = (id: string, due_at: string, p: ReturnType<typeof progress>, extra = {}) => ({
    id, title: id, course_id: null, type: 'exam_prep' as const, due_at, status: 'todo', review_topic_id: null, progress: p, ...extra,
  });

  it('judges the pace from planned and unplanned prep time', () => {
    const out = examCountdown([
      exam('needs plan', '2026-12-04T07:00:00Z', progress(600, 60, 120)), // 420 unplanned over 4 days = 105/day
      exam('at risk', '2026-12-02T07:00:00Z', progress(600, 0, 0)),      // 600 over 2 days = 300/day > 120
      exam('on pace', '2026-12-10T07:00:00Z', progress(300, 100, 200)),
      exam('ready', '2026-12-12T07:00:00Z', progress(300, 300, 0)),
      exam('no estimate', '2026-12-20T07:00:00Z', progress(null, 0, 0)),
      exam('today', '2026-11-30T15:00:00Z', progress(90, 0, 0), { type: 'quiz' }), // 90 unplanned, 0 days: all today
      exam('too far', '2027-03-01T07:00:00Z', progress(60, 0, 0)),
      exam('passed', '2026-11-29T07:00:00Z', progress(60, 0, 0)),
      exam('done', '2026-12-03T07:00:00Z', progress(60, 0, 0), { status: 'done' }),
      exam('a review', '2026-12-03T07:00:00Z', progress(20, 0, 0), { review_topic_id: 't1' }),
      exam('an essay', '2026-12-03T07:00:00Z', progress(60, 0, 0), { type: 'assignment' }),
    ], NOW, TZ, 120);
    expect(out.map((e) => [e.title, e.days_left, e.status, e.per_day_needed])).toEqual([
      ['today', 0, 'needs_plan', 90],
      ['at risk', 2, 'at_risk', 300],
      ['needs plan', 4, 'needs_plan', 105],
      ['on pace', 10, 'on_pace', 0],
      ['ready', 12, 'ready', 0],
      ['no estimate', 20, 'no_estimate', 0],
    ]);
  });

  it('shows on the overview with the topics each exam covers', async () => {
    const api = client(db, alice);
    const bio = (await api('POST', '/api/courses', { name: 'Bio' })).body;
    const mid = (await api('POST', '/api/tasks', { title: 'Midterm', type: 'exam_prep', course_id: bio.id, estimated_minutes: 300, due_at: '2026-12-04T07:00:00Z' })).body;
    await api('POST', `/api/tasks/${mid.id}/sessions`, { start_at: '2026-12-01T14:00:00Z', minutes: 60 });
    const strong = (await api('POST', '/api/topics', { name: 'Glycolysis', course_id: bio.id })).body;
    await api('POST', `/api/topics/${strong.id}/ratings`, { rating: 5 });
    const krebs = (await api('POST', '/api/topics', { name: 'Krebs cycle', course_id: bio.id })).body; // unrated = weak
    await api('POST', '/api/topics', { name: 'Lab safety', course_id: bio.id }); // in the course, not on the midterm
    await api('PUT', `/api/tasks/${mid.id}/topics`, { topic_ids: [strong.id, krebs.id] });
    // A nearer quiz with no linked topics covers the whole course; it must not hide the midterm's topics.
    await api('POST', '/api/tasks', { title: 'Lab quiz', type: 'quiz', course_id: bio.id, due_at: '2026-12-02T07:00:00Z' });
    await client(db, bob)('POST', '/api/tasks', { title: 'Bob exam', type: 'exam_prep', due_at: '2026-12-03T07:00:00Z' });

    const o = (await api('GET', '/api/overview')).body;
    expect(o.exams.map((e: any) => [e.title, e.topics, e.weak_topics])).toEqual([['Lab quiz', 3, 2], ['Midterm', 2, 1]]);
    expect(o.exams[1]).toMatchObject({
      task_id: mid.id, title: 'Midterm', days_left: 4, estimated: 300, done: 0, scheduled: 60, unscheduled: 240,
      per_day_needed: 60, status: 'needs_plan', topics: 2, weak_topics: 1,
    });
  });
});

describe('weekly summary', () => {
  const setup = async () => {
    const api = client(db, alice, SUNDAY);
    const bio = (await api('POST', '/api/courses', { name: 'Bio' })).body;
    const chem = (await api('POST', '/api/courses', { name: 'Chem' })).body;
    const essay = (await api('POST', '/api/tasks', { title: 'Essay', type: 'assignment', course_id: bio.id, due_at: '2026-12-09T21:00:00Z' })).body;
    const lab = (await api('POST', '/api/tasks', { title: 'Lab', type: 'assignment', course_id: chem.id })).body;
    // Last week (Sun 29 Nov – Sat 5 Dec): 90 min Bio (actual 80 recorded) + 45 Chem done, one skipped.
    await api('POST', `/api/tasks/${essay.id}/sessions`, { start_at: '2026-12-01T14:00:00Z', minutes: 90, status: 'done', actual_minutes: 80 });
    await api('POST', `/api/tasks/${lab.id}/sessions`, { start_at: '2026-12-03T14:00:00Z', minutes: 45, status: 'done' });
    await api('POST', `/api/tasks/${lab.id}/sessions`, { start_at: '2026-12-04T14:00:00Z', minutes: 30, status: 'skipped' });
    // Starts before the window (23:30 on Sat 28th, ends after midnight): not counted.
    await api('POST', `/api/tasks/${lab.id}/sessions`, { start_at: '2026-11-28T21:30:00Z', minutes: 60, status: 'done' });
    // This week: 120 planned.
    await api('POST', `/api/tasks/${essay.id}/sessions`, { start_at: '2026-12-07T14:00:00Z', minutes: 120 });
    const old = (await api('POST', '/api/tasks', { title: 'Reading', type: 'reading' })).body;
    await db.prepare("UPDATE tasks SET status = 'done', completed_at = '2026-12-02T10:00:00Z' WHERE id = ?").bind(old.id).run();
    const t = (await api('POST', '/api/topics', { name: 'Krebs cycle', course_id: bio.id })).body;
    await db.prepare("INSERT INTO topic_ratings (id, topic_id, rating, rated_at) VALUES ('r1', ?, 2, '2026-12-02T08:00:00Z')").bind(t.id).run();
    await api('POST', '/api/tasks', { title: 'Midterm', type: 'exam_prep', course_id: bio.id, due_at: '2026-12-10T07:00:00Z' });
    return { api, bio, chem };
  };

  it('adds up last week and previews this week in local days', async () => {
    const { bio, chem } = await setup();
    const s = await weeklySummary(db, await getUser(db, alice.id), SUNDAY);
    expect(s).toMatchObject({
      from: '2026-11-29', to: '2026-12-06', studied_minutes: 125, sessions_done: 2, sessions_skipped: 1,
      tasks_done: 1, reviews_done: 0, topics_rated: 1,
      by_course: [{ course_id: bio.id, minutes: 80 }, { course_id: chem.id, minutes: 45 }],
      weak_topics: [{ name: 'Krebs cycle', mastery: 2 }],
      next_week: { planned_minutes: 120, tasks_due: 2 },
    });
    expect(s.next_week.exams.map((e) => [e.title, e.days_left])).toEqual([['Midterm', 4]]);
    expect(weeklyMessage(s)).toEqual({
      title: 'Your week',
      body: 'Last week: 2h 5m studied, 1 task, 0 reviews done. Weakest: Krebs cycle. Midterm in 4 days. This week: 2h planned, 2 tasks due.',
      url: '/#/week', tag: 'academic-os-weekly',
    });
    // Other users see only their own week.
    expect((await client(db, bob, SUNDAY)('GET', '/api/weekly-summary')).body).toMatchObject({ studied_minutes: 0, weak_topics: [] });
  });

  it('goes out once on Sunday at the reminder hour, as its own notification', async () => {
    const { api } = await setup();
    const keys = await vapidKeys();
    const calls: string[] = [];
    const fetchFn = (async () => { calls.push('x'); return new Response(null, { status: 201 }); }) as unknown as typeof fetch;
    const cfg: PushConfig = { keys, fetchFn };
    const pushApi = client(db, alice, SUNDAY, { push: cfg });
    await pushApi('POST', '/api/push/subscriptions', await fakeSubscription());
    const me = (await api('GET', '/api/me')).body;
    await api('PATCH', '/api/me', { version: me.version, reminder_hour: 9 });

    // Saturday 09:17: only the daily reminder.
    await sendDueReminders(db, cfg, '2026-12-05T07:17:00.000Z');
    expect(calls).toHaveLength(1);
    // Sunday 09:17: daily + weekly; a later run the same day sends neither again.
    expect(await sendDueReminders(db, cfg, '2026-12-06T07:17:00.000Z')).toEqual({ users: 1, sent: 2 });
    expect(await sendDueReminders(db, cfg, '2026-12-06T08:17:00.000Z')).toEqual({ users: 0, sent: 0 });
    expect((await getUser(db, alice.id)).last_weekly_on).toBe('2026-12-06');
    // Monday: daily only.
    expect(await sendDueReminders(db, cfg, '2026-12-07T07:17:00.000Z')).toMatchObject({ sent: 1 });
  });
});

async function vapidKeys(): Promise<VapidKeys> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey) as JsonWebKey;
  return { publicKey: b64u.encode(raw), privateKey: jwk.d!, subject: 'mailto:test@example.org' };
}

async function fakeSubscription() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`, keys: { p256dh: b64u.encode(pub), auth: b64u.encode(crypto.getRandomValues(new Uint8Array(16))) } };
}

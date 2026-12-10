// API-level tests for the Core 3 (topics, ratings, reviews, prerequisites) and Core 4
// (study hours, auto-plan) routes: status codes, ownership, versions and validation through
// handleApi, the same path production uses after authentication.
import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { resolveUser, type User } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 in Jerusalem
const TZ = 'Asia/Jerusalem';
type TestDb = ReturnType<typeof createTestDb>;
function client(db: TestDb, user: User, now = NOW) {
  const ctx: ApiContext = { db, user, now: () => now, ring: null, icalAllowedHosts: [] };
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
let a: ReturnType<typeof client>;
let b: ReturnType<typeof client>;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, TZ, NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, TZ, NOW);
  a = client(db, alice);
  b = client(db, bob);
});

describe('topics API', () => {
  it('creates, reads, edits with versions, and deletes', async () => {
    const course = (await a('POST', '/api/courses', { name: 'Bio' })).body;
    const t = await a('POST', '/api/topics', { name: '  Krebs cycle ', course_id: course.id });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ name: 'Krebs cycle', course_id: course.id, version: 1, next_review_on: null });
    expect((await a('POST', '/api/topics', { name: '' })).status).toBe(400);
    expect((await a('POST', '/api/topics', {})).status).toBe(400);
    expect((await a('POST', '/api/topics', { name: 'x'.repeat(201) })).status).toBe(400);

    const got = await a('GET', `/api/topics/${t.body.id}`);
    expect(got.body).toMatchObject({ name: 'Krebs cycle', course_name: 'Bio', mastery: null, ratings: 0, review_due: false });
    expect((await a('GET', `/api/topics?course_id=${course.id}`)).body).toHaveLength(1);

    expect((await a('PATCH', `/api/topics/${t.body.id}`, { name: 'TCA cycle' })).status).toBe(428);
    const edited = await a('PATCH', `/api/topics/${t.body.id}`, { name: 'TCA cycle', version: 1 });
    expect(edited.body).toMatchObject({ name: 'TCA cycle', version: 2 });
    const stale = await a('PATCH', `/api/topics/${t.body.id}`, { name: 'Old tab', version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.current).toMatchObject({ name: 'TCA cycle', version: 2 });

    // A link to where the topic's quiz lives (e.g. Moodle); only http(s).
    const linked = await a('PATCH', `/api/topics/${t.body.id}`, { quiz_url: 'https://moodle.tau.ac.il/mod/quiz/view.php?id=42', version: 2 });
    expect(linked.body).toMatchObject({ quiz_url: 'https://moodle.tau.ac.il/mod/quiz/view.php?id=42', version: 3 });
    expect((await a('GET', `/api/topics/${t.body.id}`)).body.quiz_url).toBe('https://moodle.tau.ac.il/mod/quiz/view.php?id=42');
    for (const bad of ['javascript:alert(1)', 'not a url', 'ftp://x.example/q']) {
      expect((await a('PATCH', `/api/topics/${t.body.id}`, { quiz_url: bad, version: 3 })).status).toBe(400);
    }
    expect((await a('PATCH', `/api/topics/${t.body.id}`, { quiz_url: null, version: 3 })).body.quiz_url).toBeNull();
    expect((await a('POST', '/api/topics', { name: 'With link', quiz_url: 'https://moodle.example.edu/q' })).body.quiz_url).toBe('https://moodle.example.edu/q');

    expect((await a('PUT', `/api/topics/${t.body.id}`, {})).status).toBe(405);
    expect((await a('DELETE', `/api/topics/${t.body.id}`)).body).toEqual({ ok: true });
    expect((await a('GET', `/api/topics/${t.body.id}`)).status).toBe(404);
  });

  it('every topic route refuses another user\'s topic', async () => {
    const t = (await a('POST', '/api/topics', { name: 'Mine' })).body;
    const other = (await b('POST', '/api/topics', { name: 'Bob topic' })).body;
    const task = (await a('POST', '/api/tasks', { title: 'Exam', type: 'exam_prep' })).body;
    const tries: [string, string, unknown?][] = [
      ['GET', `/api/topics/${t.id}`], ['PATCH', `/api/topics/${t.id}`, { name: 'x', version: 1 }],
      ['DELETE', `/api/topics/${t.id}`], ['GET', `/api/topics/${t.id}/ratings`],
      ['POST', `/api/topics/${t.id}/ratings`, { rating: 1 }], ['POST', `/api/topics/${t.id}/prerequisites`, { requires_id: other.id }],
      ['DELETE', `/api/topics/${t.id}/prerequisites/${other.id}`],
      ['GET', `/api/tasks/${task.id}/topics`], ['PUT', `/api/tasks/${task.id}/topics`, { topic_ids: [other.id] }],
    ];
    for (const [m, p, body] of tries) expect([m, p, (await b(m, p, body)).status]).toEqual([m, p, 404]);
    // Bob cannot link Alice's topic to his own task, or require it.
    const bobTask = (await b('POST', '/api/tasks', { title: 'Mine', type: 'quiz' })).body;
    expect((await b('PUT', `/api/tasks/${bobTask.id}/topics`, { topic_ids: [t.id] })).status).toBe(400);
    expect((await b('POST', `/api/topics/${other.id}/prerequisites`, { requires_id: t.id })).status).toBe(400);
    // Lists and summaries never show the other user's rows.
    expect((await b('GET', '/api/topics')).body.map((x: any) => x.name)).toEqual(['Bob topic']);
    expect((await b('GET', '/api/topics/weak')).body.map((x: any) => x.topic.name)).toEqual(['Bob topic']);
    expect((await b('GET', '/api/topics/plan')).body.map((x: any) => x.topic.name)).toEqual(['Bob topic']);
    expect((await a('GET', `/api/topics/${t.id}`)).body.version).toBe(1); // nothing changed
  });

  it('ratings: validated, schedule the next review, and show up in weak areas', async () => {
    const t = (await a('POST', '/api/topics', { name: 'Recursion' })).body;
    for (const bad of [{}, { rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: '3' }]) {
      expect((await a('POST', `/api/topics/${t.id}/ratings`, bad)).status).toBe(400);
    }
    expect((await a('POST', `/api/topics/${t.id}/ratings`, { rating: 3, session_id: 'nope' })).status).toBe(400);
    const r = await a('POST', `/api/topics/${t.id}/ratings`, { rating: 2 });
    expect(r.status).toBe(201);
    expect(r.body.topic).toMatchObject({ mastery: 2, review_interval_days: 1, next_review_on: '2026-12-01' });
    expect((await a('GET', `/api/topics/${t.id}/ratings`)).body).toMatchObject([{ rating: 2 }]);
    expect((await a('GET', '/api/topics/weak')).body[0]).toMatchObject({ topic: { id: t.id }, reasons: ['low_mastery'] });
    // A review task for tomorrow exists now, and rating from it completes it.
    const review = (await a('GET', '/api/tasks?status=all')).body.find((x: any) => x.review_topic_id === t.id);
    expect(review).toMatchObject({ title: 'Review: Recursion', type: 'revision', estimated_minutes: 20 });
    await a('POST', `/api/topics/${t.id}/ratings`, { rating: 4, task_id: review.id });
    expect((await a('GET', `/api/tasks/${review.id}`)).body.task.status).toBe('done');
  });

  it('prerequisites: no loops, no self-links, and the study order respects them', async () => {
    const [x, y, z] = await Promise.all(['Algebra', 'Calculus', 'ODEs'].map(async (n) => (await a('POST', '/api/topics', { name: n })).body));
    expect((await a('POST', `/api/topics/${y.id}/prerequisites`, { requires_id: x.id })).status).toBe(201);
    expect((await a('POST', `/api/topics/${z.id}/prerequisites`, { requires_id: y.id })).status).toBe(201);
    expect((await a('POST', `/api/topics/${z.id}/prerequisites`, { requires_id: y.id })).status).toBe(201); // idempotent
    expect((await a('POST', `/api/topics/${x.id}/prerequisites`, { requires_id: z.id })).status).toBe(400); // loop
    expect((await a('POST', `/api/topics/${x.id}/prerequisites`, { requires_id: x.id })).status).toBe(400); // self
    expect((await a('POST', `/api/topics/${x.id}/prerequisites`, {})).status).toBe(400);
    const order = (await a('GET', '/api/topics/plan')).body.map((p: any) => p.topic.name);
    expect(order).toEqual(['Algebra', 'Calculus', 'ODEs']);
    // Rating ODEs low reports its weak prerequisite.
    const r = await a('POST', `/api/topics/${z.id}/ratings`, { rating: 1 });
    expect(r.body.weak_prerequisites.map((p: any) => p.name)).toEqual(['Calculus']);
    expect((await a('DELETE', `/api/topics/${z.id}/prerequisites/${y.id}`)).status).toBe(200);
    expect((await a('GET', `/api/topics/${z.id}`)).body.prerequisites).toEqual([]);
  });

  it('task topics: link, replace, unlink; unknown ids rejected', async () => {
    const t1 = (await a('POST', '/api/topics', { name: 'One' })).body;
    const t2 = (await a('POST', '/api/topics', { name: 'Two' })).body;
    const task = (await a('POST', '/api/tasks', { title: 'Quiz 1', type: 'quiz', due_at: '2026-12-08T08:00:00Z' })).body;
    expect((await a('PUT', `/api/tasks/${task.id}/topics`, { topic_ids: [t1.id, t2.id, t1.id] })).body.map((t: any) => t.name)).toEqual(['One', 'Two']);
    expect((await a('PUT', `/api/tasks/${task.id}/topics`, { topic_ids: [t2.id] })).body.map((t: any) => t.name)).toEqual(['Two']);
    expect((await a('GET', `/api/tasks/${task.id}/topics`)).body.map((t: any) => t.name)).toEqual(['Two']);
    expect((await a('PUT', `/api/tasks/${task.id}/topics`, { topic_ids: 'x' })).status).toBe(400);
    expect((await a('PUT', `/api/tasks/${task.id}/topics`, { topic_ids: ['missing'] })).status).toBe(400);
    // The quiz is 8 days away, so its linked (unrated) topic gets a first review; the unlinked one does not.
    await a('GET', '/api/overview');
    const reviews = (await a('GET', '/api/tasks?status=all')).body.filter((x: any) => x.review_topic_id).map((x: any) => x.title);
    expect(reviews).toEqual(['First review: Two']);
  });
});

describe('study hours and auto-plan API', () => {
  it('validates study windows and keeps them per user', async () => {
    for (const bad of [{}, { windows: 'x' }, { windows: [{ weekday: 7, start_time: '18:00', end_time: '20:00' }] },
      { windows: [{ weekday: 1, start_time: '8:00', end_time: '20:00' }] }, { windows: [{ weekday: 1, start_time: '20:00', end_time: '18:00' }] },
      { windows: Array.from({ length: 51 }, () => ({ weekday: 1, start_time: '18:00', end_time: '19:00' })) }]) {
      expect((await a('PUT', '/api/study-windows', bad)).status).toBe(400);
    }
    const w = await a('PUT', '/api/study-windows', { windows: [{ weekday: 1, start_time: '18:00', end_time: '20:00' }] });
    expect(w.status).toBe(200);
    expect(w.body).toMatchObject([{ weekday: 1, start_time: '18:00', end_time: '20:00' }]);
    expect((await b('GET', '/api/study-windows')).body).toEqual([]);
    expect((await a('PUT', '/api/study-windows', { windows: [] })).body).toEqual([]);
  });

  it('plans into study hours within the daily budget, never twice into overlapping windows, and re-plans idempotently', async () => {
    const me = (await a('GET', '/api/me')).body;
    await a('PATCH', '/api/me', { version: me.version, daily_study_minutes: 90 });
    const api = client(db, { ...alice, daily_study_minutes: 90 });
    // Every weekday 17:00–21:00, plus an overlapping 18:00–19:00 entry on Monday.
    const windows = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, start_time: '17:00', end_time: '21:00' }));
    await api('PUT', '/api/study-windows', { windows: [...windows, { weekday: 1, start_time: '18:00', end_time: '19:00' }] });
    await api('POST', '/api/tasks', { title: 'Essay', type: 'assignment', estimated_minutes: 300, due_at: '2026-12-06T21:59:00Z' });
    await api('POST', '/api/tasks', { title: 'No estimate', type: 'assignment', due_at: '2026-12-06T21:59:00Z' });

    const r = await api('POST', '/api/plan/auto', {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ created: expect.any(Number), unestimated: 1, unplaced: [] });
    expect(r.body.planned_minutes).toBe(300);
    const sessions = (await api('GET', '/api/sessions?from=2026-11-30T00:00:00Z&to=2026-12-14T00:00:00Z')).body;
    // No overlaps, all inside 17:00–21:00 local (15:00–19:00 UTC), at most 90 min per day.
    const sorted = [...sessions].sort((x: any, y: any) => x.start_at.localeCompare(y.start_at));
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].start_at >= sorted[i - 1].end_at).toBe(true);
    const perDay = new Map<string, number>();
    for (const s of sessions) {
      expect(s.start_at.slice(11, 16) >= '15:00' && s.end_at.slice(11, 16) <= '19:00').toBe(true);
      const d = s.start_at.slice(0, 10);
      perDay.set(d, (perDay.get(d) ?? 0) + (Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000);
    }
    for (const m of perDay.values()) expect(m).toBeLessThanOrEqual(90);
    // Running it again replaces its own untouched sessions instead of adding more.
    const again = (await api('POST', '/api/plan/auto', {})).body;
    expect(again.removed).toBe(r.body.created);
    expect((await api('GET', '/api/sessions?from=2026-11-30T00:00:00Z&to=2026-12-14T00:00:00Z')).body).toHaveLength(sessions.length);
    // Bob's plan is his own.
    expect((await b('POST', '/api/plan/auto', {})).body).toMatchObject({ created: 0, windows: 0 });
  });

  it('auto_plan is a boolean on /api/me', async () => {
    const me = (await a('GET', '/api/me')).body;
    expect(me.auto_plan).toBe(false);
    expect((await a('PATCH', '/api/me', { version: me.version, auto_plan: 'yes' })).status).toBe(400);
    expect((await a('PATCH', '/api/me', { version: me.version, auto_plan: true })).body.auto_plan).toBe(true);
  });
});

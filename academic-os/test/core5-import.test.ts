import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import type { ExtractedSemester } from '../src/ai/syllabus-reader';
import { claudeAi, type AiService } from '../src/ai/service';
import { sanitizeSemester } from '../src/repo/semester-import';
import { resolveUser, type User } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 in Jerusalem
const TZ = 'Asia/Jerusalem';
const SYLLABUS = 'BIO 101 Introduction to Biology, Tel Aviv University. Week 1 cells. Week 2 glycolysis. Midterm 10 Dec 2026 09:00. '.repeat(2);

type TestDb = ReturnType<typeof createTestDb>;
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

const SEMESTER: ExtractedSemester = {
  course: { name: 'Introduction to Biology', code: 'BIO 101', institution: 'Tel Aviv University' },
  topics: [{ name: 'Cells', week: 1 }, { name: 'Glycolysis', week: 2 }, { name: 'glycolysis', week: 2 }, { name: 'Genetics', week: 0 }],
  assessments: [
    { title: 'Midterm', kind: 'midterm', date: '2026-12-10', time: '09:00', weight_percent: 30, topics: ['cells', 'Glycolysis', 'Nonexistent'] },
    { title: 'Problem set 1', kind: 'assignment', date: '2026-12-03', time: '', weight_percent: 10, topics: [] },
    { title: 'Lab report 0', kind: 'assignment', date: '2026-11-20', time: '', weight_percent: 5, topics: [] }, // already past
    { title: 'Final exam', kind: 'exam', date: '', time: '', weight_percent: 55, topics: ['Genetics'] },  // date not set yet
    { title: 'Essay', kind: 'other', date: '10/12/2026', time: '23:59', weight_percent: 0, topics: [] }, // unreadable date
  ],
  warnings: ['The final exam date is not published yet.'],
};
const fakeAi = (sem: ExtractedSemester = SEMESTER) =>
  ({ readSyllabus: async () => sem, writeQuiz: async () => { throw new Error('unused'); } }) as AiService;

let db: TestDb;
let alice: User;
let bob: User;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, TZ, NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, TZ, NOW);
});

/** The preview, as the client would send it back after the student ticked items. */
const confirm = (p: any) => ({
  course: p.course,
  topics: p.topics.filter((t: any) => !t.exists),
  assessments: p.assessments.filter((a: any) => a.include),
});

describe('semester import', () => {
  it('cleans what Claude returns: real dates only, known topics, no duplicates', () => {
    const c = sanitizeSemester(SEMESTER);
    expect(c.topics.map((t) => t.name)).toEqual(['Cells', 'Glycolysis', 'Genetics']);
    expect(c.topics[2]!.week).toBeNull();
    expect(c.assessments[0]).toMatchObject({ type: 'exam_prep', due_time: '09:00', topics: ['Cells', 'Glycolysis'], estimated_minutes: 360 });
    expect(c.assessments[4]).toMatchObject({ title: 'Essay', type: 'other', due_date: null, due_time: null });
    expect(c.warnings.some((w) => w.includes('Essay'))).toBe(true);
  });

  it('previews without saving, then applies exactly what was confirmed', async () => {
    const api = client(db, alice, { ai: fakeAi() });
    const p = await api('POST', '/api/import/syllabus', { text: SYLLABUS });
    expect(p.status).toBe(200);
    expect(p.body.course).toMatchObject({ id: null, name: 'Introduction to Biology', code: 'BIO 101' });
    expect(p.body.assessments.map((a: any) => [a.title, a.include])).toEqual([
      ['Midterm', true], ['Problem set 1', true], ['Lab report 0', false], ['Final exam', false], ['Essay', false],
    ]);
    expect((await api('GET', '/api/courses')).body).toEqual([]); // preview saves nothing

    const r = await api('POST', '/api/import/apply', confirm(p.body));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ topics_created: 3, tasks_created: 2, skipped_duplicates: 0 });
    const tasks = (await api('GET', `/api/tasks?status=all&course_id=${r.body.course_id}`)).body;
    const midterm = tasks.find((t: any) => t.title === 'Midterm');
    expect(midterm).toMatchObject({ type: 'exam_prep', due_at: '2026-12-10T07:00:00.000Z', estimated_minutes: 360, priority: 1 });
    // No time given → end of the local day (23:59 in Jerusalem = 21:59 UTC).
    expect(tasks.find((t: any) => t.title === 'Problem set 1').due_at).toBe('2026-12-03T21:59:00.000Z');
    expect((await api('GET', `/api/tasks/${midterm.id}/topics`)).body.map((t: any) => t.name).sort()).toEqual(['Cells', 'Glycolysis']);
    // The midterm is 10 days away, so its unrated topics get a first review straight away.
    const reviews = (await api('GET', '/api/tasks?status=all')).body.filter((t: any) => t.review_topic_id);
    expect(reviews.map((t: any) => t.title).sort()).toEqual(['First review: Cells', 'First review: Glycolysis']);
  });

  it('a second import of the same syllabus matches the course and adds nothing twice', async () => {
    const api = client(db, alice, { ai: fakeAi() });
    const first = (await api('POST', '/api/import/syllabus', { text: SYLLABUS })).body;
    const applied = (await api('POST', '/api/import/apply', confirm(first))).body;
    const again = (await api('POST', '/api/import/syllabus', { text: SYLLABUS })).body;
    expect(again.course.id).toBe(applied.course_id); // matched by code
    expect(again.topics.every((t: any) => t.exists)).toBe(true);
    expect(again.assessments.filter((a: any) => a.duplicate).map((a: any) => a.title)).toEqual(['Midterm', 'Problem set 1']);
    expect(again.assessments.filter((a: any) => a.include)).toEqual([]);
    // Even if the client sends the duplicates anyway, apply skips them.
    const r = await api('POST', '/api/import/apply', { course: again.course, topics: again.topics, assessments: first.assessments.filter((a: any) => a.include) });
    expect(r.body).toMatchObject({ topics_created: 0, tasks_created: 0, skipped_duplicates: 2 });
    expect((await api('GET', '/api/courses')).body).toHaveLength(1);
    // The final exam had no date; once added with a date, a re-read without a date still knows it.
    await api('POST', '/api/import/apply', { course: again.course, assessments: [{ ...first.assessments[3], due_date: '2027-02-05' }] });
    const third = (await api('POST', '/api/import/syllabus', { text: SYLLABUS })).body;
    expect(third.assessments.find((a: any) => a.title === 'Final exam').duplicate).toBe(true);
  });

  it('validates the confirmed plan and keeps users apart', async () => {
    const api = client(db, alice, { ai: fakeAi() });
    expect((await api('POST', '/api/import/apply', { course: { name: 'X' } })).status).toBe(400);
    expect((await api('POST', '/api/import/apply', { course: { name: 'X' }, assessments: [{ title: 'A', type: 'nope' }] })).status).toBe(400);
    expect((await api('POST', '/api/import/apply', { course: { name: 'X' }, assessments: [{ title: 'A', type: 'quiz', due_date: '2026-13-01' }] })).status).toBe(400);
    expect((await api('POST', '/api/import/apply', { course: { name: 'X' }, assessments: [{ title: 'A', type: 'quiz', due_time: '09:00' }] })).status).toBe(400);
    expect((await api('POST', '/api/import/apply', { course: {}, topics: [{ name: 'T' }] })).status).toBe(400);

    const course = (await api('POST', '/api/courses', { name: 'Mine' })).body;
    const asBob = client(db, bob, { ai: fakeAi() });
    expect((await asBob('POST', '/api/import/apply', { course: { id: course.id }, topics: [{ name: 'T' }] })).status).toBeGreaterThanOrEqual(400);
    expect((await asBob('POST', '/api/import/syllabus', { text: SYLLABUS, course_id: course.id })).status).toBeGreaterThanOrEqual(400);
    expect((await api('GET', `/api/topics?course_id=${course.id}`)).body).toEqual([]);
    // An assessment's link to a topic the student unticked does not create that topic.
    const r = await api('POST', '/api/import/apply', {
      course: { id: course.id }, topics: [{ name: 'Kept' }],
      assessments: [{ title: 'Quiz 1', type: 'quiz', due_date: '2026-12-20', topics: ['Kept', 'Unticked'] }],
    });
    expect(r.body).toMatchObject({ topics_created: 1, tasks_created: 1 });
    expect((await api('GET', `/api/topics?course_id=${course.id}`)).body.map((t: any) => t.name)).toEqual(['Kept']);
    // Bob's preview never matches Alice's course.
    await api('POST', '/api/import/apply', confirm((await api('POST', '/api/import/syllabus', { text: SYLLABUS })).body));
    expect((await asBob('POST', '/api/import/syllabus', { text: SYLLABUS })).body.course.id).toBeNull();
  });

  it('reports a missing key and an empty result plainly', async () => {
    expect(await client(db, alice)('POST', '/api/import/syllabus', { text: SYLLABUS })).toMatchObject({ status: 503, body: { code: 'ai_not_configured' } });
    const empty = client(db, alice, { ai: fakeAi({ course: { name: '', code: '', institution: '' }, topics: [], assessments: [], warnings: ['This is a recipe, not a syllabus.'] }) });
    expect(await empty('POST', '/api/import/syllabus', { text: SYLLABUS })).toMatchObject({ status: 422, body: { error: 'This is a recipe, not a syllabus.' } });
  });

  it('sends the syllabus with today and the time zone to Claude (mocked HTTP)', async () => {
    let sent: any;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({
        id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify(SEMESTER) }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const out = await claudeAi('k', { fetchFn }).readSyllabus({ text: SYLLABUS, today: '2026-11-30', timezone: TZ });
    expect(out.course.code).toBe('BIO 101');
    expect(sent.model).toBe('claude-opus-5-5');
    expect(sent.messages[0].content[1].text).toContain('Today is 2026-11-30 (time zone Asia/Jerusalem)');
    expect(sent.output_config.format.schema.properties.assessments.items.properties.kind.enum).toContain('midterm');
  });
});

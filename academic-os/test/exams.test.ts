import { beforeEach, describe, expect, it } from 'vitest';
import { isLateSubmissionBox } from '../src/domain/workload';
import { resolveUser } from '../src/repo/users';
import { applySnapshot } from '../src/sync/merge';
import type { ExternalItem } from '../src/sync/types';
import { handleApi } from '../src/worker/api';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-12-10T08:00:00.000Z';
let db: ReturnType<typeof createTestDb>;
let a: Awaited<ReturnType<typeof client>>;
let b: Awaited<ReturnType<typeof client>>;
async function client(name: string) {
  const user = await resolveUser(db, { subject: `access:${name}`, email: `${name}@x.example` }, 'Asia/Jerusalem', NOW);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handleApi({ db, user, now: () => NOW, ring: null, icalAllowedHosts: [] }, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: r.status, body: await r.json() as any };
  };
  return Object.assign(call, { user });
}
beforeEach(async () => { db = createTestDb(); a = await client('alice'); b = await client('bob'); });

describe('late-submission boxes', () => {
  it('recognises them by title only', () => {
    for (const t of ['תיבת הגשה למאחרים - תרגיל בית 1', 'הגשות באיחור תרגיל 2', 'הגשה מאוחרת', 'תיבת מאחרים', 'Late submission - HW 1', 'HW1 late submissions']) {
      expect(isLateSubmissionBox(t), t).toBe(true);
    }
    for (const t of ['תרגיל בית 1', 'הגשת עבודה', 'Translate submission', 'Late antiquity essay', 'Latency lab', 'Plate submission']) {
      expect(isLateSubmissionBox(t), t).toBe(false);
    }
  });

  const item = (id: string, title: string): ExternalItem => ({
    externalId: id, title, type: 'assignment', dueAt: '2026-12-14T21:59:00.000Z', url: null, description: null,
    course: { externalId: 'C', name: 'Course' },
  });
  const LATE = 'תיבת הגשה למאחרים - תרגיל בית 1';
  const window = { from: '2026-12-11T00:00:00.000Z', to: '2026-12-24T00:00:00.000Z' };
  const load = (...items: ExternalItem[]) => applySnapshot(db, a.user.id, { source: 's', items, window }, NOW);
  const overview = async () => (await a('GET', '/api/overview')).body;
  const byTitle = async (t: string) => (await a('GET', '/api/tasks')).body.find((x: any) => x.title === t);

  it('stay visible but add no work until the student uses them', async () => {
    await load(item('1', 'תרגיל בית 1'), item('2', LATE));
    let o = await overview();
    expect(o.workload).toMatchObject({ open_tasks: 1, unestimated_tasks: 1 });
    expect(o.courses[0].open_tasks).toBe(1);
    expect(o.suggestions.map((s: any) => s.title)).not.toContain(LATE);
    expect(Object.values(o.buckets).flat().map((t: any) => t.title)).toContain(LATE);

    const late = await byTitle(LATE);
    await a('PATCH', `/api/tasks/${late.id}`, { version: 1, estimated_minutes: 60 });
    o = await overview();
    expect(o.workload).toMatchObject({ open_tasks: 2, remaining_minutes: 60, due_next_7d_unscheduled_minutes: 60 });
  });

  it('count again after a rename, and a manual task with such a title always counts', async () => {
    await load(item('2', LATE));
    expect((await overview()).workload.open_tasks).toBe(0);
    const late = await byTitle(LATE);
    await a('PATCH', `/api/tasks/${late.id}`, { version: 1, title: 'תרגיל בית 1' });
    expect((await overview()).workload.open_tasks).toBe(1);
    await a('POST', '/api/tasks', { title: LATE, type: 'assignment' });
    expect((await overview()).workload.open_tasks).toBe(2);
  });

  it('an item removed in Moodle stops counting unless work on it has started', async () => {
    await load(item('1', 'A'), item('2', 'B'), item('3', 'C'));
    const t = await byTitle('B');
    await a('PATCH', `/api/tasks/${t.id}`, { version: 1, status: 'in_progress' });
    await load(item('3', 'C'));
    expect((await overview()).workload.open_tasks).toBe(2); // B (started) and C
  });
});

describe('exam dates entered by hand', () => {
  async function setup() {
    const course = (await a('POST', '/api/courses', { name: 'Genetics' })).body;
    const topics = (await a('POST', '/api/topics', { course_id: course.id, titles: ['Mitosis', 'Linkage'] })).body;
    return { course, topics };
  }

  it('creates a task in local time, linked to every topic of the course', async () => {
    const { course, topics } = await setup();
    const other = (await a('POST', '/api/topics', { titles: ['Elsewhere'] })).body[0];
    const r = await a('POST', '/api/exams', { course_id: course.id, date: '2026-12-20', time: '09:00', estimated_minutes: 600 });
    expect(r.status).toBe(201);
    // Israel is UTC+2 in December: 09:00 there is 07:00 UTC.
    expect(r.body.task).toMatchObject({ title: 'Exam: Genetics', type: 'exam_prep', due_at: '2026-12-20T07:00:00.000Z', source: 'manual', course_id: course.id });
    expect(r.body.topic_ids.sort()).toEqual(topics.map((t: any) => t.id).sort());

    const l = (await a('GET', '/api/topics')).body;
    const deadline = Object.fromEntries(l.topics.map((t: any) => [t.id, [t.next_deadline, t.version]]));
    for (const t of topics) expect(deadline[t.id]).toEqual(['2026-12-20', 2]);
    expect(deadline[other.id]).toEqual([null, 1]);
    expect(l.focus[0].reason).toBe('needed_for_deadline');
    expect((await a('GET', '/api/overview')).body.workload).toMatchObject({ open_tasks: 1, remaining_minutes: 600 });
    // An editor opened before the exam was added must not save over the new link.
    expect((await a('PATCH', `/api/topics/${topics[0].id}`, { version: 1, title: 'x' })).status).toBe(409);
  });

  it('accepts a date alone, chosen topics, a title, and a summer date', async () => {
    const { course, topics } = await setup();
    const day = await a('POST', '/api/exams', { course_id: course.id, date: '2026-12-20', topic_ids: [topics[0].id], title: 'Moed A' });
    expect(day.body).toMatchObject({ task: { title: 'Moed A', due_at: '2026-12-20T21:59:00.000Z' }, topic_ids: [topics[0].id] });
    const summer = await a('POST', '/api/exams', { course_id: course.id, date: '2027-07-01', time: '09:00', topic_ids: [] });
    expect(summer.body).toMatchObject({ task: { due_at: '2027-07-01T06:00:00.000Z' }, topic_ids: [] });
  });

  it('rejects bad input and other people\'s data, and then writes nothing', async () => {
    const { course, topics } = await setup();
    const elsewhere = (await a('POST', '/api/topics', { titles: ['Elsewhere'] })).body[0];
    const good = { course_id: course.id, date: '2026-12-20' };
    for (const body of [{}, { date: '2026-12-20' }, { course_id: course.id }, { ...good, date: '2026-02-31' }, { ...good, date: '2026-12-09' },
      { ...good, time: '25:00' }, { ...good, date: '2026-12-10', time: '09:59' }, { ...good, course_id: 'nope' }, { ...good, topic_ids: 'x' },
      { ...good, topic_ids: [elsewhere.id] }, { ...good, estimated_minutes: 0 }]) {
      expect((await a('POST', '/api/exams', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await b('POST', '/api/exams', good)).status).toBe(400);
    const bobs = (await b('POST', '/api/courses', { name: 'Mine' })).body;
    expect((await b('POST', '/api/exams', { ...good, course_id: bobs.id, topic_ids: [topics[0].id] })).status).toBe(400);
    expect((await db.prepare('SELECT COUNT(*) n FROM tasks').first<{ n: number }>())!.n).toBe(0);
  });
});

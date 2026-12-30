import { beforeEach, describe, expect, it } from 'vitest';
import {
  createsCycle, learningFocus, reviewBeforeDeadline, topicState, type Evidence, type LearningTopic,
} from '../src/domain/learning';
import { resolveUser } from '../src/repo/users';
import { parseTopicPatch, updateTopic, type TopicView } from '../src/repo/learning';
import { ConflictError } from '../src/repo/util';
import { handleApi } from '../src/worker/api';
import { createTestDb } from './sqlite-d1';

const ev = (day: string, score: number, kind: Evidence['kind'] = 'quiz'): Evidence => ({ kind, score, occurred_at: `${day}T10:00:00.000Z` });
const state = (...e: Evidence[]) => topicState(e, 'UTC');

describe('mastery', () => {
  it('has no level or review before the first result', () => {
    expect(state()).toEqual({ level: 'not_started', mastery: null, last_result_on: null, review_on: null });
  });
  it('weights recent results more (hand-computed)', () => {
    // (80·1 + 50·0.6) / 1.6 = 68.75
    expect(state(ev('2026-12-01', 50), ev('2026-12-02', 80))).toMatchObject({ mastery: 69, level: 'weak' });
    // (80·1 + 50·0.6·0.5) / 1.3 = 73.08
    expect(state(ev('2026-12-01', 50, 'self_check'), ev('2026-12-02', 80))).toMatchObject({ mastery: 73, level: 'solid' });
  });
  it('does not depend on input order', () => {
    expect(state(ev('2026-12-02', 80), ev('2026-12-01', 50)).mastery).toBe(69);
  });
  it('needs two good tests on different days to be strong; self-checks never get there', () => {
    expect(state(ev('2026-12-01', 95)).level).toBe('solid');
    expect(state(ev('2026-12-01', 95), ev('2026-12-01', 95)).level).toBe('solid');
    expect(state(ev('2026-12-01', 95), ev('2026-12-02', 95)).level).toBe('strong');
    expect(state(ev('2026-12-01', 100, 'self_check'), ev('2026-12-02', 100, 'self_check'), ev('2026-12-05', 100, 'self_check')).level).toBe('solid');
  });
  it('drops after a bad result', () => {
    expect(state(ev('2026-12-01', 90), ev('2026-12-02', 90), ev('2026-12-05', 30)).level).toBe('weak');
  });
});

describe('review schedule', () => {
  it('grows 1, 3, 7 days with on-time successes', () => {
    expect(state(ev('2026-12-01', 90)).review_on).toBe('2026-12-02');
    expect(state(ev('2026-12-01', 90), ev('2026-12-02', 90)).review_on).toBe('2026-12-05');
    expect(state(ev('2026-12-01', 90), ev('2026-12-02', 90), ev('2026-12-05', 90)).review_on).toBe('2026-12-12');
  });
  it('cramming on one day does not lengthen the interval', () => {
    expect(state(ev('2026-12-01', 90), ev('2026-12-01', 95), ev('2026-12-01', 100)).review_on).toBe('2026-12-02');
  });
  it('keeps the interval on a middling result and restarts on a failure', () => {
    const base = [ev('2026-12-01', 90), ev('2026-12-02', 90)];
    expect(state(...base, ev('2026-12-05', 75)).review_on).toBe('2026-12-08');
    expect(state(...base, ev('2026-12-05', 40)).review_on).toBe('2026-12-06');
  });
  it('stops growing at 60 days', () => {
    const e: Evidence[] = [];
    let day = '2026-01-01';
    for (let i = 0; i < 9; i++) { e.push(ev(day, 95)); day = state(...e).review_on!; }
    expect((Date.parse(day) - Date.parse(e[8]!.occurred_at.slice(0, 10))) / 86_400_000).toBe(60);
  });
  it('uses the local day of the student', () => {
    const late: Evidence = { kind: 'quiz', score: 90, occurred_at: '2026-12-01T23:30:00.000Z' };
    expect(topicState([late], 'Asia/Jerusalem').review_on).toBe('2026-12-03');
  });
  it('moves a review to the day before a deadline, but not if already reviewed then', () => {
    const s = state(ev('2026-12-01', 90), ev('2026-12-02', 90), ev('2026-12-05', 90)); // review 12-12
    expect(reviewBeforeDeadline(s, '2026-12-10')).toBe('2026-12-09');
    expect(reviewBeforeDeadline(s, '2026-12-20')).toBe('2026-12-12');
    expect(reviewBeforeDeadline(s, '2026-12-06')).toBe('2026-12-12');
    expect(reviewBeforeDeadline(s, null)).toBe('2026-12-12');
  });
});

describe('prerequisites and focus order', () => {
  const T = (id: string, o: Partial<LearningTopic> = {}): LearningTopic => ({
    id, title: id, requires: [], next_deadline: null, next_deadline_task: null, level: 'not_started', mastery: null, last_result_on: null, review_on: null, ...o,
  });
  const today = '2026-12-10';
  const order = (ts: LearningTopic[]) => learningFocus(ts, today).map((f) => [f.topic_id, f.reason]);

  it('detects direct and indirect cycles', () => {
    const edges = new Map([['b', ['a']], ['c', ['b']]]);
    expect(createsCycle('a', ['c'], edges)).toBe(true);
    expect(createsCycle('a', ['a'], edges)).toBe(true);
    expect(createsCycle('c', ['a'], edges)).toBe(false);
  });
  it('orders deadline needs, due reviews, weak, then new', () => {
    expect(order([
      T('new'), T('weak', { level: 'weak', mastery: 50, review_on: '2026-12-20' }),
      T('review', { level: 'solid', mastery: 80, review_on: '2026-12-09' }),
      T('exam', { next_deadline: '2026-12-15' }),
    ])).toEqual([['exam', 'needed_for_deadline'], ['review', 'review_due'], ['weak', 'weak'], ['new', 'ready_to_learn']]);
  });
  it('puts an unmet prerequisite first and says what it unlocks', () => {
    const f = learningFocus([T('eigen', { requires: ['matrix'], next_deadline: '2026-12-15', next_deadline_task: 'Exam' }), T('matrix')], today);
    expect(f.map((x) => [x.topic_id, x.unlocks, x.deadline, x.deadline_task])).toEqual([['matrix', 'eigen', '2026-12-15', 'Exam'], ['eigen', null, '2026-12-15', 'Exam']]);
  });
  it('holds back new topics until prerequisites are solid', () => {
    const ts = (level: 'weak' | 'solid') => [T('a', { level, mastery: 60, review_on: '2027-01-01' }), T('b', { requires: ['a'] })];
    expect(order(ts('weak'))).toEqual([['a', 'weak']]);
    expect(order(ts('solid'))).toEqual([['b', 'ready_to_learn']]);
  });
  it('ignores far deadlines and terminates on a cycle in stored data', () => {
    expect(order([T('x', { next_deadline: '2027-02-01' })])).toEqual([['x', 'ready_to_learn']]);
    expect(order([T('a', { requires: ['b'], next_deadline: '2026-12-12' }), T('b', { requires: ['a'] })])).toHaveLength(2);
  });
});

describe('learning API', () => {
  const NOW = '2026-12-10T08:00:00.000Z';
  let db: ReturnType<typeof createTestDb>;
  let a: Awaited<ReturnType<typeof client>>;
  let b: Awaited<ReturnType<typeof client>>;
  async function client(name: string) {
    const user = await resolveUser(db, { subject: `access:${name}`, email: `${name}@x.example` }, 'UTC', NOW);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await handleApi({ db, user, now: () => NOW, ring: null, icalAllowedHosts: [] }, new Request(`http://localhost${path}`, {
        method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      }));
      return { status: r.status, body: await r.json() as any };
    };
    return Object.assign(call, { user, topics: async () => (await call('GET', '/api/topics')).body.topics as TopicView[] });
  }
  beforeEach(async () => { db = createTestDb(); a = await client('alice'); b = await client('bob'); });

  it('works end to end: paste topics, link, log a result, get focus', async () => {
    const course = (await a('POST', '/api/courses', { name: 'Linear algebra' })).body;
    const task = (await a('POST', '/api/tasks', { title: 'Exam', type: 'exam_prep', due_at: '2026-12-15T10:00:00Z' })).body;
    const made = (await a('POST', '/api/topics', { course_id: course.id, titles: ['כפל מטריצות', 'Eigenvalues', 'Eigenvalues'] })).body;
    expect(made.map((t: any) => t.title)).toEqual(['כפל מטריצות', 'Eigenvalues']);
    expect((await a('POST', '/api/topics', { course_id: course.id, titles: ['Eigenvalues', 'Rank'] })).body).toHaveLength(1);
    const [m, e] = made;
    expect((await a('PATCH', `/api/topics/${e.id}`, { version: 1, requires: [m.id], task_ids: [task.id] })).body.version).toBe(2);
    let r = (await a('GET', '/api/topics')).body;
    expect(r.focus.slice(0, 2).map((f: any) => [f.topic_id, f.reason])).toEqual([[m.id, 'needed_for_deadline'], [e.id, 'needed_for_deadline']]);
    expect((await a('POST', `/api/topics/${m.id}/evidence`, { kind: 'quiz', score: 90 })).status).toBe(201);
    r = (await a('GET', '/api/topics')).body;
    expect(r.topics[0]).toMatchObject({ level: 'solid', mastery: 90, review_on: '2026-12-11' });
    expect(r.topics[1]).toMatchObject({ unmet: [], next_deadline: '2026-12-15', next_deadline_task: 'Exam', task_ids: [task.id] });
    expect(r.focus[0].topic_id).toBe(e.id);

    const exp = (await a('GET', '/api/export.json')).body;
    expect([exp.topics.length, exp.topic_prerequisites.length, exp.task_topics.length, exp.topic_evidence.length]).toEqual([3, 1, 1, 1]);
    // Closing the task removes the deadline; archiving the course hides its topics.
    await a('PATCH', `/api/tasks/${task.id}`, { version: 1, status: 'done' });
    expect((await a.topics())[1]!.next_deadline).toBeNull();
    await a('PATCH', `/api/courses/${course.id}`, { version: 1, archived: 1 });
    expect(await a.topics()).toEqual([]);
  });

  it('rejects bad input', async () => {
    const [t, u] = (await a('POST', '/api/topics', { titles: ['T', 'U'] })).body;
    for (const body of [{ titles: [] }, { titles: 'x' }, { titles: [''] }, { titles: [3] }, { titles: Array(101).fill('x') }]) {
      expect((await a('POST', '/api/topics', body)).status).toBe(400);
    }
    for (const body of [{ kind: 'quiz' }, { kind: 'quiz', score: 101 }, { kind: 'quiz', score: -1 }, { kind: 'nope', score: 5 },
      { kind: 'quiz', score: 5, occurred_at: '2026-12-11T00:00:00Z' }]) {
      expect((await a('POST', `/api/topics/${t.id}/evidence`, body)).status).toBe(400);
    }
    expect((await a('PATCH', `/api/topics/${t.id}`, { title: 'x' })).status).toBe(428);
    expect((await a('PATCH', `/api/topics/${t.id}`, { version: 1, requires: [u.id] })).status).toBe(200);
    expect((await a('PATCH', `/api/topics/${u.id}`, { version: 1, requires: [t.id] })).status).toBe(400);
    expect((await a('PATCH', `/api/topics/${u.id}`, { version: 1, requires: [u.id] })).status).toBe(400);
  });

  it('keeps users apart', async () => {
    const [t] = (await a('POST', '/api/topics', { titles: ['Secret'] })).body;
    const res = (await a('POST', `/api/topics/${t.id}/evidence`, { kind: 'quiz', score: 10 })).body;
    const task = (await a('POST', '/api/tasks', { title: 'x', type: 'other' })).body;
    const course = (await a('POST', '/api/courses', { name: 'c' })).body;
    const [mine] = (await b('POST', '/api/topics', { titles: ['Mine'] })).body;
    expect(await b.topics()).toHaveLength(1);
    expect((await b('PATCH', `/api/topics/${t.id}`, { version: 1, title: 'y' })).status).toBe(404);
    expect((await b('DELETE', `/api/topics/${t.id}`)).status).toBe(404);
    expect((await b('POST', `/api/topics/${t.id}/evidence`, { kind: 'quiz', score: 1 })).status).toBe(404);
    expect((await b('DELETE', `/api/evidence/${res.id}`)).status).toBe(404);
    for (const p of [{ requires: [t.id] }, { task_ids: [task.id] }, { course_id: course.id }]) {
      expect((await b('PATCH', `/api/topics/${mine.id}`, { version: 1, ...p })).status).toBe(400);
    }
    const exp = (await b('GET', '/api/export.json')).body;
    expect([exp.topics.length, exp.topic_evidence.length]).toEqual([1, 0]);
    expect((await a.topics())[0]).toMatchObject({ title: 'Secret', evidence: [{ score: 10 }] });
  });

  it('a stale save changes nothing, even when it loses the race inside the transaction', async () => {
    const [t, u, v] = (await a('POST', '/api/topics', { titles: ['T', 'U', 'V'] })).body;
    await a('PATCH', `/api/topics/${t.id}`, { version: 1, requires: [u.id] });
    expect((await a('PATCH', `/api/topics/${t.id}`, { version: 1, requires: [v.id] })).status).toBe(409);
    const racing = { ...db, batch: async (s: Parameters<typeof db.batch>[0]) => {
      db.raw.prepare('UPDATE topics SET version = version + 1 WHERE id = ?').run(t.id);
      return db.batch(s);
    } };
    await expect(updateTopic(racing, a.user.id, t.id, parseTopicPatch({ requires: [v.id] }), 2, NOW)).rejects.toBeInstanceOf(ConflictError);
    expect((await a.topics())[0]!.requires).toEqual([u.id]);
  });

  it('deleting a course keeps its topics; deleting a topic removes its links and results', async () => {
    const course = (await a('POST', '/api/courses', { name: 'c' })).body;
    const [t, u] = (await a('POST', '/api/topics', { course_id: course.id, titles: ['T', 'U'] })).body;
    await a('PATCH', `/api/topics/${u.id}`, { version: 1, requires: [t.id] });
    const res = (await a('POST', `/api/topics/${t.id}/evidence`, { kind: 'practice', score: 80 })).body;
    await a('DELETE', `/api/courses/${course.id}`);
    expect((await a.topics()).map((x) => x.course_id)).toEqual([null, null]);
    expect((await a('DELETE', `/api/evidence/${res.id}`)).status).toBe(200);
    expect((await a.topics())[0]!.level).toBe('not_started');
    await a('DELETE', `/api/topics/${t.id}`);
    expect((await a.topics()).map((x) => [x.id, x.requires])).toEqual([[u.id, []]]);
  });
});

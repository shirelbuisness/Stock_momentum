import { beforeEach, describe, expect, it } from 'vitest';
import {
  allocateReviews, masteryOf, nextInterval, nextReviewDate, studyOrder, wouldCycle,
} from '../src/domain/mastery';
import { createCourse } from '../src/repo/courses';
import { getOverview } from '../src/repo/overview';
import { createTask, getTask, updateTask } from '../src/repo/tasks';
import {
  addPrerequisite, createTopic, deleteTopic, getTopicSummary, materializeReviews, rateTopic, setTaskTopics,
  studyPlan, updateTopic, weakAreas,
} from '../src/repo/topics';
import { ValidationError } from '../src/domain/validate';
import { resolveUser } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const TZ = 'Asia/Jerusalem';
const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 local
const day = (n: number) => new Date(Date.parse(NOW) + n * 86_400_000).toISOString();

describe('mastery domain', () => {
  it('weights recent ratings more; a single rating is its own mastery; stale after 30 days', () => {
    expect(masteryOf([], NOW).mastery).toBeNull();
    expect(masteryOf([{ rating: 4, rated_at: NOW }], NOW).mastery).toBe(4);
    // Rating 2 sixty days ago has weight 0.25; rating 5 today has weight 1 → (0.5 + 5) / 1.25 = 4.4
    const m = masteryOf([{ rating: 2, rated_at: day(-60) }, { rating: 5, rated_at: NOW }], NOW);
    expect(m.mastery).toBe(4.4);
    expect(m.last_rating).toBe(5);
    expect(m.stale).toBe(false);
    expect(masteryOf([{ rating: 5, rated_at: day(-31) }], NOW).stale).toBe(true);
  });

  it('interval ladder: low resets, 3 holds, 4–5 climbs and caps at 30', () => {
    expect(nextInterval(null, 5)).toBe(3);
    expect(nextInterval(null, 3)).toBe(1);
    expect(nextInterval(7, 4)).toBe(14);
    expect(nextInterval(7, 3)).toBe(7);
    expect(nextInterval(14, 2)).toBe(1);
    expect(nextInterval(30, 5)).toBe(30);
  });

  it('pulls a review in before an exam, but not when the exam is tomorrow', () => {
    expect(nextReviewDate('2026-12-01', 14, null)).toBe('2026-12-15');
    expect(nextReviewDate('2026-12-01', 14, '2026-12-08')).toBe('2026-12-07');
    expect(nextReviewDate('2026-12-01', 3, '2026-12-08')).toBe('2026-12-04');
    expect(nextReviewDate('2026-12-01', 3, '2026-12-02')).toBe('2026-12-04');
  });

  it('caps reviews per day: overdue land today, overflow spills forward, beyond horizon waits', () => {
    const due = ['a', 'b', 'c', 'd'].map((id) => ({ topic_id: id, due_on: '2026-11-20', exam_on: null, mastery: 3 }));
    const plan = allocateReviews(due, '2026-11-30', 1, 2, new Map([['2026-11-30', 1]]));
    expect([...plan.values()].sort()).toEqual(['2026-11-30', '2026-12-01', '2026-12-01']);
  });

  it('detects cycles and orders prerequisites first with a tie-break', () => {
    const edges: [string, string][] = [['b', 'a'], ['c', 'b']];
    expect(wouldCycle(edges, 'a', 'c')).toBe(true);
    expect(wouldCycle(edges, 'c', 'a')).toBe(false);
    expect(wouldCycle(edges, 'a', 'a')).toBe(true);
    expect(studyOrder(['c', 'b', 'a', 'z'], edges, (x, y) => x.localeCompare(y))).toEqual(['a', 'b', 'c', 'z']);
  });
});

describe('topics repo', () => {
  let db: ReturnType<typeof createTestDb>;
  let uid: string;
  beforeEach(async () => {
    db = createTestDb();
    uid = (await resolveUser(db, { subject: 'test:u1', email: 'u1@example.org' }, TZ, NOW)).id;
  });
  const openReviews = async () => (await db.prepare(
    `SELECT review_topic_id, occurrence_date, status, priority FROM tasks WHERE review_topic_id IS NOT NULL ORDER BY occurrence_date`,
  ).all<{ review_topic_id: string; occurrence_date: string; status: string; priority: number }>()).results;

  it('rating schedules a review task; rating from that task closes it and schedules the next', async () => {
    const c = await createCourse(db, uid, { name: 'Biochemistry' }, NOW);
    const t = await createTopic(db, uid, { name: 'Krebs cycle', course_id: c.id }, NOW);
    const r1 = await rateTopic(db, uid, t.id, { rating: 5, task_id: null, session_id: null }, TZ, NOW);
    expect(r1.topic.next_review_on).toBe('2026-12-03');           // first 5 → 3 days
    expect(await openReviews()).toEqual([{ review_topic_id: t.id, occurrence_date: '2026-12-03', status: 'todo', priority: 2 }]);
    expect(await materializeReviews(db, uid, TZ, NOW)).toBe(0);       // idempotent

    const later = '2026-12-03T08:00:00.000Z';
    const review = (await db.prepare('SELECT id FROM tasks WHERE review_topic_id = ?').bind(t.id).first<{ id: string }>())!;
    const r2 = await rateTopic(db, uid, t.id, { rating: 4, task_id: review.id, session_id: null }, TZ, later);
    expect((await getTask(db, uid, review.id)).status).toBe('done');
    expect(r2.topic.review_interval_days).toBe(7);
    expect(r2.topic.next_review_on).toBe('2026-12-10');
    // Next review is outside the 3-day horizon: nothing new yet.
    expect((await openReviews()).filter((r) => r.status === 'todo')).toHaveLength(0);
  });

  it('a new low rating replaces an untouched pending review; finishing a review without rating does not nag', async () => {
    const t = await createTopic(db, uid, { name: 'Recursion' }, NOW);
    await rateTopic(db, uid, t.id, { rating: 5, task_id: null, session_id: null }, TZ, NOW);   // review on 12-03
    await rateTopic(db, uid, t.id, { rating: 1, task_id: null, session_id: null }, TZ, NOW);   // review tomorrow
    expect((await openReviews()).map((r) => r.occurrence_date)).toEqual(['2026-12-01']);
    const id = (await db.prepare('SELECT id FROM tasks WHERE review_topic_id = ?').bind(t.id).first<{ id: string }>())!.id;
    await updateTask(db, uid, id, { status: 'done' }, 1, day(1));
    expect(await materializeReviews(db, uid, TZ, day(2))).toBe(0);
  });

  it('an upcoming exam pulls the review in, raises priority, and ranks the topic first among weak areas', async () => {
    const c = await createCourse(db, uid, { name: 'Genetics' }, NOW);
    const a = await createTopic(db, uid, { name: 'Mendel', course_id: c.id }, NOW);
    const b = await createTopic(db, uid, { name: 'Linkage', course_id: c.id }, NOW);
    const other = await createTopic(db, uid, { name: 'Unrelated' }, NOW);
    await rateTopic(db, uid, other.id, { rating: 1, task_id: null, session_id: null }, TZ, NOW);
    // Exam on 4 Dec covering the whole course (no topics listed).
    await createTask(db, uid, { title: 'Genetics midterm', type: 'exam_prep', course_id: c.id, due_at: '2026-12-04T08:00:00.000Z' }, NOW);
    await rateTopic(db, uid, a.id, { rating: 2, task_id: null, session_id: null }, TZ, NOW);
    const s = await getTopicSummary(db, uid, a.id, TZ, NOW);
    expect(s.exam_on).toBe('2026-12-04');
    const weak = await weakAreas(db, uid, TZ, NOW);
    // Both Genetics topics (exam in 4 days) come before the weaker unrelated topic; unrated (0) before 2.
    expect(weak.map((w) => w.topic.name)).toEqual(['Linkage', 'Mendel', 'Unrelated']);
    expect(weak[0]!.reasons).toEqual(['unrated']);
    // A 14-day gap is capped to the day before the exam.
    for (const r of [4, 5, 5]) await rateTopic(db, uid, b.id, { rating: r, task_id: null, session_id: null }, TZ, NOW);
    expect((await getTopicSummary(db, uid, b.id, TZ, NOW)).next_review_on).toBe('2026-12-03');
    expect((await openReviews()).find((r) => r.review_topic_id === b.id)!.priority).toBe(1);
    // Linking the exam to topic A only removes the exam from B.
    const exam = (await db.prepare(`SELECT id FROM tasks WHERE type = 'exam_prep'`).first<{ id: string }>())!;
    await setTaskTopics(db, uid, exam.id, { topic_ids: [a.id] });
    expect((await getTopicSummary(db, uid, b.id, TZ, NOW)).exam_on).toBeNull();
    const o = await getOverview(db, uid, NOW, TZ, 120);
    expect(o.weak_areas[0]!.topic.name).toBe('Mendel');
    expect(o.workload.at_risk.some((r) => r.title.startsWith("Review:"))).toBe(false);
  });

  it('prerequisites: rejects loops, orders prerequisites first, reports weak ones after a low rating', async () => {
    const lim = await createTopic(db, uid, { name: 'Limits' }, NOW);
    const der = await createTopic(db, uid, { name: 'Derivatives' }, NOW);
    const int = await createTopic(db, uid, { name: 'Integrals' }, NOW);
    await addPrerequisite(db, uid, der.id, { requires_id: lim.id }, NOW);
    await addPrerequisite(db, uid, int.id, { requires_id: der.id }, NOW);
    await expect(addPrerequisite(db, uid, lim.id, { requires_id: int.id }, NOW)).rejects.toBeInstanceOf(ValidationError);
    const plan = await studyPlan(db, uid, TZ, NOW);
    expect(plan.map((p) => p.topic.name)).toEqual(['Limits', 'Derivatives', 'Integrals']);
    expect(plan[0]!.ready).toBe(true);
    expect(plan[1]!.weak_prerequisites.map((p) => p.name)).toEqual(['Limits']);
    await rateTopic(db, uid, lim.id, { rating: 4, task_id: null, session_id: null }, TZ, NOW);
    const r = await rateTopic(db, uid, int.id, { rating: 1, task_id: null, session_id: null }, TZ, NOW);
    expect(r.weak_prerequisites.map((p) => p.name)).toEqual(['Derivatives']);
  });

  it('daily cap spreads many overdue reviews; pausing or deleting a topic removes its untouched review', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const t = await createTopic(db, uid, { name: `T${i}` }, NOW);
      ids.push(t.id);
      await db.prepare(`UPDATE topics SET next_review_on = '2026-11-20', review_interval_days = 3 WHERE id = ?`).bind(t.id).run();
    }
    expect(await materializeReviews(db, uid, TZ, NOW)).toBe(8);
    const days = (await openReviews()).map((r) => r.occurrence_date);
    expect(days.filter((d) => d === '2026-11-30')).toHaveLength(6);
    expect(days.filter((d) => d === '2026-12-01')).toHaveLength(2);
    await updateTopic(db, uid, ids[0]!, { active: 0 }, 1, NOW);
    await deleteTopic(db, uid, ids[1]!);
    expect(await openReviews()).toHaveLength(6);
  });
});

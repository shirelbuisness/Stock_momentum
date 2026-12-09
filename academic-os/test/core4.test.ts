import { beforeEach, describe, expect, it } from 'vitest';
import { freeSlots, planSessions } from '../src/domain/planner';
import { localTime } from '../src/domain/time';
import { ValidationError } from '../src/domain/validate';
import { createCourse } from '../src/repo/courses';
import { getOverview } from '../src/repo/overview';
import { autoPlan, setWindows } from '../src/repo/planner';
import { getUser, updateUser } from '../src/repo/users';
import { createSession, updateSession } from '../src/repo/sessions';
import { createTask, deleteTask } from '../src/repo/tasks';
import {
  addPrerequisite, createTopic, getTopicSummary, materializeReviews, rateTopic, setTaskTopics, weakAreas,
} from '../src/repo/topics';
import { resolveUser } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const TZ = 'Asia/Jerusalem';
const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 local (UTC+2)
const MON_TUE = [{ weekday: 1, start_time: '18:00', end_time: '20:00' }, { weekday: 2, start_time: '18:00', end_time: '20:00' }];

describe('planner domain', () => {
  it('free slots come from the windows minus busy time (with a 10-minute break)', () => {
    const slots = freeSlots(MON_TUE, [{ start: '2026-11-30T16:30:00.000Z', end: '2026-11-30T17:00:00.000Z' }], NOW, TZ, 2);
    expect(slots).toEqual([
      { start: '2026-11-30T16:00:00.000Z', end: '2026-11-30T16:20:00.000Z' },
      { start: '2026-11-30T17:10:00.000Z', end: '2026-11-30T18:00:00.000Z' },
      { start: '2026-12-01T16:00:00.000Z', end: '2026-12-01T18:00:00.000Z' },
    ]);
  });

  it('earliest deadline first, one session per task per day, respects not_before and deadlines', () => {
    const slots = freeSlots(MON_TUE, [], NOW, TZ, 2); // Mon 18–20, Tue 18–20 local
    const { placements, unplaced } = planSessions([
      { id: 'later', minutes: 60, due_at: null, not_before: null, priority: 2 },
      { id: 'soon', minutes: 120, due_at: '2026-12-01T21:00:00.000Z', not_before: null, priority: 2 },
      { id: 'review', minutes: 20, due_at: '2026-12-01T21:59:00.000Z', not_before: '2026-11-30T22:00:00.000Z', priority: 2 },
    ], slots, NOW, TZ);
    const at = (id: string) => placements.filter((p) => p.task_id === id).map((p) => `${localTime(p.start, TZ)}-${localTime(p.end, TZ)}`);
    expect(at('soon')).toEqual(['18:00-19:30', '18:00-18:30']);   // Mon 90 + Tue 30, never twice on Mon
    expect(placements.find((p) => p.task_id === 'review')!.start >= '2026-11-30T22:00:00.000Z').toBe(true);
    // No deadline: one spaced session per day, never crammed into Monday's last 20 minutes.
    expect(at('later')).toEqual(['19:10-20:00']);
    expect(unplaced).toEqual([{ task_id: 'later', minutes: 10 }]);
  });

  it('never plans below the minimum length and reports what cannot fit before the deadline', () => {
    const slots = freeSlots(MON_TUE, [], NOW, TZ, 1); // only Mon 18–20
    const r = planSessions([{ id: 'x', minutes: 150, due_at: '2026-11-30T21:00:00.000Z', not_before: null, priority: 1 }], slots, NOW, TZ);
    // 90 min fit; the 20 minutes left after the break are shorter than the 25-minute minimum.
    expect(r.placements.map((p) => localTime(p.start, TZ))).toEqual(['18:00']);
    expect(r.unplaced).toEqual([{ task_id: 'x', minutes: 60 }]);
  });
});

it('allows a second same-day session only when a deadline needs it', () => {
  const slots = freeSlots([{ weekday: 1, start_time: '16:00', end_time: '20:00' }], [], NOW, TZ, 1);
  const r = planSessions([{ id: 'x', minutes: 150, due_at: '2026-11-30T21:00:00.000Z', not_before: null, priority: 1 }], slots, NOW, TZ);
  expect(r.placements.map((p) => `${localTime(p.start, TZ)}-${localTime(p.end, TZ)}`)).toEqual(['16:00-17:30', '17:40-18:40']);
  expect(r.unplaced).toEqual([]);
});

describe('auto-plan, review skipping, exam coverage, today plan', () => {
  let db: ReturnType<typeof createTestDb>;
  let uid: string;
  beforeEach(async () => {
    db = createTestDb();
    uid = (await resolveUser(db, { subject: 'test:u1', email: 'u1@example.org' }, TZ, NOW)).id;
  });

  it('validates study windows', async () => {
    await expect(setWindows(db, uid, { windows: [{ weekday: 1, start_time: '20:00', end_time: '18:00' }] }, NOW)).rejects.toBeInstanceOf(ValidationError);
    await expect(setWindows(db, uid, { windows: [{ weekday: 9, start_time: '18:00', end_time: '19:00' }] }, NOW)).rejects.toBeInstanceOf(ValidationError);
    expect(await setWindows(db, uid, { windows: MON_TUE }, NOW)).toHaveLength(2);
  });

  it('plans into the windows, keeps user sessions, replans only its own untouched ones, reports deadline risk', async () => {
    await setWindows(db, uid, { windows: MON_TUE }, NOW);
    expect((await updateUser(db, uid, { auto_plan: 1 }, 1, NOW)).auto_plan).toBe(1);
    expect((await getUser(db, uid)).daily_study_minutes).toBe(120);
    const hw = await createTask(db, uid, { title: 'Homework', type: 'assignment', priority: 1, estimated_minutes: 120, due_at: '2026-12-01T21:00:00.000Z' }, NOW);
    const mine = await createSession(db, uid, hw.id, { start_at: '2026-11-30T16:00:00.000Z', minutes: 30 }, NOW); // Mon 18:00–18:30
    const big = await createTask(db, uid, { title: 'Project', type: 'assignment', estimated_minutes: 600, due_at: '2026-12-01T21:00:00.000Z' }, NOW);
    await createTask(db, uid, { title: 'Unestimated', type: 'reading' }, NOW);

    const r1 = await autoPlan(db, uid, TZ, 600, NOW);
    expect(r1.unestimated).toBe(1);
    expect(r1.unplaced.map((u) => u.id)).toEqual([big.id]);
    const sessions = async () => (await db.prepare('SELECT * FROM study_sessions ORDER BY start_at').all<{ id: string; task_id: string; auto: number; start_at: string; end_at: string }>()).results;
    const s1 = await sessions();
    expect(s1.find((s) => s.id === mine.id)!.auto).toBe(0);
    // Homework's remaining 90 min are planned, no overlap with the user's own session.
    expect(s1.filter((s) => s.task_id === hw.id && s.auto).reduce((a, s) => a + (Date.parse(s.end_at) - Date.parse(s.start_at)) / 60000, 0)).toBe(90);
    for (let i = 1; i < s1.length; i++) expect(s1[i]!.start_at >= s1[i - 1]!.end_at).toBe(true);

    // The user moves one auto session: it is kept on replan; the rest are replaced.
    const auto = s1.filter((s) => s.auto);
    await updateSession(db, uid, auto[0]!.id, { start_at: '2026-12-02T10:00:00.000Z' }, 1, '2026-11-30T08:01:00.000Z');
    const r2 = await autoPlan(db, uid, TZ, 600, NOW);
    expect(r2.removed).toBe(auto.length - 1);
    expect((await sessions()).some((s) => s.id === auto[0]!.id)).toBe(true);
  });

  it('deleting a pending review skips it for one interval instead of re-creating it', async () => {
    const t = await createTopic(db, uid, { name: 'Glycolysis' }, NOW);
    await rateTopic(db, uid, t.id, { rating: 2, task_id: null, session_id: null }, TZ, NOW); // review tomorrow, interval 1
    const rev = (await db.prepare('SELECT id FROM tasks WHERE review_topic_id = ?').bind(t.id).first<{ id: string }>())!;
    await deleteTask(db, uid, rev.id);
    expect((await getTopicSummary(db, uid, t.id, TZ, NOW)).next_review_on).toBe('2026-12-02');
    await materializeReviews(db, uid, TZ, NOW);
    const rows = (await db.prepare('SELECT occurrence_date FROM tasks WHERE review_topic_id = ?').bind(t.id).all<{ occurrence_date: string }>()).results;
    expect(rows.map((r) => r.occurrence_date)).toEqual(['2026-12-02']);
  });

  it('an exam within 14 days gives unrated topics a first review; Today labels it a review', async () => {
    const c = await createCourse(db, uid, { name: 'Physics' }, NOW);
    const a = await createTopic(db, uid, { name: 'Kinematics', course_id: c.id }, NOW);
    await createTopic(db, uid, { name: 'Far topic' }, NOW);
    await createTask(db, uid, { title: 'Physics quiz', type: 'quiz', course_id: c.id, due_at: '2026-12-10T08:00:00.000Z' }, NOW);
    await materializeReviews(db, uid, TZ, NOW);
    const titles = (await db.prepare('SELECT title FROM tasks WHERE review_topic_id IS NOT NULL').all<{ title: string }>()).results.map((r) => r.title);
    expect(titles).toEqual(['First review: Kinematics']);

    const hw = await createTask(db, uid, { title: 'Lab report', type: 'assignment', estimated_minutes: 60, due_at: '2026-11-30T21:00:00.000Z' }, NOW);
    const other = await createTask(db, uid, { title: 'Reading', type: 'reading', estimated_minutes: 30 }, NOW);
    await createSession(db, uid, other.id, { start_at: '2026-11-30T15:00:00.000Z', minutes: 30 }, NOW);
    const o = await getOverview(db, uid, NOW, TZ, 120);
    // The review shows up in Today's suggestions labelled as a review, not a deadline.
    expect(o.suggestions.find((s) => s.title === 'First review: Kinematics')!.reason).toBe('review');
    expect(o.suggestions.find((s) => s.task_id === hw.id)!.reason).toBe('deadline');
    // Kinematics is already reviewed today, so it is not repeated as the focus topic;
    // and the review is not flagged as a deadline at risk.
    expect(o.focus).toBeNull();
    expect(o.weak_areas.map((w) => w.topic.id)).toContain(a.id);
    expect(o.workload.at_risk.some((r) => r.title.startsWith('First review'))).toBe(false);
    // A review scheduled for a later day is not suggested today (that would defeat the spacing).
    const later = await createTopic(db, uid, { name: 'Optics' }, NOW);
    await rateTopic(db, uid, later.id, { rating: 5, task_id: null, session_id: null }, TZ, NOW); // review on 3 Dec
    const o2 = await getOverview(db, uid, NOW, TZ, 600);
    expect(o2.suggestions.some((s) => s.title === 'Review: Optics')).toBe(false);
  });

  it('respects the daily study budget: already-planned time counts against the day', async () => {
    await setWindows(db, uid, { windows: [{ weekday: 1, start_time: '08:00', end_time: '22:00' }] }, NOW); // Mondays only
    const t = await createTask(db, uid, { title: 'Essay', type: 'assignment', estimated_minutes: 300, due_at: '2026-11-30T21:00:00.000Z' }, NOW);
    const other = await createTask(db, uid, { title: 'Lab', type: 'assignment', estimated_minutes: 30 }, NOW);
    await createSession(db, uid, other.id, { start_at: '2026-11-30T09:00:00.000Z', minutes: 30 }, NOW);
    const r = await autoPlan(db, uid, TZ, 120, NOW);
    // 120-minute budget − 30 already planned = 90 placed today; the rest is reported as at risk.
    expect(r.planned_minutes).toBe(90);
    expect(r.unplaced).toEqual([{ id: t.id, title: 'Essay', due_at: t.due_at, minutes: 210 }]);
  });

  it("keeps users apart: topics, ratings, links, prerequisites and study hours", async () => {
    const other = (await resolveUser(db, { subject: 'test:u2', email: 'u2@example.org' }, TZ, NOW)).id;
    const mine = await createTopic(db, uid, { name: 'Mine' }, NOW);
    const theirs = await createTopic(db, other, { name: 'Theirs' }, NOW);
    await expect(getTopicSummary(db, other, mine.id, TZ, NOW)).rejects.toThrow(/not found/);
    await expect(rateTopic(db, other, mine.id, { rating: 3, task_id: null, session_id: null }, TZ, NOW)).rejects.toThrow(/not found/);
    await expect(addPrerequisite(db, uid, mine.id, { requires_id: theirs.id }, NOW)).rejects.toBeInstanceOf(ValidationError);
    const task = await createTask(db, uid, { title: 'T', type: 'study' }, NOW);
    await expect(setTaskTopics(db, uid, task.id, { topic_ids: [theirs.id] })).rejects.toBeInstanceOf(ValidationError);
    await setWindows(db, uid, { windows: MON_TUE }, NOW);
    expect((await autoPlan(db, other, TZ, 120, NOW)).windows).toBe(0);
    expect((await weakAreas(db, other, TZ, NOW)).map((w) => w.topic.name)).toEqual(['Theirs']);
  });
});

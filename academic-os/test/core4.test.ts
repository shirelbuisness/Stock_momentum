import { beforeEach, describe, expect, it } from 'vitest';
import { freeSlots, planSessions } from '../src/domain/planner';
import { localTime } from '../src/domain/time';
import { ValidationError } from '../src/domain/validate';
import { createCourse } from '../src/repo/courses';
import { getOverview } from '../src/repo/overview';
import { autoPlan, setWindows, updateSettings } from '../src/repo/planner';
import { createSession, updateSession } from '../src/repo/sessions';
import { createTask, deleteTask } from '../src/repo/tasks';
import { createTopic, getTopicSummary, materializeReviews, rateTopic } from '../src/repo/topics';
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
  beforeEach(() => { db = createTestDb(); });

  it('validates study windows', async () => {
    await expect(setWindows(db, { windows: [{ weekday: 1, start_time: '20:00', end_time: '18:00' }] }, NOW)).rejects.toBeInstanceOf(ValidationError);
    await expect(setWindows(db, { windows: [{ weekday: 9, start_time: '18:00', end_time: '19:00' }] }, NOW)).rejects.toBeInstanceOf(ValidationError);
    expect(await setWindows(db, { windows: MON_TUE }, NOW)).toHaveLength(2);
  });

  it('plans into the windows, keeps user sessions, replans only its own untouched ones, reports deadline risk', async () => {
    await setWindows(db, { windows: MON_TUE }, NOW);
    expect((await updateSettings(db, { auto_plan: true })).auto_plan).toBe(true);
    const hw = await createTask(db, { title: 'Homework', type: 'assignment', priority: 1, estimated_minutes: 120, due_at: '2026-12-01T21:00:00.000Z' }, NOW);
    const mine = await createSession(db, hw.id, { start_at: '2026-11-30T16:00:00.000Z', minutes: 30 }, NOW); // Mon 18:00–18:30
    const big = await createTask(db, { title: 'Project', type: 'assignment', estimated_minutes: 600, due_at: '2026-12-01T21:00:00.000Z' }, NOW);
    await createTask(db, { title: 'Unestimated', type: 'reading' }, NOW);

    const r1 = await autoPlan(db, TZ, NOW);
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
    await updateSession(db, auto[0]!.id, { start_at: '2026-12-02T10:00:00.000Z' }, '2026-11-30T08:01:00.000Z');
    const r2 = await autoPlan(db, TZ, NOW);
    expect(r2.removed).toBe(auto.length - 1);
    expect((await sessions()).some((s) => s.id === auto[0]!.id)).toBe(true);
  });

  it('deleting a pending review skips it for one interval instead of re-creating it', async () => {
    const t = await createTopic(db, { name: 'Glycolysis' }, NOW);
    await rateTopic(db, t.id, { rating: 2, task_id: null, session_id: null }, TZ, NOW); // review tomorrow, interval 1
    const rev = (await db.prepare('SELECT id FROM tasks WHERE review_topic_id = ?').bind(t.id).first<{ id: string }>())!;
    await deleteTask(db, rev.id);
    expect((await getTopicSummary(db, t.id, TZ, NOW)).next_review_on).toBe('2026-12-02');
    await materializeReviews(db, TZ, NOW);
    const rows = (await db.prepare('SELECT occurrence_date FROM tasks WHERE review_topic_id = ?').bind(t.id).all<{ occurrence_date: string }>()).results;
    expect(rows.map((r) => r.occurrence_date)).toEqual(['2026-12-02']);
  });

  it('an exam within 14 days gives unrated topics a first review; today plan lists sessions, reviews, due, focus', async () => {
    const c = await createCourse(db, { name: 'Physics' }, NOW);
    const a = await createTopic(db, { name: 'Kinematics', course_id: c.id }, NOW);
    await createTopic(db, { name: 'Far topic' }, NOW);
    await createTask(db, { title: 'Physics quiz', type: 'quiz', course_id: c.id, due_at: '2026-12-10T08:00:00.000Z' }, NOW);
    await materializeReviews(db, TZ, NOW);
    const titles = (await db.prepare('SELECT title FROM tasks WHERE review_topic_id IS NOT NULL').all<{ title: string }>()).results.map((r) => r.title);
    expect(titles).toEqual(['First review: Kinematics']);

    const hw = await createTask(db, { title: 'Lab report', type: 'assignment', estimated_minutes: 60, due_at: '2026-11-30T21:00:00.000Z' }, NOW);
    const other = await createTask(db, { title: 'Reading', type: 'reading', estimated_minutes: 30 }, NOW);
    await createSession(db, other.id, { start_at: '2026-11-30T15:00:00.000Z', minutes: 30 }, NOW);
    const o = await getOverview(db, NOW, TZ);
    expect(o.today_plan.map((i) => `${i.kind}:${i.title}`)).toEqual([
      'session:Reading', 'review:First review: Kinematics', 'due:Lab report',
    ]);
    // Kinematics is reviewed today, so it is not repeated as the focus topic.
    expect(o.today_plan.some((i) => i.kind === 'focus' && i.topic_id === a.id)).toBe(false);
    expect(hw.id).toBeTruthy();
  });
});

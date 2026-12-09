import { beforeEach, describe, expect, it } from 'vitest';
import { createCourse, deleteCourse } from '../src/repo/courses';
import { getOverview } from '../src/repo/overview';
import { createRule, deleteRule, materializeAll, updateRule } from '../src/repo/recurrences';
import { createSession, splitTask, updateSession } from '../src/repo/sessions';
import { createTask, getTask, getTaskDetail, updateTask } from '../src/repo/tasks';
import { localTime } from '../src/domain/time';
import { ValidationError } from '../src/domain/validate';
import { resolveUser } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const TZ = 'Asia/Jerusalem';
const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 local
let db: ReturnType<typeof createTestDb>;
let uid: string;
beforeEach(async () => {
  db = createTestDb();
  uid = (await resolveUser(db, { subject: 'test:u1', email: 'u1@example.org' }, TZ, NOW)).id;
});

const count = async (sql: string, ...args: unknown[]) =>
  (await db.prepare(sql).bind(...args).first<{ n: number }>())!.n;

describe('tasks and sessions', () => {
  it('creating, completing and reopening a task; completion skips only future planned sessions', async () => {
    const c = await createCourse(db, uid, { name: 'Java' }, NOW);
    const t = await createTask(db, uid, { title: 'Java lecture', type: 'lecture', course_id: c.id, estimated_minutes: 120 }, NOW);
    const past = await createSession(db, uid, t.id, { start_at: '2026-11-29T08:00:00.000Z', minutes: 60 }, NOW);
    const future = await createSession(db, uid, t.id, { start_at: '2026-12-02T08:00:00.000Z', minutes: 60 }, NOW);

    const done = await updateTask(db, uid, t.id, { status: 'done' }, 1, NOW);
    expect(done.completed_at).toBe(NOW);
    const d = await getTaskDetail(db, uid, t.id, NOW);
    expect(d.sessions.find((s) => s.id === future.id)!.status).toBe('skipped');
    expect(d.sessions.find((s) => s.id === past.id)!.status).toBe('planned');

    const reopened = await updateTask(db, uid, t.id, { status: 'todo' }, 2, NOW);
    expect(reopened.completed_at).toBeNull();
  });

  it('rejects an unknown course and deleting a course keeps its tasks', async () => {
    await expect(createTask(db, uid, { title: 'x', type: 'other', course_id: 'nope' }, NOW)).rejects.toBeInstanceOf(ValidationError);
    const c = await createCourse(db, uid, { name: 'Bio' }, NOW);
    const t = await createTask(db, uid, { title: 'Study biology', type: 'study', course_id: c.id, estimated_minutes: 90 }, NOW);
    await deleteCourse(db, uid, c.id);
    expect((await getTask(db, uid, t.id)).course_id).toBeNull();
  });

  it('rescheduling keeps the session length; deleting a task cascades its sessions', async () => {
    const t = await createTask(db, uid, { title: 'Review statistics', type: 'revision', estimated_minutes: 60 }, NOW);
    const s = await createSession(db, uid, t.id, { start_at: '2026-12-01T16:00:00.000Z', minutes: 45 }, NOW);
    const moved = await updateSession(db, uid, s.id, { start_at: '2026-12-03T10:00:00.000Z' }, 1, NOW);
    expect(moved.end_at).toBe('2026-12-03T10:45:00.000Z');
    await expect(updateSession(db, uid, s.id, { end_at: '2026-12-03T09:00:00.000Z' }, 2, NOW)).rejects.toBeInstanceOf(ValidationError);
    await db.prepare('DELETE FROM tasks WHERE id = ?').bind(t.id).run();
    expect(await count('SELECT COUNT(*) n FROM study_sessions')).toBe(0);
  });

  it('splits a 3-hour task into three 1-hour sessions at the same local time, across a DST change', async () => {
    const t = await createTask(db, uid, { title: 'Exam prep', type: 'exam_prep', estimated_minutes: 180 }, '2027-03-24T08:00:00.000Z');
    // 25 Mar 18:00 IST (+2); 26–27 Mar are after the spring-forward (+3).
    const created = await splitTask(db, uid, t.id, { first_start: '2027-03-25T16:00:00.000Z', chunk_minutes: 60, every_days: 1 }, TZ, '2027-03-24T08:00:00.000Z');
    expect(created.map((s) => s.start_at)).toEqual(['2027-03-25T16:00:00.000Z', '2027-03-26T15:00:00.000Z', '2027-03-27T15:00:00.000Z']);
    expect(created.every((s) => localTime(s.start_at, TZ) === '18:00')).toBe(true);
    // Everything is now scheduled: a second split has nothing to plan.
    await expect(splitTask(db, uid, t.id, { first_start: '2027-03-28T16:00:00.000Z', chunk_minutes: 60, every_days: 1 }, TZ, '2027-03-24T08:00:00.000Z'))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('overview buckets work by local due date and totals remaining / unscheduled effort', async () => {
    await createTask(db, uid, { title: 'overdue', type: 'assignment', due_at: '2026-11-29T21:59:00.000Z', estimated_minutes: 60 }, NOW);
    const soon = await createTask(db, uid, { title: 'quiz', type: 'quiz', due_at: '2026-12-02T21:59:00.000Z', estimated_minutes: 120 }, NOW);
    await createSession(db, uid, soon.id, { start_at: '2026-12-01T16:00:00.000Z', minutes: 30 }, NOW);
    await createTask(db, uid, { title: 'no deadline', type: 'reading' }, NOW);
    await createTask(db, uid, { title: 'tonight', type: 'other', due_at: '2026-11-30T21:00:00.000Z', estimated_minutes: 30 }, NOW);
    const o = await getOverview(db, uid, NOW, TZ, 120);
    expect(o.buckets.overdue.map((t) => t.title)).toEqual(['overdue']);
    expect(o.buckets.today.map((t) => t.title)).toEqual(['tonight']);
    expect(o.buckets.week.map((t) => t.title)).toEqual(['quiz']);
    expect(o.buckets.none.map((t) => t.title)).toEqual(['no deadline']);
    expect(o.workload.remaining_minutes).toBe(210);
    expect(o.workload.unestimated_tasks).toBe(1);
    expect(o.workload.scheduled_next_7d_minutes).toBe(30);
    expect(o.workload.due_next_7d_unscheduled_minutes).toBe(60 + 90 + 30);
    expect(o.agenda).toHaveLength(1);
  });
});

describe('recurrence materialisation', () => {
  const rule = {
    title: 'Study biology', type: 'study' as const, freq: 'weekly' as const, by_weekday: '0,2',
    start_date: '2026-11-01', session_time: '18:00', session_minutes: 90,
  };

  it('creates bounded individual occurrences, never backfills the past, and is idempotent', async () => {
    const r = await createRule(db, uid, rule, TZ, NOW);
    // Today Mon 30 Nov; horizon = +21 days → 21 Dec. Sun/Tue from today: 1,6,8,13,15,20 Dec.
    expect(r.generated_through).toBe('2026-12-21');
    const tasks = await count('SELECT COUNT(*) n FROM tasks WHERE recurrence_rule_id = ?', r.id);
    expect(tasks).toBe(6);
    expect(await count('SELECT COUNT(*) n FROM study_sessions')).toBe(6);
    const first = await db.prepare('SELECT s.start_at FROM study_sessions s ORDER BY start_at LIMIT 1').first<{ start_at: string }>();
    expect(first!.start_at).toBe('2026-12-01T16:00:00.000Z'); // 18:00 local
    expect((await db.prepare('SELECT estimated_minutes e FROM tasks LIMIT 1').first<{ e: number }>())!.e).toBe(90);

    await materializeAll(db, NOW);
    await db.prepare('UPDATE recurrence_rules SET generated_through = NULL').run(); // force a full re-pass
    await materializeAll(db, NOW);
    expect(await count('SELECT COUNT(*) n FROM tasks')).toBe(6);
    expect(await count('SELECT COUNT(*) n FROM study_sessions')).toBe(6);

    // A week later the window rolls forward by exactly the new days.
    await materializeAll(db, '2026-12-07T08:00:00.000Z');
    expect(await count('SELECT COUNT(*) n FROM tasks')).toBe(8); // + 22, 27 Dec
  });

  it('editing a rule regenerates untouched future occurrences and keeps edited ones', async () => {
    const r = await createRule(db, uid, rule, TZ, NOW);
    const edited = await db.prepare(`SELECT id FROM tasks WHERE occurrence_date = '2026-12-08'`).first<{ id: string }>();
    await updateTask(db, uid, edited!.id, { notes: 'chapter 4' }, 1, '2026-11-30T09:00:00.000Z');

    await updateRule(db, uid, r.id, { title: 'Study biology (lab)', session_time: '19:00' }, 1, '2026-11-30T09:30:00.000Z');
    const rows = (await db.prepare('SELECT title, occurrence_date FROM tasks ORDER BY occurrence_date').all<{ title: string; occurrence_date: string }>()).results;
    expect(rows).toHaveLength(6);
    expect(rows.find((x) => x.occurrence_date === '2026-12-08')!.title).toBe('Study biology');
    expect(rows.filter((x) => x.title === 'Study biology (lab)')).toHaveLength(5);

    // Regression: a rule edit that fails validation must not delete any occurrence.
    const before = await count('SELECT COUNT(*) n FROM tasks');
    await expect(updateRule(db, uid, r.id, { course_id: 'no-such-course' }, 2, '2026-11-30T09:45:00.000Z')).rejects.toBeInstanceOf(ValidationError);
    expect(await count('SELECT COUNT(*) n FROM tasks')).toBe(before);
    expect((await db.prepare('SELECT generated_through g FROM recurrence_rules').first<{ g: string }>())!.g).toBe('2026-12-21');

    await deleteRule(db, uid, r.id, '2026-11-30T10:00:00.000Z');
    const left = (await db.prepare('SELECT occurrence_date, recurrence_rule_id FROM tasks').all<{ recurrence_rule_id: string | null }>()).results;
    expect(left).toHaveLength(1); // only the edited one survives, now a plain task
    expect(left[0]!.recurrence_rule_id).toBeNull();
  });
});

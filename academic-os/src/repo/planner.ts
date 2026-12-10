import { newId, type Db } from '../db';
import { freeSlots, PLAN_HORIZON_DAYS, planSessions, type PlanTask } from '../domain/planner';
import { addDays, localDate, zonedToUtc } from '../domain/time';
import type { StudyWindow } from '../domain/types';
import { asObject, ValidationError } from '../domain/validate';
import { buildSession, sessionInsert } from './sessions';
import { listTasksWithProgress } from './tasks';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function listWindows(db: Db, userId: string): Promise<StudyWindow[]> {
  return (await db.prepare('SELECT * FROM study_windows WHERE user_id = ? ORDER BY weekday, start_time')
    .bind(userId).all<StudyWindow>()).results;
}

/**
 * Replaces all of the user's study windows. Body: {windows: [{weekday, start_time, end_time}]}.
 * A whole-list replace (like a settings form), so it needs no per-row version.
 */
export async function setWindows(db: Db, userId: string, body: unknown, now: string): Promise<StudyWindow[]> {
  const list = asObject(body).windows;
  if (!Array.isArray(list) || list.length > 50) throw new ValidationError('windows', 'must be an array (at most 50)');
  const rows: StudyWindow[] = list.map((w, i) => {
    const o = asObject(w);
    if (!Number.isInteger(o.weekday) || (o.weekday as number) < 0 || (o.weekday as number) > 6) {
      throw new ValidationError(`windows[${i}].weekday`, 'must be 0..6 (0 = Sunday)');
    }
    if (typeof o.start_time !== 'string' || !HHMM.test(o.start_time)) throw new ValidationError(`windows[${i}].start_time`, 'must be HH:MM');
    if (typeof o.end_time !== 'string' || !HHMM.test(o.end_time)) throw new ValidationError(`windows[${i}].end_time`, 'must be HH:MM');
    if (o.end_time <= o.start_time) throw new ValidationError(`windows[${i}].end_time`, 'must be after start_time');
    return { id: newId(), user_id: userId, weekday: o.weekday as number, start_time: o.start_time, end_time: o.end_time, created_at: now };
  });
  await db.batch([
    db.prepare('DELETE FROM study_windows WHERE user_id = ?').bind(userId),
    ...rows.map((r) => db.prepare(
      'INSERT INTO study_windows (id, user_id, weekday, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(r.id, userId, r.weekday, r.start_time, r.end_time, r.created_at)),
  ]);
  return listWindows(db, userId);
}

export interface AutoPlanResult {
  windows: number;
  removed: number;                // untouched future auto sessions replaced
  created: number;
  planned_minutes: number;
  unplaced: { id: string; title: string; due_at: string | null; minutes: number }[];
  unestimated: number;            // open tasks the planner skipped for lack of an estimate
}

/**
 * Replans the next PLAN_HORIZON_DAYS for one user: removes the planner's own untouched
 * future sessions (auto = 1, version 1), then fills the user's study windows with sessions
 * for every open task's unscheduled effort, never exceeding the daily study budget.
 * Sessions the user created or edited are never moved; they count as busy time and
 * against the day's budget.
 */
export async function autoPlan(db: Db, userId: string, tz: string, dailyMinutes: number, now: string): Promise<AutoPlanResult> {
  const windows = await listWindows(db, userId);
  const result: AutoPlanResult = { windows: windows.length, removed: 0, created: 0, planned_minutes: 0, unplaced: [], unestimated: 0 };
  if (!windows.length) return result;
  result.removed = (await db.prepare(
    `DELETE FROM study_sessions WHERE auto = 1 AND status = 'planned' AND version = 1 AND start_at > ?
       AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)`,
  ).bind(now, userId).run()).meta.changes;

  const tasks = await listTasksWithProgress(db, userId, { status: 'open' }, now);
  const todo: PlanTask[] = [];
  for (const t of tasks) {
    if (t.progress.remaining === null) { result.unestimated += 1; continue; }
    if (!t.progress.unscheduled) continue;
    todo.push({
      id: t.id, minutes: t.progress.unscheduled, due_at: t.due_at, priority: t.priority,
      not_before: t.occurrence_date ? zonedToUtc(t.occurrence_date, '00:00', tz) : null,
    });
  }
  const today = localDate(now, tz);
  const from = zonedToUtc(today, '00:00', tz);
  const until = zonedToUtc(addDays(today, PLAN_HORIZON_DAYS), '00:00', tz);
  const busy = (await db.prepare(
    `SELECT s.start_at AS start, s.end_at AS end, s.status, s.actual_minutes FROM study_sessions s JOIN tasks t ON t.id = s.task_id
     WHERE t.user_id = ? AND s.status <> 'skipped' AND s.end_at > ? AND s.start_at < ?`,
  ).bind(userId, from, until).all<{ start: string; end: string; status: string; actual_minutes: number | null }>()).results;

  // Budget left per local day = daily_study_minutes − what is already planned or done that day.
  const dayBudget = new Map<string, number>();
  for (let i = 0; i < PLAN_HORIZON_DAYS; i++) dayBudget.set(addDays(today, i), dailyMinutes);
  for (const b of busy) {
    const d = localDate(b.start, tz);
    const len = b.status === 'done' && b.actual_minutes !== null ? b.actual_minutes : (Date.parse(b.end) - Date.parse(b.start)) / 60_000;
    if (dayBudget.has(d)) dayBudget.set(d, Math.max(0, dayBudget.get(d)! - len));
  }

  const futureBusy = busy.filter((b) => b.end > now);
  const { placements, unplaced } = planSessions(todo, freeSlots(windows, futureBusy, now, tz), now, tz, dayBudget);
  if (placements.length) {
    await db.batch(placements.map((p) => sessionInsert(db, buildSession(p.task_id, p.start, p.end, now, 1))));
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  result.created = placements.length;
  result.planned_minutes = placements.reduce((a, p) => a + (Date.parse(p.end) - Date.parse(p.start)) / 60_000, 0);
  // Only deadlines inside the planning window are at risk; the rest is planned on later passes.
  // Short review tasks are not reported: they appear in Today and fit in any spare moment.
  result.unplaced = unplaced
    .map((u) => ({ t: byId.get(u.task_id)!, minutes: u.minutes }))
    .filter(({ t }) => t.due_at !== null && t.due_at <= until && !t.review_topic_id)
    .map(({ t, minutes }) => ({ id: t.id, title: t.title, due_at: t.due_at, minutes }));
  return result;
}

/** Cron: re-plans every user who turned automatic planning on. */
export async function autoPlanAll(db: Db, now: string): Promise<number> {
  const users = (await db.prepare('SELECT id, timezone, daily_study_minutes FROM users WHERE auto_plan = 1')
    .all<{ id: string; timezone: string; daily_study_minutes: number }>()).results;
  for (const u of users) await autoPlan(db, u.id, u.timezone, u.daily_study_minutes, now);
  return users.length;
}

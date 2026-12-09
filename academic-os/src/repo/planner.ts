import { newId, type Db } from '../db';
import { freeSlots, PLAN_HORIZON_DAYS, planSessions, type PlanTask } from '../domain/planner';
import { addDays, localDate, zonedToUtc } from '../domain/time';
import type { StudyWindow } from '../domain/types';
import { asObject, ValidationError } from '../domain/validate';
import { buildSession, sessionInsert } from './sessions';
import { listTasksWithProgress } from './tasks';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function listWindows(db: Db): Promise<StudyWindow[]> {
  return (await db.prepare('SELECT * FROM study_windows ORDER BY weekday, start_time').all<StudyWindow>()).results;
}

/** Replaces all study windows. Body: {windows: [{weekday, start_time, end_time}]}. */
export async function setWindows(db: Db, body: unknown, now: string): Promise<StudyWindow[]> {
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
    return { id: newId(), weekday: o.weekday as number, start_time: o.start_time, end_time: o.end_time, created_at: now };
  });
  await db.batch([
    db.prepare('DELETE FROM study_windows'),
    ...rows.map((r) => db.prepare('INSERT INTO study_windows (id, weekday, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(r.id, r.weekday, r.start_time, r.end_time, r.created_at)),
  ]);
  return listWindows(db);
}

export interface Settings { auto_plan: boolean }

export async function getSettings(db: Db): Promise<Settings> {
  const rows = (await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>()).results;
  const m = new Map(rows.map((r) => [r.key, r.value]));
  return { auto_plan: m.get('auto_plan') === '1' };
}

export async function updateSettings(db: Db, body: unknown): Promise<Settings> {
  const o = asObject(body);
  if (o.auto_plan !== undefined) {
    if (typeof o.auto_plan !== 'boolean') throw new ValidationError('auto_plan', 'must be true or false');
    await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('auto_plan', o.auto_plan ? '1' : '0').run();
  }
  return getSettings(db);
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
 * Replans the next PLAN_HORIZON_DAYS: removes the planner's own untouched future sessions,
 * then fills study windows with sessions for every open task's unscheduled effort.
 * Sessions the user created or edited are never moved; they count as busy time.
 */
export async function autoPlan(db: Db, tz: string, now: string): Promise<AutoPlanResult> {
  const windows = await listWindows(db);
  const result: AutoPlanResult = { windows: windows.length, removed: 0, created: 0, planned_minutes: 0, unplaced: [], unestimated: 0 };
  if (!windows.length) return result;
  result.removed = (await db.prepare(
    `DELETE FROM study_sessions WHERE auto = 1 AND status = 'planned' AND updated_at = created_at AND start_at > ?`,
  ).bind(now).run()).meta.changes;

  const tasks = await listTasksWithProgress(db, { status: 'open' }, now);
  const todo: PlanTask[] = [];
  for (const t of tasks) {
    if (t.progress.remaining === null) { result.unestimated += 1; continue; }
    if (!t.progress.unscheduled) continue;
    todo.push({
      id: t.id, minutes: t.progress.unscheduled, due_at: t.due_at, priority: t.priority,
      not_before: t.occurrence_date ? zonedToUtc(t.occurrence_date, '00:00', tz) : null,
    });
  }
  const until = zonedToUtc(addDays(localDate(now, tz), PLAN_HORIZON_DAYS), '00:00', tz);
  const busy = (await db.prepare(
    `SELECT start_at AS start, end_at AS end FROM study_sessions WHERE status <> 'skipped' AND end_at > ? AND start_at < ?`,
  ).bind(now, until).all<{ start: string; end: string }>()).results;

  const { placements, unplaced } = planSessions(todo, freeSlots(windows, busy, now, tz), now, tz);
  if (placements.length) {
    await db.batch(placements.map((p) => sessionInsert(db, buildSession(p.task_id, p.start, p.end, now, 1))));
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  result.created = placements.length;
  result.planned_minutes = placements.reduce((a, p) => a + (Date.parse(p.end) - Date.parse(p.start)) / 60_000, 0);
  // Only deadlines inside the planning window are at risk; the rest is planned on later passes.
  // Short review tasks are not reported: they show in Today and fit in any spare moment.
  result.unplaced = unplaced
    .map((u) => ({ t: byId.get(u.task_id)!, minutes: u.minutes }))
    .filter(({ t }) => t.due_at !== null && t.due_at <= until && !t.review_topic_id)
    .map(({ t, minutes }) => ({ id: t.id, title: t.title, due_at: t.due_at, minutes }));
  return result;
}

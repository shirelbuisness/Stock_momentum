import { newId, type Db } from '../db';
import { addDays, addMinutes, localDate, localTime, zonedToUtc } from '../domain/time';
import type { StudySession } from '../domain/types';
import { asObject, defined, read, sessionStatus, ValidationError } from '../domain/validate';
import { splitMinutes, taskProgress } from '../domain/workload';
import { getTask } from './tasks';
import { ConflictError, NotFoundError, updateWhere } from './util';

// Sessions have no user_id column: they are owned through their task, and every query
// below joins or sub-selects tasks.user_id.

const UPDATABLE = ['start_at', 'end_at', 'status', 'actual_minutes', 'notes', 'updated_at', 'version'] as const;
const MAX_SESSION_MINUTES = 12 * 60;

/** Accepts {start_at, end_at} or {start_at, minutes}. */
export function parseSessionInput(body: unknown, partial: boolean) {
  const o = asObject(body);
  const start_at = read.instant(o, 'start_at', { required: !partial });
  const end_at = read.instant(o, 'end_at');
  const minutes = read.int(o, 'minutes', { min: 1, max: MAX_SESSION_MINUTES });
  if (minutes && end_at) throw new ValidationError('minutes', 'give either end_at or minutes, not both');
  return defined({
    start_at: start_at ?? undefined,
    end_at: end_at ?? undefined,
    minutes: minutes ?? undefined,
    status: sessionStatus(o),
    actual_minutes: read.int(o, 'actual_minutes', { min: 0, max: MAX_SESSION_MINUTES }),
    notes: read.string(o, 'notes', { max: 5000 }),
  });
}

type SessionInput = ReturnType<typeof parseSessionInput>;

function checkSpan(start: string, end: string) {
  if (end <= start) throw new ValidationError('end_at', 'must be after start_at');
  if (Date.parse(end) - Date.parse(start) > MAX_SESSION_MINUTES * 60_000) {
    throw new ValidationError('end_at', `a session can be at most ${MAX_SESSION_MINUTES / 60} hours`);
  }
}

export function sessionInsert(db: Db, s: StudySession) {
  return db.prepare(
    `INSERT INTO study_sessions (id, task_id, start_at, end_at, status, actual_minutes, notes, auto, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(s.id, s.task_id, s.start_at, s.end_at, s.status, s.actual_minutes, s.notes, s.auto, s.created_at, s.updated_at);
}

export function buildSession(taskId: string, start: string, end: string, now: string, auto: 0 | 1 = 0): StudySession {
  return {
    id: newId(), task_id: taskId, start_at: start, end_at: end, status: 'planned',
    actual_minutes: null, notes: null, auto, created_at: now, updated_at: now, version: 1,
  };
}

export async function createSession(db: Db, userId: string, taskId: string, input: SessionInput, now: string): Promise<StudySession> {
  await getTask(db, userId, taskId);
  const start = input.start_at!;
  const end = input.end_at ?? (input.minutes ? addMinutes(start, input.minutes) : undefined);
  if (!end) throw new ValidationError('end_at', 'give end_at or minutes');
  checkSpan(start, end);
  const s = { ...buildSession(taskId, start, end, now), status: input.status ?? 'planned',
    actual_minutes: input.actual_minutes ?? null, notes: input.notes ?? null };
  await sessionInsert(db, s).run();
  return s;
}

export async function getSession(db: Db, userId: string, id: string): Promise<StudySession> {
  const s = await db.prepare(
    'SELECT s.* FROM study_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = ? AND t.user_id = ?',
  ).bind(id, userId).first<StudySession>();
  if (!s) throw new NotFoundError('session', id);
  return s;
}

/**
 * Reschedule and/or record a session. Moving start_at alone keeps the session's length;
 * `minutes` changes the length. Applies only at `expectedVersion`.
 */
export async function updateSession(db: Db, userId: string, id: string, input: SessionInput, expectedVersion: number, now: string): Promise<StudySession> {
  const cur = await getSession(db, userId, id); // ownership check
  if (cur.version !== expectedVersion) throw new ConflictError(cur);
  const length = Date.parse(cur.end_at) - Date.parse(cur.start_at);
  const start = input.start_at ?? cur.start_at;
  const end = input.end_at ?? (input.minutes ? addMinutes(start, input.minutes)
    : input.start_at ? new Date(Date.parse(start) + length).toISOString() : cur.end_at);
  checkSpan(start, end);
  const { minutes: _m, ...rest } = input;
  const stmt = updateWhere(db, 'study_sessions',
    { ...rest, start_at: start, end_at: end, updated_at: now, version: expectedVersion + 1 }, UPDATABLE,
    'id = ? AND version = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)', [id, expectedVersion, userId]);
  const r = stmt ? await stmt.run() : { meta: { changes: 1 } };
  if (!r.meta.changes) throw new ConflictError(await getSession(db, userId, id));
  return getSession(db, userId, id);
}

export async function deleteSession(db: Db, userId: string, id: string): Promise<void> {
  const r = await db.prepare(
    'DELETE FROM study_sessions WHERE id = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)',
  ).bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('session', id);
}

export interface AgendaSession extends StudySession {
  task_title: string;
  task_type: string;
  task_status: string;
  course_id: string | null;
  course_name: string | null;
  course_color: string | null;
}

const AGENDA_SELECT = `SELECT s.*, t.title AS task_title, t.type AS task_type, t.status AS task_status, t.course_id,
    c.name AS course_name, c.color AS course_color
  FROM study_sessions s JOIN tasks t ON t.id = s.task_id LEFT JOIN courses c ON c.id = t.course_id`;

/** Sessions overlapping [from, to). */
export async function listSessions(db: Db, userId: string, from: string, to: string): Promise<AgendaSession[]> {
  return (await db.prepare(`${AGENDA_SELECT} WHERE t.user_id = ? AND s.start_at < ? AND s.end_at > ? ORDER BY s.start_at`)
    .bind(userId, to, from).all<AgendaSession>()).results;
}

/**
 * Planned sessions that ended without being marked done or skipped, for open tasks,
 * within the last `days` days. These are what a student needs to recover from.
 */
export async function listMissedSessions(db: Db, userId: string, now: string, days = 14): Promise<AgendaSession[]> {
  const since = new Date(Date.parse(now) - days * 86_400_000).toISOString();
  return (await db.prepare(
    `${AGENDA_SELECT} WHERE t.user_id = ? AND s.status = 'planned' AND s.end_at <= ? AND s.end_at > ?
       AND t.status IN ('todo', 'in_progress') ORDER BY s.start_at`,
  ).bind(userId, now, since).all<AgendaSession>()).results;
}

export interface SplitInput { first_start: string; chunk_minutes: number; every_days: number; total_minutes?: number }

export function parseSplitInput(body: unknown): SplitInput {
  const o = asObject(body);
  return {
    first_start: read.instant(o, 'first_start', { required: true })!,
    chunk_minutes: read.int(o, 'chunk_minutes', { min: 15, max: MAX_SESSION_MINUTES }) ?? 60,
    every_days: read.int(o, 'every_days', { min: 1, max: 30 }) ?? 1,
    total_minutes: read.int(o, 'total_minutes', { min: 1, max: 100_000 }) ?? undefined,
  };
}

/**
 * Plans the task's unscheduled remaining effort (or `total_minutes`) as sessions of at
 * most `chunk_minutes`, one per `every_days` days at the same local time as `first_start`.
 */
export async function splitTask(db: Db, userId: string, taskId: string, input: SplitInput, tz: string, now: string) {
  const task = await getTask(db, userId, taskId);
  const sessions = (await db.prepare('SELECT * FROM study_sessions WHERE task_id = ?').bind(taskId).all<StudySession>()).results;
  const total = input.total_minutes ?? taskProgress(task, sessions, now).unscheduled;
  if (!total) throw new ValidationError('total_minutes', 'task has no unscheduled estimated effort; give total_minutes');
  const chunks = splitMinutes(total, input.chunk_minutes);
  if (chunks.length > 60) throw new ValidationError('chunk_minutes', 'would create more than 60 sessions');
  const day0 = localDate(input.first_start, tz);
  const time = localTime(input.first_start, tz);
  const created = chunks.map((m, i) => {
    const start = zonedToUtc(addDays(day0, i * input.every_days), time, tz);
    return buildSession(taskId, start, addMinutes(start, m), now);
  });
  await db.batch(created.map((s) => sessionInsert(db, s)));
  return created;
}

import { newId, type Db } from '../db';
import { asObject, defined, read, taskStatus, taskType, ValidationError } from '../domain/validate';
import type { StudySession, Task, TaskFile, TaskStatus, TaskType } from '../domain/types';
import { taskProgress, type TaskProgress } from '../domain/workload';
import { NotFoundError, updateStatement } from './util';

const UPDATABLE = [
  'title', 'description', 'course_id', 'type', 'estimated_minutes', 'due_at', 'priority',
  'status', 'completed_at', 'url', 'notes', 'updated_at',
] as const;

export interface TaskInput {
  title?: string;
  description?: string | null;
  course_id?: string | null;
  type?: TaskType;
  estimated_minutes?: number | null;
  due_at?: string | null;
  priority?: number;
  status?: TaskStatus;
  url?: string | null;
  notes?: string | null;
}

export function parseTaskInput(body: unknown, partial: boolean): TaskInput {
  const o = asObject(body);
  const priority = read.int(o, 'priority', { min: 1, max: 4 });
  if (priority === null) throw new ValidationError('priority', 'must not be null');
  return defined({
    title: read.string(o, 'title', { required: !partial, max: 300 }) ?? undefined,
    description: read.string(o, 'description', { max: 10_000 }),
    course_id: read.string(o, 'course_id'),
    type: taskType(o, !partial),
    estimated_minutes: read.int(o, 'estimated_minutes', { min: 1, max: 100_000 }),
    due_at: read.instant(o, 'due_at'),
    priority,
    status: taskStatus(o),
    url: read.url(o, 'url'),
    notes: read.string(o, 'notes', { max: 20_000 }),
  }) as TaskInput;
}

export interface NewTask extends TaskInput {
  title: string;
  type: TaskType;
  source?: Task['source'];
  recurrence_rule_id?: string | null;
  occurrence_date?: string | null;
  review_topic_id?: string | null;
}

export function buildTask(input: NewTask, now: string, id = newId()): Task {
  const status = input.status ?? 'todo';
  return {
    id,
    title: input.title,
    description: input.description ?? null,
    course_id: input.course_id ?? null,
    source: input.source ?? 'manual',
    type: input.type,
    estimated_minutes: input.estimated_minutes ?? null,
    due_at: input.due_at ?? null,
    priority: input.priority ?? 2,
    status,
    completed_at: status === 'done' ? now : null,
    url: input.url ?? null,
    notes: input.notes ?? null,
    recurrence_rule_id: input.recurrence_rule_id ?? null,
    occurrence_date: input.occurrence_date ?? null,
    review_topic_id: input.review_topic_id ?? null,
    created_at: now,
    updated_at: now,
  };
}

const INSERT_SQL = `INSERT INTO tasks (id, title, description, course_id, source, type, estimated_minutes,
  due_at, priority, status, completed_at, url, notes, recurrence_rule_id, occurrence_date, review_topic_id, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function insertTaskStatement(db: Db, t: Task, orIgnore = false) {
  const sql = orIgnore ? INSERT_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO') : INSERT_SQL;
  return db.prepare(sql).bind(
    t.id, t.title, t.description, t.course_id, t.source, t.type, t.estimated_minutes, t.due_at,
    t.priority, t.status, t.completed_at, t.url, t.notes, t.recurrence_rule_id, t.occurrence_date,
    t.review_topic_id, t.created_at, t.updated_at,
  );
}

async function assertCourse(db: Db, courseId: string | null | undefined) {
  if (!courseId) return;
  const c = await db.prepare('SELECT id FROM courses WHERE id = ?').bind(courseId).first();
  if (!c) throw new ValidationError('course_id', 'unknown course');
}

export async function createTask(db: Db, input: NewTask, now: string): Promise<Task> {
  await assertCourse(db, input.course_id);
  const t = buildTask(input, now);
  await insertTaskStatement(db, t).run();
  return t;
}

export async function getTask(db: Db, id: string): Promise<Task> {
  const t = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<Task>();
  if (!t) throw new NotFoundError('task', id);
  return t;
}

/**
 * Applies a user edit. Completing a task records completed_at and skips its future
 * planned sessions (so they stop occupying the calendar); reopening clears completed_at.
 */
export async function updateTask(db: Db, id: string, patch: TaskInput, now: string): Promise<Task> {
  const current = await getTask(db, id);
  if (patch.course_id !== undefined) await assertCourse(db, patch.course_id);
  const fields: Record<string, unknown> = { ...patch, updated_at: now };
  const stmts = [];
  if (patch.status && patch.status !== current.status) {
    const closing = patch.status === 'done' || patch.status === 'cancelled';
    fields.completed_at = patch.status === 'done' ? now : null;
    if (closing) {
      stmts.push(db.prepare(
        `UPDATE study_sessions SET status = 'skipped', updated_at = ?
         WHERE task_id = ? AND status = 'planned' AND start_at > ?`,
      ).bind(now, id, now));
    }
  }
  // One transaction: the task edit and the session side effect succeed or fail together.
  const upd = updateStatement(db, 'tasks', id, fields, UPDATABLE);
  if (upd) stmts.unshift(upd);
  if (stmts.length) await db.batch(stmts);
  return getTask(db, id);
}

export async function deleteTask(db: Db, id: string): Promise<void> {
  // External links are intentionally kept: they act as a tombstone so a later sync
  // does not resurrect a Moodle item the user deleted.
  const t = await getTask(db, id);
  const stmts = [];
  if (t.review_topic_id && t.occurrence_date && (t.status === 'todo' || t.status === 'in_progress')) {
    // Deleting a pending review means "skip this one": move the topic's next review one
    // interval past this review's date, so the next pass does not re-create it tomorrow.
    stmts.push(db.prepare(
      `UPDATE topics SET next_review_on = date(?, '+' || COALESCE(review_interval_days, 1) || ' days')
       WHERE id = ? AND next_review_on IS NOT NULL AND next_review_on <= ?`,
    ).bind(t.occurrence_date, t.review_topic_id, t.occurrence_date));
  }
  stmts.push(db.prepare('DELETE FROM tasks WHERE id = ?').bind(id));
  await db.batch(stmts);
}

export interface TaskFilter {
  status?: 'open' | 'closed' | 'all';
  course_id?: string;
}

export async function listTasks(db: Db, f: TaskFilter = {}): Promise<Task[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  const status = f.status ?? 'open';
  if (status === 'open') where.push(`status IN ('todo', 'in_progress')`);
  if (status === 'closed') where.push(`status IN ('done', 'cancelled')`);
  if (f.course_id) { where.push('course_id = ?'); args.push(f.course_id); }
  const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY due_at IS NULL, due_at, priority, created_at`;
  return (await db.prepare(sql).bind(...args).all<Task>()).results;
}

export interface TaskWithProgress extends Task {
  progress: TaskProgress;
  sync: { remote_status: 'present' | 'missing'; conflicts: unknown; last_seen_at: string } | null;
}

/** Tasks with effort progress, computed from one sessions query (no N+1). */
export async function listTasksWithProgress(db: Db, f: TaskFilter, now: string): Promise<TaskWithProgress[]> {
  const tasks = await listTasks(db, f);
  if (!tasks.length) return [];
  const sessions = (await db.prepare(
    `SELECT s.* FROM study_sessions s JOIN tasks t ON t.id = s.task_id
     ${f.status === 'all' ? '' : f.status === 'closed' ? `WHERE t.status IN ('done','cancelled')` : `WHERE t.status IN ('todo','in_progress')`}`,
  ).all<StudySession>()).results;
  const links = (await db.prepare(
    `SELECT entity_id, remote_status, conflicts_json, last_seen_at FROM external_links WHERE entity_type = 'task'`,
  ).all<{ entity_id: string; remote_status: 'present' | 'missing'; conflicts_json: string | null; last_seen_at: string }>()).results;
  const byTask = new Map<string, StudySession[]>();
  for (const s of sessions) (byTask.get(s.task_id) ?? byTask.set(s.task_id, []).get(s.task_id)!).push(s);
  const linkBy = new Map(links.map((l) => [l.entity_id, l]));
  return tasks.map((t) => {
    const l = linkBy.get(t.id);
    return {
      ...t,
      progress: taskProgress(t, byTask.get(t.id) ?? [], now),
      sync: l ? { remote_status: l.remote_status, conflicts: l.conflicts_json ? JSON.parse(l.conflicts_json) : null, last_seen_at: l.last_seen_at } : null,
    };
  });
}

export async function getTaskDetail(db: Db, id: string, now: string) {
  const task = await getTask(db, id);
  const [sessions, files] = await Promise.all([
    db.prepare('SELECT * FROM study_sessions WHERE task_id = ? ORDER BY start_at').bind(id).all<StudySession>(),
    db.prepare('SELECT * FROM task_files WHERE task_id = ? ORDER BY created_at').bind(id).all<TaskFile>(),
  ]);
  return { task, sessions: sessions.results, files: files.results, progress: taskProgress(task, sessions.results, now) };
}

export async function addTaskFile(db: Db, taskId: string, body: unknown, now: string): Promise<TaskFile> {
  await getTask(db, taskId);
  const o = asObject(body);
  const f: TaskFile = {
    id: newId(), task_id: taskId, name: read.string(o, 'name', { required: true, max: 300 })!,
    kind: 'link', url: read.url(o, 'url') ?? null, storage_key: null, created_at: now,
  };
  if (!f.url) throw new ValidationError('url', 'is required');
  await db.prepare('INSERT INTO task_files (id, task_id, name, kind, url, storage_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(f.id, f.task_id, f.name, f.kind, f.url, f.storage_key, f.created_at).run();
  return f;
}

export async function deleteTaskFile(db: Db, fileId: string): Promise<void> {
  const r = await db.prepare('DELETE FROM task_files WHERE id = ?').bind(fileId).run();
  if (!r.meta.changes) throw new NotFoundError('file', fileId);
}

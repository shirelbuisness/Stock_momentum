import { newId, type Db } from '../db';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import type { Course } from '../domain/types';
import { ConflictError, NotFoundError, updateWhere } from './util';

const UPDATABLE = ['name', 'code', 'institution', 'color', 'archived', 'updated_at'] as const;

export function parseCourseInput(body: unknown, partial: boolean) {
  const o = asObject(body);
  const archived = o.archived === undefined ? undefined : o.archived ? 1 : 0;
  const name = read.string(o, 'name', { required: !partial, max: 200 });
  if (name === null) throw new ValidationError('name', 'must not be empty');
  return defined({
    name: name ?? undefined,
    code: read.string(o, 'code', { max: 50 }),
    // Free text: any institution, or none for self-study.
    institution: read.string(o, 'institution', { max: 100 }),
    color: read.color(o, 'color'),
    archived,
  });
}

export async function createCourse(db: Db, userId: string, input: ReturnType<typeof parseCourseInput>, now: string): Promise<Course> {
  const c: Course = {
    id: newId(), name: input.name!, code: input.code ?? null, institution: input.institution ?? null,
    color: input.color ?? '#4f6bed', archived: (input.archived ?? 0) as 0 | 1, created_at: now, updated_at: now, version: 1,
  };
  await db.prepare(
    `INSERT INTO courses (id, user_id, name, code, institution, color, archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(c.id, userId, c.name, c.code, c.institution, c.color, c.archived, c.created_at, c.updated_at).run();
  return c;
}

export async function listCourses(db: Db, userId: string, includeArchived = false): Promise<Course[]> {
  const sql = `SELECT * FROM courses WHERE user_id = ? ${includeArchived ? '' : 'AND archived = 0'} ORDER BY name COLLATE NOCASE`;
  return (await db.prepare(sql).bind(userId).all<Course>()).results;
}

export async function getCourse(db: Db, userId: string, id: string): Promise<Course> {
  const c = await db.prepare('SELECT * FROM courses WHERE id = ? AND user_id = ?').bind(id, userId).first<Course>();
  if (!c) throw new NotFoundError('course', id);
  return c;
}

/** Throws a ValidationError unless the course exists AND belongs to the user. */
export async function assertOwnCourse(db: Db, userId: string, courseId: string | null | undefined): Promise<void> {
  if (!courseId) return;
  const c = await db.prepare('SELECT id FROM courses WHERE id = ? AND user_id = ?').bind(courseId, userId).first();
  if (!c) throw new ValidationError('course_id', 'unknown course');
}

/** Applies only if the course is still at `expectedVersion`; otherwise throws ConflictError. */
export async function updateCourse(
  db: Db, userId: string, id: string, patch: ReturnType<typeof parseCourseInput>, expectedVersion: number, now: string,
): Promise<Course> {
  const cur = await getCourse(db, userId, id);
  if (cur.version !== expectedVersion) throw new ConflictError(cur);
  const stmt = updateWhere(db, 'courses', { ...patch, updated_at: now, version: cur.version + 1 }, [...UPDATABLE, 'version'],
    'id = ? AND user_id = ? AND version = ?', [id, userId, expectedVersion]);
  const r = stmt ? await stmt.run() : { meta: { changes: 1 } };
  if (!r.meta.changes) throw new ConflictError(await getCourse(db, userId, id));
  return getCourse(db, userId, id);
}

/** Deleting a course keeps its tasks (course_id becomes NULL via ON DELETE SET NULL). */
export async function deleteCourse(db: Db, userId: string, id: string): Promise<void> {
  const r = await db.prepare('DELETE FROM courses WHERE id = ? AND user_id = ?').bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('course', id);
}

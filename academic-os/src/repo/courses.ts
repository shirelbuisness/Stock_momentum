import { newId, type Db } from '../db';
import { asObject, defined, read } from '../domain/validate';
import type { Course } from '../domain/types';
import { NotFoundError, updateRow } from './util';

const UPDATABLE = ['name', 'code', 'institution', 'color', 'archived', 'updated_at'] as const;

export function parseCourseInput(body: unknown, partial: boolean) {
  const o = asObject(body);
  const archived = o.archived === undefined ? undefined : o.archived ? 1 : 0;
  return defined({
    name: read.string(o, 'name', { required: !partial, max: 200 }) ?? undefined,
    code: read.string(o, 'code', { max: 50 }),
    institution: read.string(o, 'institution', { max: 100 }),
    color: read.color(o, 'color'),
    archived,
  });
}

export async function createCourse(db: Db, input: ReturnType<typeof parseCourseInput>, now: string): Promise<Course> {
  const c: Course = {
    id: newId(), name: input.name!, code: input.code ?? null, institution: input.institution ?? null,
    color: input.color ?? '#4f6bed', archived: (input.archived ?? 0) as 0 | 1, created_at: now, updated_at: now,
  };
  await db.prepare(
    `INSERT INTO courses (id, name, code, institution, color, archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(c.id, c.name, c.code, c.institution, c.color, c.archived, c.created_at, c.updated_at).run();
  return c;
}

export async function listCourses(db: Db, includeArchived = false): Promise<Course[]> {
  const sql = `SELECT * FROM courses ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY name COLLATE NOCASE`;
  return (await db.prepare(sql).all<Course>()).results;
}

export async function getCourse(db: Db, id: string): Promise<Course> {
  const c = await db.prepare('SELECT * FROM courses WHERE id = ?').bind(id).first<Course>();
  if (!c) throw new NotFoundError('course', id);
  return c;
}

export async function updateCourse(db: Db, id: string, patch: ReturnType<typeof parseCourseInput>, now: string): Promise<Course> {
  await getCourse(db, id);
  await updateRow(db, 'courses', id, { ...patch, updated_at: now }, UPDATABLE);
  return getCourse(db, id);
}

/** Deleting a course keeps its tasks (course_id becomes NULL via ON DELETE SET NULL). */
export async function deleteCourse(db: Db, id: string): Promise<void> {
  const r = await db.prepare('DELETE FROM courses WHERE id = ?').bind(id).run();
  if (!r.meta.changes) throw new NotFoundError('course', id);
}

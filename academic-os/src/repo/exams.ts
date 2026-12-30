import type { Db } from '../db';
import type { Task } from '../domain/types';
import { endOfLocalDay, zonedToUtc } from '../domain/time';
import { asObject, read, ValidationError } from '../domain/validate';
import { assertOwnCourse, getCourse } from './courses';
import { buildTask, insertTaskStatement } from './tasks';

/**
 * Exam dates are entered by hand: the Moodle calendar does not carry them. An exam is an
 * ordinary 'exam_prep' task due when the exam starts, linked to the topics it covers, so
 * the planner and the learning focus both work towards it.
 */
export function parseExam(body: unknown) {
  const o = asObject(body);
  const topics = o.topic_ids;
  if (topics !== undefined && (!Array.isArray(topics) || topics.length > 500 || topics.some((x) => typeof x !== 'string'))) {
    throw new ValidationError('topic_ids', 'must be a list of at most 500 ids');
  }
  return {
    course_id: read.string(o, 'course_id', { required: true, max: 64 })!,
    date: read.localDate(o, 'date', { required: true })!,
    time: read.localTime(o, 'time') ?? null,
    title: read.string(o, 'title', { max: 300 }) ?? null,
    estimated_minutes: read.int(o, 'estimated_minutes', { min: 1, max: 100_000 }) ?? null,
    topic_ids: topics === undefined ? null : [...new Set(topics as string[])],
  };
}

/** `date` and `time` are local to the student. Without a time, the exam counts as due at the end of that day. */
export async function createExam(
  db: Db, userId: string, input: ReturnType<typeof parseExam>, tz: string, now: string,
): Promise<{ task: Task; topic_ids: string[] }> {
  await assertOwnCourse(db, userId, input.course_id);
  const course = await getCourse(db, userId, input.course_id);
  const due_at = input.time ? zonedToUtc(input.date, input.time, tz) : endOfLocalDay(input.date, tz);
  if (due_at <= now) throw new ValidationError('date', 'must be in the future');

  // Default: everything in the course. Topics added later are linked by editing them.
  const own = (await db.prepare('SELECT id FROM topics WHERE user_id = ? AND course_id = ? AND archived = 0 ORDER BY created_at, rowid')
    .bind(userId, course.id).all<{ id: string }>()).results.map((r) => r.id);
  if (input.topic_ids?.some((id) => !own.includes(id))) throw new ValidationError('topic_ids', 'unknown topic in this course');
  const topic_ids = input.topic_ids ?? own;

  const task = buildTask({
    title: input.title ?? `Exam: ${course.name}`.slice(0, 300), type: 'exam_prep', course_id: course.id, due_at,
    estimated_minutes: input.estimated_minutes,
  }, now);
  const list = JSON.stringify(topic_ids);
  await db.batch([
    insertTaskStatement(db, userId, task),
    db.prepare(`INSERT INTO task_topics (task_id, topic_id)
      SELECT ?, id FROM topics WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(task.id, userId, list),
    // The links are part of a topic: an editor open elsewhere must not save over them unseen.
    db.prepare(`UPDATE topics SET version = version + 1, updated_at = ?
      WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(now, userId, list),
  ]);
  return { task, topic_ids };
}

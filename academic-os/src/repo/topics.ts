import { newId, type Db, type DbStatement } from '../db';
import {
  allocateReviews, EXAM_COVER_DAYS, EXAM_SOON_DAYS, masteryOf, nextInterval, nextReviewDate, REVIEW_HORIZON_DAYS,
  REVIEWS_PER_DAY, studyOrder, WEAK_BELOW, wouldCycle, type DueReview, type MasteryStats, type Rating,
} from '../domain/mastery';
import { addDays, daysBetween, endOfLocalDay, localDate } from '../domain/time';
import type { Topic, TopicRating } from '../domain/types';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import { buildTask, getTask, insertTaskStatement } from './tasks';
import { NotFoundError, updateStatement } from './util';

const UPDATABLE = ['course_id', 'name', 'notes', 'active', 'updated_at'] as const;
/** Task types that count as an exam for review timing and weak-area ranking. */
const EXAM_TYPES = `('quiz', 'exam_prep')`;
/** Length of a generated review task. */
export const REVIEW_MINUTES = 20;

export function parseTopicInput(body: unknown, partial: boolean) {
  const o = asObject(body);
  return defined({
    name: read.string(o, 'name', { required: !partial, max: 200 }) ?? undefined,
    course_id: read.string(o, 'course_id'),
    notes: read.string(o, 'notes', { max: 10_000 }),
    active: o.active === undefined ? undefined : o.active ? 1 : 0,
  });
}
type TopicInput = ReturnType<typeof parseTopicInput>;

export function parseRatingInput(body: unknown) {
  const o = asObject(body);
  const rating = read.int(o, 'rating', { min: 1, max: 5 });
  if (rating === undefined || rating === null) throw new ValidationError('rating', 'is required (1–5)');
  return { rating, task_id: read.string(o, 'task_id') ?? null, session_id: read.string(o, 'session_id') ?? null };
}

async function assertCourse(db: Db, courseId: string | null | undefined) {
  if (!courseId) return;
  if (!await db.prepare('SELECT id FROM courses WHERE id = ?').bind(courseId).first()) {
    throw new ValidationError('course_id', 'unknown course');
  }
}

export async function getTopic(db: Db, id: string): Promise<Topic> {
  const t = await db.prepare('SELECT * FROM topics WHERE id = ?').bind(id).first<Topic>();
  if (!t) throw new NotFoundError('topic', id);
  return t;
}

export async function createTopic(db: Db, input: TopicInput, now: string): Promise<Topic> {
  await assertCourse(db, input.course_id);
  const t: Topic = {
    id: newId(), course_id: input.course_id ?? null, name: input.name!, notes: input.notes ?? null,
    active: (input.active ?? 1) as 0 | 1, review_interval_days: null, next_review_on: null, created_at: now, updated_at: now,
  };
  await db.prepare(
    `INSERT INTO topics (id, course_id, name, notes, active, review_interval_days, next_review_on, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(t.id, t.course_id, t.name, t.notes, t.active, t.review_interval_days, t.next_review_on, now, now).run();
  return t;
}

export async function updateTopic(db: Db, id: string, patch: TopicInput, now: string): Promise<Topic> {
  await getTopic(db, id);
  if (patch.course_id !== undefined) await assertCourse(db, patch.course_id);
  const stmts: DbStatement[] = [updateStatement(db, 'topics', id, { ...patch, updated_at: now }, UPDATABLE)!];
  // Pausing a topic removes its untouched pending review (same transaction).
  if (patch.active === 0) stmts.push(deleteUntouchedReviews(db, id));
  await db.batch(stmts);
  return getTopic(db, id);
}

/** Deletes the topic. Its untouched open review tasks go too; touched ones stay as plain tasks. */
export async function deleteTopic(db: Db, id: string): Promise<void> {
  await getTopic(db, id);
  await db.batch([deleteUntouchedReviews(db, id), db.prepare('DELETE FROM topics WHERE id = ?').bind(id)]);
}

/** Open review tasks for the topic that the user has not touched (same rule as recurrence). */
function deleteUntouchedReviews(db: Db, topicId: string, exceptTaskId: string | null = null): DbStatement {
  return db.prepare(
    `DELETE FROM tasks WHERE review_topic_id = ? AND status = 'todo' AND updated_at = created_at
       AND id IS NOT ?
       AND NOT EXISTS (SELECT 1 FROM study_sessions s WHERE s.task_id = tasks.id)`,
  ).bind(topicId, exceptTaskId);
}

// ---------------------------------------------------------------------------------------
// Read model: topics with mastery, review state, exam date and prerequisites.

export interface TopicSummary extends Topic, MasteryStats {
  course_name: string | null;
  exam_on: string | null;          // local date of the nearest upcoming exam covering this topic
  exam_title: string | null;
  review_due: boolean;             // next review is today or earlier
  prerequisites: string[];         // topic ids this topic requires
}

interface ExamRow { id: string; title: string; course_id: string | null; due_at: string }

async function loadAll(db: Db, tz: string, now: string) {
  const [topics, ratings, edges, exams, examLinks] = await Promise.all([
    db.prepare(`SELECT t.*, c.name AS course_name FROM topics t LEFT JOIN courses c ON c.id = t.course_id
                ORDER BY c.name COLLATE NOCASE, t.name COLLATE NOCASE`).all<Topic & { course_name: string | null }>(),
    db.prepare('SELECT topic_id, rating, rated_at FROM topic_ratings').all<Rating & { topic_id: string }>(),
    db.prepare('SELECT topic_id, requires_id FROM topic_prerequisites').all<{ topic_id: string; requires_id: string }>(),
    db.prepare(`SELECT id, title, course_id, due_at FROM tasks
                WHERE type IN ${EXAM_TYPES} AND status IN ('todo', 'in_progress') AND due_at IS NOT NULL AND due_at > ?
                ORDER BY due_at`).bind(now).all<ExamRow>(),
    db.prepare(`SELECT tt.task_id, tt.topic_id FROM task_topics tt JOIN tasks k ON k.id = tt.task_id
                WHERE k.type IN ${EXAM_TYPES} AND k.status IN ('todo', 'in_progress')`).all<{ task_id: string; topic_id: string }>(),
  ]);
  const ratingsBy = group(ratings.results, (r) => r.topic_id);
  const prereqBy = group(edges.results, (e) => e.topic_id);
  const linkedTopics = group(examLinks.results, (l) => l.task_id);
  const today = localDate(now, tz);

  // Exams are sorted by due_at, so the first match is the nearest.
  const examFor = (t: Topic): ExamRow | null => {
    for (const e of exams.results) {
      const links = linkedTopics.get(e.id);
      if (links ? links.some((l) => l.topic_id === t.id) : (t.course_id !== null && e.course_id === t.course_id)) return e;
    }
    return null;
  };

  const summaries: TopicSummary[] = topics.results.map((t) => {
    const exam = examFor(t);
    return {
      ...t,
      ...masteryOf(ratingsBy.get(t.id) ?? [], now),
      exam_on: exam ? localDate(exam.due_at, tz) : null,
      exam_title: exam?.title ?? null,
      review_due: t.active === 1 && t.next_review_on !== null && t.next_review_on <= today,
      prerequisites: (prereqBy.get(t.id) ?? []).map((e) => e.requires_id),
    };
  });
  return { summaries, edges: edges.results.map((e) => [e.topic_id, e.requires_id] as [string, string]), today };
}

export async function listTopics(db: Db, tz: string, now: string, f: { course_id?: string; all?: boolean } = {}) {
  const { summaries } = await loadAll(db, tz, now);
  return summaries.filter((t) => (f.all || t.active === 1) && (!f.course_id || t.course_id === f.course_id));
}

export async function getTopicSummary(db: Db, id: string, tz: string, now: string): Promise<TopicSummary> {
  const t = (await loadAll(db, tz, now)).summaries.find((s) => s.id === id);
  if (!t) throw new NotFoundError('topic', id);
  return t;
}

const isWeak = (t: Pick<TopicSummary, 'mastery'>) => t.mastery === null || t.mastery < WEAK_BELOW;
const brief = (t: TopicSummary) => ({ id: t.id, name: t.name, course_name: t.course_name, mastery: t.mastery });

export interface WeakArea {
  topic: TopicSummary;
  reasons: ('unrated' | 'low_mastery' | 'review_overdue' | 'stale')[];
  exam_in_days: number | null;
}

/**
 * Topics that need attention, most urgent first: topics with an exam within
 * EXAM_SOON_DAYS come first (nearest exam first), then the weakest.
 */
export async function weakAreas(db: Db, tz: string, now: string, f: { course_id?: string } = {}): Promise<WeakArea[]> {
  const { summaries, today } = await loadAll(db, tz, now);
  const out: WeakArea[] = [];
  for (const t of summaries) {
    if (!t.active || (f.course_id && t.course_id !== f.course_id)) continue;
    const reasons: WeakArea['reasons'] = [];
    if (t.mastery === null) reasons.push('unrated');
    else if (t.mastery < WEAK_BELOW) reasons.push('low_mastery');
    if (t.next_review_on && t.next_review_on < today) reasons.push('review_overdue');
    if (t.stale) reasons.push('stale');
    if (!reasons.length) continue;
    out.push({ topic: t, reasons, exam_in_days: t.exam_on ? daysBetween(today, t.exam_on) : null });
  }
  const soon = (w: WeakArea) => (w.exam_in_days !== null && w.exam_in_days <= EXAM_SOON_DAYS ? w.exam_in_days : Infinity);
  return out.sort((a, b) =>
    soon(a) - soon(b) || (a.topic.mastery ?? 0) - (b.topic.mastery ?? 0) || a.topic.name.localeCompare(b.topic.name));
}

export interface PlanItem {
  topic: TopicSummary;
  ready: boolean;                                   // every prerequisite is at mastery ≥ WEAK_BELOW
  weak_prerequisites: ReturnType<typeof brief>[];   // direct prerequisites still weak (any course)
}

/**
 * Suggested study order: prerequisites first; among topics free to study at the same
 * point, nearest exam first, then weakest first.
 */
export async function studyPlan(db: Db, tz: string, now: string, f: { course_id?: string } = {}): Promise<PlanItem[]> {
  const { summaries, edges } = await loadAll(db, tz, now);
  const byId = new Map(summaries.map((s) => [s.id, s]));
  const scope = summaries.filter((t) => t.active && (!f.course_id || t.course_id === f.course_id));
  const tie = (a: string, b: string) => {
    const x = byId.get(a)!;
    const y = byId.get(b)!;
    return (x.exam_on ?? '9999').localeCompare(y.exam_on ?? '9999') || (x.mastery ?? 0) - (y.mastery ?? 0) ||
      x.name.localeCompare(y.name);
  };
  return studyOrder(scope.map((t) => t.id), edges, tie).map((id) => {
    const topic = byId.get(id)!;
    const weak = topic.prerequisites.map((p) => byId.get(p)!).filter((p) => p && isWeak(p)).map(brief);
    return { topic, ready: weak.length === 0, weak_prerequisites: weak };
  });
}

// ---------------------------------------------------------------------------------------
// Ratings and spaced review.

/**
 * Records a rating and reschedules the topic's next review. When the rating is given
 * from the topic's own review task, that task is marked done in the same transaction.
 * An untouched pending review is replaced, since the new rating supersedes it.
 * Returns the updated topic and its prerequisites that are still weak (often the real gap).
 */
export async function rateTopic(
  db: Db, id: string, input: ReturnType<typeof parseRatingInput>, tz: string, now: string,
): Promise<{ topic: TopicSummary; rating: TopicRating; weak_prerequisites: ReturnType<typeof brief>[] }> {
  const topic = await getTopic(db, id);
  const reviewTask = input.task_id ? await getTask(db, input.task_id) : null;
  if (input.session_id) {
    const s = await db.prepare('SELECT task_id FROM study_sessions WHERE id = ?').bind(input.session_id).first<{ task_id: string }>();
    if (!s) throw new ValidationError('session_id', 'unknown session');
    if (input.task_id && s.task_id !== input.task_id) throw new ValidationError('session_id', 'belongs to another task');
  }
  const summary = await getTopicSummary(db, id, tz, now);
  const today = localDate(now, tz);
  const interval = nextInterval(topic.review_interval_days, input.rating);
  const nextOn = nextReviewDate(today, interval, summary.exam_on);
  const rating: TopicRating = {
    id: newId(), topic_id: id, rating: input.rating, rated_at: now, task_id: input.task_id, session_id: input.session_id,
  };
  const ownReview = reviewTask && reviewTask.review_topic_id === id ? reviewTask : null;
  const stmts: DbStatement[] = [
    db.prepare('INSERT INTO topic_ratings (id, topic_id, rating, rated_at, task_id, session_id) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(rating.id, id, rating.rating, now, rating.task_id, rating.session_id),
    db.prepare('UPDATE topics SET review_interval_days = ?, next_review_on = ?, updated_at = ? WHERE id = ?')
      .bind(interval, nextOn, now, id),
    deleteUntouchedReviews(db, id, ownReview?.id ?? null),
  ];
  if (ownReview && ownReview.status !== 'done') {
    stmts.push(db.prepare(`UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?`).bind(now, now, ownReview.id));
  }
  await db.batch(stmts);
  await materializeReviews(db, tz, now);
  const updated = await getTopicSummary(db, id, tz, now);
  const all = await listTopics(db, tz, now, { all: true });
  const byId = new Map(all.map((t) => [t.id, t]));
  const weak = updated.prerequisites.map((p) => byId.get(p)!).filter((p) => p && isWeak(p)).map(brief);
  return { topic: updated, rating, weak_prerequisites: weak };
}

export async function listRatings(db: Db, topicId: string): Promise<TopicRating[]> {
  await getTopic(db, topicId);
  return (await db.prepare('SELECT * FROM topic_ratings WHERE topic_id = ? ORDER BY rated_at DESC LIMIT 100')
    .bind(topicId).all<TopicRating>()).results;
}

/**
 * Creates review tasks for topics whose next review falls within REVIEW_HORIZON_DAYS,
 * at most REVIEWS_PER_DAY per day (overflow moves to later days; overdue ones land today).
 * At most one open review per topic. A topic whose review for the current due date was
 * already created (even if done or cancelled without a rating) is not re-created, so it
 * waits for a rating instead of nagging. Idempotent through uq_tasks_review.
 */
export async function materializeReviews(db: Db, tz: string, now: string): Promise<number> {
  const today = localDate(now, tz);
  const horizon = addDays(today, REVIEW_HORIZON_DAYS);
  let { summaries } = await loadAll(db, tz, now);
  // Nothing should reach exam day unseen: unrated topics an upcoming exam covers get a
  // first review now (the daily cap spreads them out).
  const uncovered = summaries.filter((t) => t.active && t.next_review_on === null && t.ratings === 0 && t.exam_on &&
    daysBetween(today, t.exam_on) >= 0 && daysBetween(today, t.exam_on) <= EXAM_COVER_DAYS);
  if (uncovered.length) {
    await db.batch(uncovered.map((t) =>
      db.prepare('UPDATE topics SET next_review_on = ? WHERE id = ? AND next_review_on IS NULL').bind(today, t.id)));
    ({ summaries } = await loadAll(db, tz, now));
  }
  const candidates = (await db.prepare(
    `SELECT t.id FROM topics t
     WHERE t.active = 1 AND t.next_review_on IS NOT NULL AND t.next_review_on <= ?
       AND NOT EXISTS (SELECT 1 FROM tasks k WHERE k.review_topic_id = t.id
                       AND (k.occurrence_date >= t.next_review_on OR k.status IN ('todo', 'in_progress')))`,
  ).bind(horizon).all<{ id: string }>()).results;
  if (!candidates.length) return 0;
  const byId = new Map(summaries.map((s) => [s.id, s]));
  const takenRows = (await db.prepare(
    `SELECT occurrence_date AS d, COUNT(*) AS n FROM tasks
     WHERE review_topic_id IS NOT NULL AND occurrence_date BETWEEN ? AND ? GROUP BY occurrence_date`,
  ).bind(today, horizon).all<{ d: string; n: number }>()).results;
  const due: DueReview[] = candidates.map(({ id }) => {
    const t = byId.get(id)!;
    return { topic_id: id, due_on: t.next_review_on!, exam_on: t.exam_on, mastery: t.mastery };
  });
  const plan = allocateReviews(due, today, REVIEW_HORIZON_DAYS, REVIEWS_PER_DAY, new Map(takenRows.map((r) => [r.d, r.n])));
  const stmts: DbStatement[] = [];
  for (const [topicId, date] of plan) {
    const t = byId.get(topicId)!;
    const examSoon = t.exam_on !== null && daysBetween(today, t.exam_on) <= 7;
    stmts.push(insertTaskStatement(db, buildTask({
      title: `${t.ratings ? 'Review' : 'First review'}: ${t.name}`, type: 'revision', course_id: t.course_id, estimated_minutes: REVIEW_MINUTES,
      due_at: endOfLocalDay(date, tz), priority: examSoon ? 1 : 2, occurrence_date: date, review_topic_id: topicId,
    }, now), true));
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------------------------------------------------------------------------------------
// Prerequisites and task ↔ topic links.

export async function addPrerequisite(db: Db, topicId: string, body: unknown, now: string): Promise<{ ok: true }> {
  const requiresId = read.string(asObject(body), 'requires_id', { required: true })!;
  await getTopic(db, topicId);
  if (!await db.prepare('SELECT id FROM topics WHERE id = ?').bind(requiresId).first()) {
    throw new ValidationError('requires_id', 'unknown topic');
  }
  const edges = (await db.prepare('SELECT topic_id, requires_id FROM topic_prerequisites').all<{ topic_id: string; requires_id: string }>())
    .results.map((e) => [e.topic_id, e.requires_id] as [string, string]);
  if (wouldCycle(edges, topicId, requiresId)) {
    throw new ValidationError('requires_id', 'would create a loop: that topic already depends on this one');
  }
  await db.prepare('INSERT OR IGNORE INTO topic_prerequisites (topic_id, requires_id, created_at) VALUES (?, ?, ?)')
    .bind(topicId, requiresId, now).run();
  return { ok: true };
}

export async function removePrerequisite(db: Db, topicId: string, requiresId: string): Promise<void> {
  const r = await db.prepare('DELETE FROM topic_prerequisites WHERE topic_id = ? AND requires_id = ?').bind(topicId, requiresId).run();
  if (!r.meta.changes) throw new NotFoundError('prerequisite', `${topicId}→${requiresId}`);
}

export async function getTaskTopics(db: Db, taskId: string): Promise<Topic[]> {
  await getTask(db, taskId);
  return (await db.prepare(
    `SELECT t.* FROM topics t JOIN task_topics tt ON tt.topic_id = t.id WHERE tt.task_id = ? ORDER BY t.name COLLATE NOCASE`,
  ).bind(taskId).all<Topic>()).results;
}

/** Replaces the set of topics a task covers. */
export async function setTaskTopics(db: Db, taskId: string, body: unknown): Promise<Topic[]> {
  await getTask(db, taskId);
  const ids = asObject(body).topic_ids;
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string') || ids.length > 200) {
    throw new ValidationError('topic_ids', 'must be an array of topic ids');
  }
  const unique = [...new Set(ids as string[])];
  for (const id of unique) {
    if (!await db.prepare('SELECT id FROM topics WHERE id = ?').bind(id).first()) throw new ValidationError('topic_ids', `unknown topic ${id}`);
  }
  await db.batch([
    db.prepare('DELETE FROM task_topics WHERE task_id = ?').bind(taskId),
    ...unique.map((id) => db.prepare('INSERT INTO task_topics (task_id, topic_id) VALUES (?, ?)').bind(taskId, id)),
  ]);
  return getTaskTopics(db, taskId);
}

function group<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))!).push(r);
  return m;
}

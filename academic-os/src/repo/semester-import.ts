import { newId, type Db, type DbStatement } from '../db';
import type { AiService } from '../ai/service';
import { ASSESSMENT_KINDS, type AssessmentKind, type ExtractedSemester } from '../ai/syllabus-reader';
import { endOfLocalDay, localDate, zonedToUtc } from '../domain/time';
import { TASK_TYPES, type TaskType } from '../domain/types';
import { asObject, isLocalDate, read, ValidationError } from '../domain/validate';
import { withAi } from './ai-usage';
import { assertOwnCourse, getCourse } from './courses';
import { norm, readDocument } from './quizzes';
import { buildTask, insertTaskStatement } from './tasks';
import { materializeReviews } from './topics';
import { HttpError } from './util';

// Import is two steps on purpose: Claude reads the syllabus into a preview (nothing saved), the
// student checks dates and unticks what is wrong, then apply saves exactly what they confirmed.

const MAX_TOPICS = 60;
const MAX_ASSESSMENTS = 60;
const COURSE_COLORS = ['#4f6bed', '#e0752d', '#2e9e6b', '#b8489b', '#c9a227', '#3a9bbf', '#d64545', '#7a5cd6'];

/** How an assessment becomes a task, and the default prep time the planner books for it. */
const KIND_TO_TASK: Record<AssessmentKind, { type: TaskType; minutes: number | null }> = {
  exam: { type: 'exam_prep', minutes: 600 },
  midterm: { type: 'exam_prep', minutes: 360 },
  quiz: { type: 'quiz', minutes: 120 },
  assignment: { type: 'assignment', minutes: 240 },
  project: { type: 'assignment', minutes: 600 },
  presentation: { type: 'assignment', minutes: 180 },
  other: { type: 'other', minutes: null },
};

export function parseSyllabusSource(body: unknown) {
  const o = asObject(body);
  return { course_id: read.string(o, 'course_id', { max: 64 }) ?? null, ...readDocument(o) };
}

export interface PreviewAssessment {
  title: string;
  kind: AssessmentKind;
  type: TaskType;
  due_date: string | null;
  due_time: string | null;
  weight_percent: number | null;
  estimated_minutes: number | null;
  topics: string[];
  /** A task with this title and date already exists in the course. */
  duplicate: boolean;
  /** Suggested tick: dated, not in the past, not a duplicate. */
  include: boolean;
}
export interface SemesterPreview {
  course: { id: string | null; name: string; code: string | null; institution: string | null };
  topics: { name: string; week: number | null; exists: boolean }[];
  assessments: PreviewAssessment[];
  warnings: string[];
}

const clip = (s: string, max: number) => s.trim().replace(/\s+/g, ' ').slice(0, max);
const isTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

/** Cleans Claude's output: valid dates only, known kinds, deduplicated topics, capped lists. */
export interface CleanSemester {
  course: { name: string; code: string | null; institution: string | null };
  topics: { name: string; week: number | null }[];
  assessments: Omit<PreviewAssessment, 'duplicate' | 'include'>[];
  warnings: string[];
}
export function sanitizeSemester(x: ExtractedSemester): CleanSemester {
  const warnings = x.warnings.map((w) => clip(w, 500)).filter(Boolean).slice(0, 20);
  const topics: { name: string; week: number | null }[] = [];
  const seen = new Set<string>();
  for (const t of x.topics) {
    const name = clip(t.name, 200);
    if (!name || seen.has(norm(name))) continue;
    seen.add(norm(name));
    topics.push({ name, week: Number.isInteger(t.week) && t.week > 0 && t.week < 60 ? t.week : null });
  }
  const topicByNorm = new Map(topics.map((t) => [norm(t.name), t.name]));
  const assessments: Omit<PreviewAssessment, 'duplicate' | 'include'>[] = [];
  for (const a of x.assessments) {
    const title = clip(a.title, 300);
    if (!title) continue;
    const kind = (ASSESSMENT_KINDS as readonly string[]).includes(a.kind) ? a.kind : 'other';
    let due_date: string | null = a.date.trim() || null;
    if (due_date && !isLocalDate(due_date)) {
      warnings.push(`"${title}": the date "${clip(a.date, 40)}" could not be read; set it by hand.`);
      due_date = null;
    }
    const time = a.time.trim();
    const weight = a.weight_percent > 0 && a.weight_percent <= 100 ? Math.round(a.weight_percent * 10) / 10 : null;
    assessments.push({
      title, kind, type: KIND_TO_TASK[kind].type, due_date, due_time: due_date && isTime(time) ? time : null,
      weight_percent: weight, estimated_minutes: KIND_TO_TASK[kind].minutes,
      topics: [...new Set(a.topics.map((n) => topicByNorm.get(norm(n))).filter((n): n is string => !!n))],
    });
  }
  return {
    course: { name: clip(x.course.name, 200), code: clip(x.course.code, 50) || null, institution: clip(x.course.institution, 100) || null },
    topics: topics.slice(0, MAX_TOPICS),
    assessments: assessments.slice(0, MAX_ASSESSMENTS),
    warnings,
  };
}

/**
 * Existing tasks of a course, keyed by normalized title + local due date, plus title + '*' so an
 * item without a date matches the same item that was later given one.
 */
async function existingTaskKeys(db: Db, userId: string, courseId: string | null, tz: string): Promise<Set<string>> {
  if (!courseId) return new Set();
  const rows = (await db.prepare('SELECT title, due_at FROM tasks WHERE user_id = ? AND course_id = ?')
    .bind(userId, courseId).all<{ title: string; due_at: string | null }>()).results;
  return new Set(rows.flatMap((r) => [`${norm(r.title)}|${r.due_at ? localDate(r.due_at, tz) : ''}`, `${norm(r.title)}|*`]));
}
const isDuplicate = (keys: Set<string>, title: string, date: string | null) =>
  keys.has(`${norm(title)}|${date ?? ''}`) || (!date && keys.has(`${norm(title)}|*`));
const remember = (keys: Set<string>, title: string, date: string | null) => {
  keys.add(`${norm(title)}|${date ?? ''}`);
  keys.add(`${norm(title)}|*`);
}

/** Claude reads the syllabus; nothing is saved. */
export async function previewSemester(
  db: Db, userId: string, ai: AiService | null, input: ReturnType<typeof parseSyllabusSource>, tz: string, now: string,
): Promise<SemesterPreview> {
  await assertOwnCourse(db, userId, input.course_id);
  const today = localDate(now, tz);
  const raw = await withAi(db, userId, ai, 'syllabus', tz, now, (a) => a.readSyllabus({
    text: input.text ?? undefined, pdf_base64: input.pdf_base64 ?? undefined, today, timezone: tz,
  }));
  const clean = sanitizeSemester(raw);
  if (!clean.topics.length && !clean.assessments.length) {
    throw new HttpError(422, 'nothing_found', clean.warnings[0] ?? 'Claude found no topics or graded items in this file.');
  }
  // Match an existing course: the one asked for, else the same code, else the same name.
  let course: SemesterPreview['course'] = { id: null, ...clean.course };
  if (input.course_id) {
    const c = await getCourse(db, userId, input.course_id);
    course = { id: c.id, name: c.name, code: c.code, institution: c.institution };
  } else {
    const all = (await db.prepare('SELECT id, name, code, institution FROM courses WHERE user_id = ? AND archived = 0')
      .bind(userId).all<{ id: string; name: string; code: string | null; institution: string | null }>()).results;
    const hit = all.find((c) => clean.course.code && c.code && norm(c.code) === norm(clean.course.code))
      ?? all.find((c) => norm(c.name) === norm(clean.course.name));
    if (hit) course = { id: hit.id, name: hit.name, code: hit.code, institution: hit.institution };
  }
  if (!course.name) course.name = 'Imported course';
  const existingTopics = course.id
    ? new Set((await db.prepare('SELECT name FROM topics WHERE user_id = ? AND course_id = ?').bind(userId, course.id)
      .all<{ name: string }>()).results.map((t) => norm(t.name)))
    : new Set<string>();
  const keys = await existingTaskKeys(db, userId, course.id, tz);
  return {
    course,
    topics: clean.topics.map((t) => ({ ...t, exists: existingTopics.has(norm(t.name)) })),
    assessments: clean.assessments.map((a) => {
      const duplicate = isDuplicate(keys, a.title, a.due_date);
      return { ...a, duplicate, include: !!a.due_date && a.due_date >= today && !duplicate };
    }),
    warnings: clean.warnings,
  };
}

/** The plan the student confirmed. Re-validated in full: it comes from the client. */
export function parseApply(body: unknown) {
  const o = asObject(body);
  const c = asObject(o.course);
  const courseId = read.string(c, 'id', { max: 64 }) ?? null;
  const course = {
    id: courseId,
    name: courseId ? null : read.string(c, 'name', { required: true, max: 200 })!,
    code: read.string(c, 'code', { max: 50 }) ?? null,
    institution: read.string(c, 'institution', { max: 100 }) ?? null,
  };
  const list = (k: string, max: number) => {
    const v = o[k] ?? [];
    if (!Array.isArray(v) || v.length > max) throw new ValidationError(k, `must be a list of at most ${max}`);
    return v;
  };
  const topics = list('topics', MAX_TOPICS).map((t) => read.string(asObject(t), 'name', { required: true, max: 200 })!);
  const assessments = list('assessments', MAX_ASSESSMENTS).map((a, i) => {
    const x = asObject(a);
    const type = read.oneOf(x, 'type', TASK_TYPES, { required: true })!;
    const due_date = read.localDate(x, 'due_date') ?? null;
    const due_time = read.localTime(x, 'due_time') ?? null;
    if (due_time && !due_date) throw new ValidationError(`assessments[${i}].due_time`, 'needs a due_date');
    const names = x.topics ?? [];
    if (!Array.isArray(names) || names.length > MAX_TOPICS || !names.every((n) => typeof n === 'string')) {
      throw new ValidationError(`assessments[${i}].topics`, 'must be a list of topic names');
    }
    return {
      title: read.string(x, 'title', { required: true, max: 300 })!,
      type, due_date, due_time,
      estimated_minutes: read.int(x, 'estimated_minutes', { min: 1, max: 100_000 }) ?? null,
      topics: names as string[],
    };
  });
  if (!topics.length && !assessments.length) throw new ValidationError('assessments', 'nothing to import');
  return { course, topics, assessments };
}

export interface ApplyResult { course_id: string; topics_created: number; tasks_created: number; skipped_duplicates: number }

/**
 * Saves the confirmed plan in one transaction: the course (unless it exists), missing topics,
 * one task per assessment (skipping ones already there, so a second import adds nothing twice),
 * and each assessment's topic links. Then creates first reviews for exams that are close.
 */
export async function applySemester(
  db: Db, userId: string, plan: ReturnType<typeof parseApply>, tz: string, now: string,
): Promise<ApplyResult> {
  const stmts: DbStatement[] = [];
  let courseId = plan.course.id;
  if (courseId) {
    await assertOwnCourse(db, userId, courseId);
  } else {
    courseId = newId();
    const n = (await db.prepare('SELECT COUNT(*) AS n FROM courses WHERE user_id = ?').bind(userId).first<{ n: number }>())!.n;
    stmts.push(db.prepare(
      `INSERT INTO courses (id, user_id, name, code, institution, color, archived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).bind(courseId, userId, plan.course.name, plan.course.code, plan.course.institution, COURSE_COLORS[n % COURSE_COLORS.length], now, now));
  }

  const topicIds = new Map<string, string>();
  if (plan.course.id) {
    const rows = (await db.prepare('SELECT id, name FROM topics WHERE user_id = ? AND course_id = ? ORDER BY created_at')
      .bind(userId, courseId).all<{ id: string; name: string }>()).results;
    for (const r of rows) if (!topicIds.has(norm(r.name))) topicIds.set(norm(r.name), r.id);
  }
  let topicsCreated = 0;
  // Only the topics the student kept; an assessment's link to an unticked topic is dropped.
  for (const name of plan.topics) {
    if (topicIds.has(norm(name))) continue;
    const id = newId();
    topicIds.set(norm(name), id);
    topicsCreated += 1;
    stmts.push(db.prepare(
      `INSERT INTO topics (id, user_id, course_id, name, notes, active, review_interval_days, next_review_on, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 1, NULL, NULL, 1, ?, ?)`,
    ).bind(id, userId, courseId, name, now, now));
  }

  const keys = await existingTaskKeys(db, userId, plan.course.id, tz);
  let tasksCreated = 0;
  let skipped = 0;
  for (const a of plan.assessments) {
    if (isDuplicate(keys, a.title, a.due_date)) { skipped += 1; continue; }
    remember(keys, a.title, a.due_date);
    const due_at = a.due_date ? (a.due_time ? zonedToUtc(a.due_date, a.due_time, tz) : endOfLocalDay(a.due_date, tz)) : null;
    const task = buildTask({
      title: a.title, type: a.type, course_id: courseId, due_at, estimated_minutes: a.estimated_minutes,
      priority: a.type === 'exam_prep' ? 1 : 2,
    }, now);
    stmts.push(insertTaskStatement(db, userId, task));
    for (const id of new Set(a.topics.map((n) => topicIds.get(norm(n))).filter((x): x is string => !!x))) {
      stmts.push(db.prepare('INSERT INTO task_topics (task_id, topic_id) VALUES (?, ?)').bind(task.id, id));
    }
    tasksCreated += 1;
  }
  if (stmts.length) await db.batch(stmts);
  await materializeReviews(db, userId, tz, now);
  return { course_id: courseId, topics_created: topicsCreated, tasks_created: tasksCreated, skipped_duplicates: skipped };
}

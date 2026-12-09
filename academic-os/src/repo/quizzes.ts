import { newId, type Db, type DbStatement } from '../db';
import { QuizWriterError, type GeneratedQuiz, type QuizWriter } from '../ai/quiz-writer';
import { localDate } from '../domain/time';
import { asObject, read, ValidationError } from '../domain/validate';
import { assertOwnCourse, getCourse } from './courses';
import { getTask } from './tasks';
import { getTopic, rateTopic } from './topics';
import { HttpError, NotFoundError } from './util';

// Quizzes are owned by user_id; questions are owned through their quiz, and every query
// below joins quizzes and checks user_id.

/** Each quiz is one paid Claude call: cap them per user per local day. */
export const DAILY_QUIZ_LIMIT = 20;
export const MAX_NOTES_CHARS = 200_000;
/** About 10 MB of PDF. The API's own limit is 32 MB / 100 pages per request. */
export const MAX_PDF_BASE64 = 14_000_000;
const MAX_TOPICS = 8;
/** Questions served for one review quiz on a topic. */
export const REVIEW_QUIZ_SIZE = 5;

export function parseQuizSource(body: unknown) {
  const o = asObject(body);
  const text = read.string(o, 'text', { max: MAX_NOTES_CHARS }) ?? null;
  const pdf = read.string(o, 'pdf_base64', { max: MAX_PDF_BASE64 }) ?? null;
  if (!text === !pdf) throw new ValidationError('text', 'send either the notes as text or a PDF (one of them)');
  if (text && text.length < 80) throw new ValidationError('text', 'is too short to quiz on (paste at least a paragraph)');
  // "%PDF-" in base64. Also rejects data: URLs, which the client must strip.
  if (pdf && !pdf.startsWith('JVBERi')) throw new ValidationError('pdf_base64', 'must be a base64-encoded PDF');
  return {
    course_id: read.string(o, 'course_id', { max: 64 }) ?? null,
    title: read.string(o, 'title', { max: 200 }) ?? null,
    text,
    pdf_base64: pdf,
    question_count: read.int(o, 'question_count', { min: 3, max: 15 }) ?? 8,
  };
}
export type QuizSourceInput = ReturnType<typeof parseQuizSource>;

export interface QuizQuestionView {
  id: string;
  quiz_id: string;
  topic_id: string | null;
  topic_name: string | null;
  position: number;
  question: string;
  choices: string[];
}
export interface QuizView {
  id: string;
  title: string;
  course_id: string | null;
  created_at: string;
  questions: QuizQuestionView[];
  new_topics: string[];
}

interface QuestionRow {
  id: string; quiz_id: string; topic_id: string | null; topic_name: string | null; position: number;
  question: string; choices: string; answer_index: number; explanation: string | null;
}
/** Never includes answer_index or explanation: those come back only after answering. */
const view = (q: QuestionRow): QuizQuestionView => ({
  id: q.id, quiz_id: q.quiz_id, topic_id: q.topic_id, topic_name: q.topic_name, position: q.position,
  question: q.question, choices: JSON.parse(q.choices) as string[],
});

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

interface CleanQuestion { topic: string; question: string; choices: string[]; answer_index: number; explanation: string | null }

/**
 * Keeps only well-formed questions: a known topic, 2–6 distinct non-empty choices and an
 * in-range integer answer. A model mistake drops one question, never the whole quiz.
 */
export function sanitizeQuiz(q: GeneratedQuiz, knownTopics: string[], max: number): { topics: string[]; questions: CleanQuestion[] } {
  const names = new Map<string, string>();
  for (const t of knownTopics) names.set(norm(t), t.trim());
  const offered = new Map<string, string>();
  for (const t of q.topics ?? []) {
    const n = norm(t.name ?? '');
    if (n && n.length <= 200 && !offered.has(n)) offered.set(n, names.get(n) ?? t.name.trim().replace(/\s+/g, ' '));
  }
  const questions: CleanQuestion[] = [];
  const seen = new Set<string>();
  for (const x of q.questions ?? []) {
    const topic = offered.get(norm(x.topic ?? '')) ?? names.get(norm(x.topic ?? ''));
    const question = (x.question ?? '').trim();
    const choices = (x.choices ?? []).map((c) => (c ?? '').trim());
    if (!topic || !question || question.length > 2000 || seen.has(norm(question))) continue;
    if (choices.length < 2 || choices.length > 6 || choices.some((c) => !c || c.length > 500)) continue;
    if (new Set(choices.map(norm)).size !== choices.length) continue;
    if (!Number.isInteger(x.answer_index) || x.answer_index < 0 || x.answer_index >= choices.length) continue;
    seen.add(norm(question));
    questions.push({ topic, question, choices, answer_index: x.answer_index, explanation: (x.explanation ?? '').trim().slice(0, 2000) || null });
  }
  const used = [...new Set(questions.map((x) => x.topic))];
  // Topics beyond MAX_TOPICS lose their questions rather than flooding the topic list.
  const topics = used.slice(0, MAX_TOPICS);
  return { topics, questions: questions.filter((x) => topics.includes(x.topic)).slice(0, max) };
}

/**
 * Sends the notes to Claude, stores the quiz, and links each question to a topic of the
 * course (matching existing names, creating the rest). Notes themselves are not stored.
 */
export async function createQuizFromNotes(
  db: Db, userId: string, writer: QuizWriter | null, input: QuizSourceInput, tz: string, now: string,
): Promise<QuizView> {
  if (!writer) throw new HttpError(503, 'ai_not_configured', 'Quizzes need an Anthropic API key on the server (ANTHROPIC_API_KEY).');
  await assertOwnCourse(db, userId, input.course_id);
  const course = input.course_id ? await getCourse(db, userId, input.course_id) : null;
  const today = localDate(now, tz);
  const made = await db.prepare('SELECT created_at FROM quizzes WHERE user_id = ? AND created_at > ?')
    .bind(userId, new Date(Date.parse(now) - 2 * 86_400_000).toISOString()).all<{ created_at: string }>();
  if (made.results.filter((r) => localDate(r.created_at, tz) === today).length >= DAILY_QUIZ_LIMIT) {
    throw new HttpError(429, 'daily_limit', `You can make ${DAILY_QUIZ_LIMIT} quizzes a day. Try again tomorrow.`);
  }
  const existing = (await db.prepare(
    'SELECT id, name FROM topics WHERE user_id = ? AND course_id IS ? ORDER BY created_at',
  ).bind(userId, input.course_id).all<{ id: string; name: string }>()).results;

  let generated: GeneratedQuiz;
  try {
    generated = await writer.write({
      course_name: course?.name ?? null, known_topics: existing.map((t) => t.name),
      text: input.text ?? undefined, pdf_base64: input.pdf_base64 ?? undefined, question_count: input.question_count,
    });
  } catch (e) {
    if (e instanceof QuizWriterError) throw new HttpError(e.reason === 'unavailable' ? 503 : 422, e.reason, e.message);
    throw e;
  }
  const clean = sanitizeQuiz(generated, existing.map((t) => t.name), input.question_count);
  if (!clean.questions.length) {
    throw new HttpError(422, 'nothing_to_quiz', 'Claude found nothing in these notes to quiz you on.');
  }

  const stmts: DbStatement[] = [];
  const topicIds = new Map<string, string>();
  for (const t of existing) if (!topicIds.has(norm(t.name))) topicIds.set(norm(t.name), t.id);
  const newTopics: string[] = [];
  for (const name of clean.topics) {
    if (topicIds.has(norm(name))) continue;
    const id = newId();
    topicIds.set(norm(name), id);
    newTopics.push(name);
    stmts.push(db.prepare(
      `INSERT INTO topics (id, user_id, course_id, name, notes, active, review_interval_days, next_review_on, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 1, NULL, NULL, 1, ?, ?)`,
    ).bind(id, userId, input.course_id, name, now, now));
  }
  const quizId = newId();
  const title = input.title || (generated.title ?? '').trim().slice(0, 200) || 'Quiz';
  stmts.push(db.prepare('INSERT INTO quizzes (id, user_id, course_id, title, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(quizId, userId, input.course_id, title, now));
  clean.questions.forEach((q, i) => stmts.push(db.prepare(
    `INSERT INTO quiz_questions (id, quiz_id, topic_id, position, question, choices, answer_index, explanation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(newId(), quizId, topicIds.get(norm(q.topic)), i + 1, q.question, JSON.stringify(q.choices), q.answer_index, q.explanation)));
  await db.batch(stmts);
  return { ...(await getQuiz(db, userId, quizId)), new_topics: newTopics };
}

const QUESTION_COLS = `q.id, q.quiz_id, q.topic_id, t.name AS topic_name, q.position, q.question, q.choices, q.answer_index, q.explanation`;

export async function getQuiz(db: Db, userId: string, id: string): Promise<QuizView> {
  const quiz = await db.prepare('SELECT id, title, course_id, created_at FROM quizzes WHERE id = ? AND user_id = ?')
    .bind(id, userId).first<{ id: string; title: string; course_id: string | null; created_at: string }>();
  if (!quiz) throw new NotFoundError('quiz', id);
  const qs = await db.prepare(
    `SELECT ${QUESTION_COLS} FROM quiz_questions q LEFT JOIN topics t ON t.id = q.topic_id WHERE q.quiz_id = ? ORDER BY q.position`,
  ).bind(id).all<QuestionRow>();
  return { ...quiz, questions: qs.results.map(view), new_topics: [] };
}

export interface QuizListItem {
  id: string; title: string; course_id: string | null; created_at: string; questions: number; answered: number;
}
export async function listQuizzes(db: Db, userId: string, f: { course_id?: string } = {}): Promise<QuizListItem[]> {
  return (await db.prepare(
    `SELECT z.id, z.title, z.course_id, z.created_at, COUNT(q.id) AS questions,
            COALESCE(SUM(q.times_asked > 0), 0) AS answered
       FROM quizzes z LEFT JOIN quiz_questions q ON q.quiz_id = z.id
      WHERE z.user_id = ? AND (? IS NULL OR z.course_id = ?)
      GROUP BY z.id ORDER BY z.created_at DESC LIMIT 200`,
  ).bind(userId, f.course_id ?? null, f.course_id ?? null).all<QuizListItem>()).results;
}

export async function deleteQuiz(db: Db, userId: string, id: string): Promise<void> {
  const r = await db.prepare('DELETE FROM quizzes WHERE id = ? AND user_id = ?').bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('quiz', id);
}

/**
 * A short quiz on one topic, for its review: never-answered questions first, then the
 * ones answered longest ago. Empty when no quiz has covered the topic yet.
 */
export async function topicQuiz(db: Db, userId: string, topicId: string): Promise<QuizQuestionView[]> {
  await getTopic(db, userId, topicId);
  const qs = await db.prepare(
    `SELECT ${QUESTION_COLS} FROM quiz_questions q JOIN quizzes z ON z.id = q.quiz_id LEFT JOIN topics t ON t.id = q.topic_id
      WHERE q.topic_id = ? AND z.user_id = ?
      ORDER BY q.last_answered_at IS NOT NULL, q.last_answered_at, z.created_at DESC, q.position LIMIT ?`,
  ).bind(topicId, userId, REVIEW_QUIZ_SIZE).all<QuestionRow>();
  return qs.results.map(view);
}

export function parseAnswers(body: unknown) {
  const o = asObject(body);
  if (!Array.isArray(o.answers) || !o.answers.length || o.answers.length > 30) {
    throw new ValidationError('answers', 'must be a list of 1–30 answers');
  }
  const answers = o.answers.map((a, i) => {
    const x = asObject(a);
    const question_id = read.string(x, 'question_id', { required: true, max: 64 })!;
    const choice = read.int(x, 'choice', { min: 0, max: 5 });
    if (choice === undefined || choice === null) throw new ValidationError(`answers[${i}].choice`, 'is required');
    return { question_id, choice };
  });
  if (new Set(answers.map((a) => a.question_id)).size !== answers.length) {
    throw new ValidationError('answers', 'answer each question once');
  }
  return { answers, task_id: read.string(o, 'task_id', { max: 64 }) ?? null };
}

/**
 * Turns a quiz score on one topic into a 1–5 rating. One or two questions are weak
 * evidence, so they can move the rating only to 2–4.
 */
export function ratingFromScore(correct: number, total: number): 1 | 2 | 3 | 4 | 5 {
  const pct = correct / total;
  const r = pct < 0.4 ? 1 : pct < 0.6 ? 2 : pct < 0.8 ? 3 : pct < 1 ? 4 : 5;
  return (total < 3 ? Math.min(4, Math.max(2, r)) : r) as 1 | 2 | 3 | 4 | 5;
}

export interface AnswerResult {
  score: { correct: number; total: number };
  results: { question_id: string; choice: number; correct: boolean; answer_index: number; explanation: string | null }[];
  topics: { topic_id: string; name: string; correct: number; total: number; rating: number; mastery: number | null; next_review_on: string | null }[];
}

/**
 * Grades the answers, then rates every topic the questions cover. With `task_id` of a
 * topic's review task, that review is marked done by the rating.
 */
export async function submitAnswers(
  db: Db, userId: string, input: ReturnType<typeof parseAnswers>, tz: string, now: string,
): Promise<AnswerResult> {
  if (input.task_id) await getTask(db, userId, input.task_id);
  const ids = input.answers.map((a) => a.question_id);
  const rows = (await db.prepare(
    `SELECT ${QUESTION_COLS} FROM quiz_questions q JOIN quizzes z ON z.id = q.quiz_id LEFT JOIN topics t ON t.id = q.topic_id
      WHERE z.user_id = ? AND q.id IN (${ids.map(() => '?').join(',')})`,
  ).bind(userId, ...ids).all<QuestionRow>()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.find((id) => !byId.has(id));
  if (missing) throw new NotFoundError('question', missing);

  const results = input.answers.map((a) => {
    const q = byId.get(a.question_id)!;
    return { question_id: q.id, choice: a.choice, correct: a.choice === q.answer_index, answer_index: q.answer_index, explanation: q.explanation };
  });
  await db.batch(results.map((r) => db.prepare(
    `UPDATE quiz_questions SET times_asked = times_asked + 1, times_correct = times_correct + ?, last_answered_at = ? WHERE id = ?`,
  ).bind(r.correct ? 1 : 0, now, r.question_id)));

  const perTopic = new Map<string, { name: string; correct: number; total: number }>();
  for (const r of results) {
    const q = byId.get(r.question_id)!;
    if (!q.topic_id) continue; // its topic was deleted: graded, but rates nothing
    const t = perTopic.get(q.topic_id) ?? { name: q.topic_name ?? '', correct: 0, total: 0 };
    t.total += 1;
    if (r.correct) t.correct += 1;
    perTopic.set(q.topic_id, t);
  }
  const topics: AnswerResult['topics'] = [];
  for (const [topicId, t] of perTopic) {
    const rating = ratingFromScore(t.correct, t.total);
    const out = await rateTopic(db, userId, topicId, { rating, task_id: input.task_id, session_id: null }, tz, now, 'quiz');
    topics.push({ topic_id: topicId, name: t.name, correct: t.correct, total: t.total, rating, mastery: out.topic.mastery, next_review_on: out.topic.next_review_on });
  }
  return { score: { correct: results.filter((r) => r.correct).length, total: results.length }, results, topics };
}

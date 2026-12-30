import { newId, type Db, type DbStatement } from '../db';
import {
  createsCycle, EVIDENCE_KINDS, learningFocus, reviewBeforeDeadline, topicState, unmetPrerequisites,
  type Evidence, type FocusItem, type LearningTopic,
} from '../domain/learning';
import { localDate } from '../domain/time';
import { asObject, defined, read, ValidationError } from '../domain/validate';
import { assertOwnCourse } from './courses';
import { ConflictError, NotFoundError, updateWhere } from './util';

export interface Topic {
  id: string; course_id: string | null; title: string; archived: 0 | 1; version: number;
  created_at: string; updated_at: string;
}
export interface EvidenceRow extends Evidence { id: string; topic_id: string; note: string | null; created_at: string }
export interface TopicView extends Topic, LearningTopic {
  task_ids: string[];
  /** Prerequisites that are not solid yet. Advice, not a lock. */
  unmet: string[];
  evidence: EvidenceRow[];
}

const MAX_NEW_TOPICS = 100;
const OWN = 'SELECT id FROM topics WHERE user_id = ?';

function ids(o: Record<string, unknown>, key: string, max: number): string[] | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ValidationError(key, 'must be a list of ids');
  const unique = [...new Set(v as string[])];
  if (unique.length > max) throw new ValidationError(key, `must have at most ${max} entries`);
  return unique;
}

export function parseNewTopics(body: unknown) {
  const o = asObject(body);
  if (!Array.isArray(o.titles) || !o.titles.length) throw new ValidationError('titles', 'must be a non-empty list');
  if (o.titles.length > MAX_NEW_TOPICS) throw new ValidationError('titles', `must have at most ${MAX_NEW_TOPICS} entries`);
  const titles = o.titles.map((title) => read.string({ titles: title }, 'titles', { required: true, max: 200 })!);
  return { titles: [...new Set(titles)], course_id: read.string(o, 'course_id') ?? null };
}

export function parseTopicPatch(body: unknown) {
  const o = asObject(body);
  const title = read.string(o, 'title', { max: 200 });
  if (title === null) throw new ValidationError('title', 'must not be empty');
  return {
    fields: defined({
      title, course_id: read.string(o, 'course_id'),
      archived: o.archived === undefined ? undefined : o.archived ? 1 : 0,
    }),
    requires: ids(o, 'requires', 20),
    task_ids: ids(o, 'task_ids', 100),
  };
}

export function parseEvidence(body: unknown, now: string) {
  const o = asObject(body);
  const score = read.int(o, 'score', { min: 0, max: 100 });
  if (score === undefined || score === null) throw new ValidationError('score', 'is required');
  const occurred_at = read.instant(o, 'occurred_at') ?? now;
  if (occurred_at > now) throw new ValidationError('occurred_at', 'must not be in the future');
  return { kind: read.oneOf(o, 'kind', EVIDENCE_KINDS, { required: true })!, score, occurred_at, note: read.string(o, 'note', { max: 1000 }) ?? null };
}

/** Adds topics to a course, skipping titles that course already has (so a syllabus can be pasted again). */
export async function createTopics(db: Db, userId: string, input: ReturnType<typeof parseNewTopics>, now: string): Promise<Topic[]> {
  await assertOwnCourse(db, userId, input.course_id);
  const existing = new Set((await db.prepare('SELECT title FROM topics WHERE user_id = ? AND course_id IS ?')
    .bind(userId, input.course_id).all<{ title: string }>()).results.map((r) => r.title));
  const rows = input.titles.filter((title) => !existing.has(title)).map((title): Topic => ({
    id: newId(), course_id: input.course_id, title, archived: 0, version: 1, created_at: now, updated_at: now,
  }));
  if (rows.length) {
    await db.prepare(
      `INSERT INTO topics (id, user_id, course_id, title, created_at, updated_at)
       SELECT json_extract(value, '$.id'), ?, ?, json_extract(value, '$.title'), ?, ? FROM json_each(?)`,
    ).bind(userId, input.course_id, now, now, JSON.stringify(rows.map(({ id, title }) => ({ id, title })))).run();
  }
  return rows;
}

async function getTopic(db: Db, userId: string, id: string): Promise<Topic> {
  const t = await db.prepare('SELECT id, course_id, title, archived, version, created_at, updated_at FROM topics WHERE id = ? AND user_id = ?')
    .bind(id, userId).first<Topic>();
  if (!t) throw new NotFoundError('topic', id);
  return t;
}

/** Active topics with derived state, and what to focus on. Topics of archived courses are left out. */
export async function getLearning(db: Db, userId: string, now: string, tz: string): Promise<{ today: string; topics: TopicView[]; focus: FocusItem[] }> {
  const all = async <T>(sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).all<T>()).results;
  const topics = await all<Topic>(
    `SELECT t.id, t.course_id, t.title, t.archived, t.version, t.created_at, t.updated_at
     FROM topics t LEFT JOIN courses c ON c.id = t.course_id
     WHERE t.user_id = ? AND t.archived = 0 AND COALESCE(c.archived, 0) = 0 ORDER BY t.created_at, t.rowid`, userId);
  const evidence = await all<EvidenceRow>(
    `SELECT id, topic_id, kind, score, occurred_at, note, created_at FROM topic_evidence
     WHERE topic_id IN (${OWN}) ORDER BY occurred_at DESC, created_at DESC`, userId);
  const edges = await all<{ topic_id: string; requires_id: string }>(
    `SELECT topic_id, requires_id FROM topic_prerequisites WHERE topic_id IN (${OWN})`, userId);
  const links = await all<{ topic_id: string; task_id: string; title: string; due_at: string | null; status: string }>(
    `SELECT l.topic_id, l.task_id, t.title, t.due_at, t.status FROM task_topics l JOIN tasks t ON t.id = l.task_id WHERE t.user_id = ?`, userId);

  const group = <T extends { topic_id: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) (m.get(r.topic_id) ?? m.set(r.topic_id, []).get(r.topic_id)!).push(r);
    return m;
  };
  const evidenceBy = group(evidence);
  const edgesBy = group(edges);
  const linksBy = group(links);
  const today = localDate(now, tz);

  const active = new Set(topics.map((t) => t.id));
  const views = topics.map((t): TopicView => {
    const linked = linksBy.get(t.id) ?? [];
    const next = linked.filter((l) => l.due_at && l.due_at > now && (l.status === 'todo' || l.status === 'in_progress'))
      .sort((x, y) => x.due_at!.localeCompare(y.due_at!))[0];
    const next_deadline = next ? localDate(next.due_at!, tz) : null;
    const rows = evidenceBy.get(t.id) ?? [];
    const state = topicState(rows, tz);
    return {
      ...t, ...state, review_on: reviewBeforeDeadline(state, next_deadline), next_deadline,
      next_deadline_task: next?.title ?? null,
      requires: (edgesBy.get(t.id) ?? []).map((e) => e.requires_id).filter((id) => active.has(id)),
      task_ids: linked.map((l) => l.task_id), unmet: [], evidence: rows,
    };
  });
  const byId = new Map<string, LearningTopic>(views.map((v) => [v.id, v]));
  for (const v of views) v.unmet = unmetPrerequisites(v, byId);
  return { today, topics: views, focus: learningFocus(views, today) };
}

/**
 * Updates a topic and, when given, replaces its prerequisites and linked tasks. Everything
 * runs in one transaction and only while the topic is still at `expectedVersion`.
 */
export async function updateTopic(
  db: Db, userId: string, id: string, patch: ReturnType<typeof parseTopicPatch>, expectedVersion: number, now: string,
): Promise<Topic> {
  const cur = await getTopic(db, userId, id);
  if (cur.version !== expectedVersion) throw new ConflictError(cur);
  await assertOwnCourse(db, userId, patch.fields.course_id);

  if (patch.requires) {
    const own = new Set((await db.prepare(OWN).bind(userId).all<{ id: string }>()).results.map((r) => r.id));
    if (patch.requires.some((x) => !own.has(x))) throw new ValidationError('requires', 'unknown topic');
    const edges = new Map<string, string[]>();
    for (const e of (await db.prepare(`SELECT topic_id, requires_id FROM topic_prerequisites WHERE topic_id IN (${OWN})`)
      .bind(userId).all<{ topic_id: string; requires_id: string }>()).results) {
      edges.set(e.topic_id, [...(edges.get(e.topic_id) ?? []), e.requires_id]);
    }
    if (createsCycle(id, patch.requires, edges)) throw new ValidationError('requires', 'a topic cannot depend on itself, directly or through others');
  }
  if (patch.task_ids?.length) {
    const found = await db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))')
      .bind(userId, JSON.stringify(patch.task_ids)).first<{ n: number }>();
    if (found!.n !== patch.task_ids.length) throw new ValidationError('task_ids', 'unknown task');
  }

  const guard = 'EXISTS (SELECT 1 FROM topics WHERE id = ? AND user_id = ? AND version = ?)';
  const guardArgs = [id, userId, expectedVersion];
  const batch: DbStatement[] = [];
  if (patch.requires) {
    batch.push(
      db.prepare(`DELETE FROM topic_prerequisites WHERE topic_id = ? AND ${guard}`).bind(id, ...guardArgs),
      db.prepare(`INSERT INTO topic_prerequisites (topic_id, requires_id)
        SELECT ?, id FROM topics WHERE user_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${guard}`)
        .bind(id, userId, JSON.stringify(patch.requires), ...guardArgs),
    );
  }
  if (patch.task_ids) {
    batch.push(
      db.prepare(`DELETE FROM task_topics WHERE topic_id = ? AND ${guard}`).bind(id, ...guardArgs),
      db.prepare(`INSERT INTO task_topics (task_id, topic_id)
        SELECT id, ? FROM tasks WHERE user_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${guard}`)
        .bind(id, userId, JSON.stringify(patch.task_ids), ...guardArgs),
    );
  }
  // Last: it changes the version that the statements above are guarded by.
  batch.push(updateWhere(db, 'topics', { ...patch.fields, updated_at: now, version: expectedVersion + 1 },
    ['title', 'course_id', 'archived', 'updated_at', 'version'], 'id = ? AND user_id = ? AND version = ?', guardArgs)!);
  const results = await db.batch(batch);
  if (!results[results.length - 1]!.meta.changes) throw new ConflictError(await getTopic(db, userId, id));
  return getTopic(db, userId, id);
}

export async function deleteTopic(db: Db, userId: string, id: string): Promise<void> {
  const r = await db.prepare('DELETE FROM topics WHERE id = ? AND user_id = ?').bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('topic', id);
}

export async function addEvidence(
  db: Db, userId: string, topicId: string, input: ReturnType<typeof parseEvidence>, now: string,
): Promise<EvidenceRow> {
  await getTopic(db, userId, topicId);
  const e: EvidenceRow = { id: newId(), topic_id: topicId, ...input, created_at: now };
  await db.prepare('INSERT INTO topic_evidence (id, topic_id, kind, score, occurred_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(e.id, e.topic_id, e.kind, e.score, e.occurred_at, e.note, e.created_at).run();
  return e;
}

export async function deleteEvidence(db: Db, userId: string, id: string): Promise<void> {
  const r = await db.prepare(`DELETE FROM topic_evidence WHERE id = ? AND topic_id IN (${OWN})`).bind(id, userId).run();
  if (!r.meta.changes) throw new NotFoundError('result', id);
}

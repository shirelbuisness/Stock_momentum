import { newId, type Db, type DbStatement } from '../db';
import { occurrenceDates } from '../domain/recurrence';
import { addDays, addMinutes, endOfLocalDay, localDate, zonedToUtc } from '../domain/time';
import type { RecurrenceRule } from '../domain/types';
import { asObject, defined, read, taskType, ValidationError } from '../domain/validate';
import { assertOwnCourse } from './courses';
import { buildTask, insertTaskStatement } from './tasks';
import { ConflictError, NotFoundError, updateWhere } from './util';

/** Occurrences are materialised this many days ahead; the cron job rolls the window forward. */
export const HORIZON_DAYS = 21;

const UPDATABLE = [
  'title', 'course_id', 'type', 'estimated_minutes', 'priority', 'interval', 'by_weekday', 'until_date',
  'session_time', 'session_minutes', 'due_offset_days', 'active', 'generated_through', 'updated_at', 'version',
] as const;

export function parseRuleInput(body: unknown, partial: boolean) {
  const o = asObject(body);
  const freq = read.oneOf(o, 'freq', ['daily', 'weekly'] as const, { required: !partial });
  let by_weekday: string | null | undefined;
  if (o.by_weekday !== undefined) {
    if (o.by_weekday === null) by_weekday = null;
    else if (Array.isArray(o.by_weekday) && o.by_weekday.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) && o.by_weekday.length) {
      by_weekday = [...new Set(o.by_weekday as number[])].sort().join(',');
    } else throw new ValidationError('by_weekday', 'must be a non-empty array of 0..6 (0 = Sunday)');
  }
  const start_date = read.localDate(o, 'start_date', { required: !partial });
  const until_date = read.localDate(o, 'until_date');
  if (start_date && until_date && until_date < start_date) throw new ValidationError('until_date', 'must be on or after start_date');
  const title = read.string(o, 'title', { required: !partial, max: 300 });
  if (title === null) throw new ValidationError('title', 'must not be empty');
  const active = o.active === undefined ? undefined : o.active ? 1 : 0;
  return defined({
    title: title ?? undefined,
    course_id: read.string(o, 'course_id', { max: 64 }),
    type: taskType(o, !partial),
    estimated_minutes: read.int(o, 'estimated_minutes', { min: 1, max: 24 * 60 }),
    priority: read.int(o, 'priority', { min: 1, max: 4 }) ?? undefined,
    freq,
    interval: read.int(o, 'interval', { min: 1, max: 52 }) ?? undefined,
    by_weekday,
    start_date: start_date ?? undefined,
    until_date,
    session_time: read.localTime(o, 'session_time'),
    session_minutes: read.int(o, 'session_minutes', { min: 5, max: 12 * 60 }),
    due_offset_days: read.int(o, 'due_offset_days', { min: 0, max: 60 }),
    active,
  });
}

type RuleInput = ReturnType<typeof parseRuleInput>;

export async function getRule(db: Db, userId: string, id: string): Promise<RecurrenceRule> {
  const r = await db.prepare('SELECT * FROM recurrence_rules WHERE id = ? AND user_id = ?').bind(id, userId).first<RecurrenceRule>();
  if (!r) throw new NotFoundError('recurrence rule', id);
  return r;
}

export async function listRules(db: Db, userId: string): Promise<RecurrenceRule[]> {
  return (await db.prepare('SELECT * FROM recurrence_rules WHERE user_id = ? ORDER BY active DESC, title')
    .bind(userId).all<RecurrenceRule>()).results;
}

export async function createRule(db: Db, userId: string, input: RuleInput, tz: string, now: string): Promise<RecurrenceRule> {
  await assertOwnCourse(db, userId, input.course_id);
  const r: RecurrenceRule = {
    id: newId(), user_id: userId, title: input.title!, course_id: input.course_id ?? null, type: input.type!,
    estimated_minutes: input.estimated_minutes ?? null, priority: input.priority ?? 2, freq: input.freq!,
    interval: input.interval ?? 1, by_weekday: input.by_weekday ?? null, start_date: input.start_date!,
    until_date: input.until_date ?? null, session_time: input.session_time ?? null,
    session_minutes: input.session_minutes ?? null, due_offset_days: input.due_offset_days ?? null,
    timezone: tz, generated_through: null, active: (input.active ?? 1) as 0 | 1, created_at: now, updated_at: now, version: 1,
  };
  await db.prepare(
    `INSERT INTO recurrence_rules (id, user_id, title, course_id, type, estimated_minutes, priority, freq, interval, by_weekday,
       start_date, until_date, session_time, session_minutes, due_offset_days, timezone, generated_through, active,
       created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(r.id, r.user_id, r.title, r.course_id, r.type, r.estimated_minutes, r.priority, r.freq, r.interval, r.by_weekday,
    r.start_date, r.until_date, r.session_time, r.session_minutes, r.due_offset_days, r.timezone,
    r.generated_through, r.active, r.created_at, r.updated_at).run();
  await materializeRule(db, r, now);
  return getRule(db, userId, r.id);
}

/**
 * Creates the rule's occurrences up to today + HORIZON_DAYS, owned by the rule's user.
 * Idempotent: the unique index on (recurrence_rule_id, occurrence_date) makes re-runs
 * no-ops, and a session is inserted only together with a task row that was actually created.
 */
export async function materializeRule(db: Db, rule: RecurrenceRule, now: string): Promise<number> {
  if (!rule.active) return 0;
  const tz = rule.timezone;
  const today = localDate(now, tz);
  const horizon = addDays(today, HORIZON_DAYS);
  // Never backfill days before today: a rule that started last month should not create
  // a month of already-missed occurrences.
  const next = rule.generated_through ? addDays(rule.generated_through, 1) : rule.start_date;
  const from = next > today ? next : today;
  const dates = occurrenceDates(rule, from, horizon);
  const stmts: DbStatement[] = [];
  for (const date of dates) {
    const minutes = rule.session_minutes ?? rule.estimated_minutes ?? 60;
    const task = buildTask({
      title: rule.title, type: rule.type, course_id: rule.course_id, priority: rule.priority,
      estimated_minutes: rule.estimated_minutes ?? (rule.session_time ? minutes : null),
      due_at: rule.due_offset_days !== null ? endOfLocalDay(addDays(date, rule.due_offset_days), tz) : null,
      recurrence_rule_id: rule.id, occurrence_date: date,
    }, now);
    stmts.push(insertTaskStatement(db, rule.user_id, task, true));
    if (rule.session_time) {
      const start = zonedToUtc(date, rule.session_time, tz);
      stmts.push(db.prepare(
        `INSERT INTO study_sessions (id, task_id, start_at, end_at, status, actual_minutes, notes, created_at, updated_at)
         SELECT ?, ?, ?, ?, 'planned', NULL, NULL, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)`,
      ).bind(newId(), task.id, start, addMinutes(start, minutes), now, now, task.id));
    }
  }
  const through = rule.until_date && rule.until_date < horizon ? rule.until_date : horizon;
  if (!rule.generated_through || through > rule.generated_through) {
    stmts.push(db.prepare('UPDATE recurrence_rules SET generated_through = ? WHERE id = ?').bind(through, rule.id));
  }
  if (stmts.length) await db.batch(stmts);
  return dates.length;
}

/** Rolls every active rule forward. `userId` limits it to one user; omitted = all users (cron). */
export async function materializeAll(db: Db, now: string, userId?: string): Promise<number> {
  const rules = userId
    ? await listRules(db, userId)
    : (await db.prepare('SELECT * FROM recurrence_rules WHERE active = 1 AND user_id IS NOT NULL').all<RecurrenceRule>()).results;
  let n = 0;
  for (const r of rules) n += await materializeRule(db, r, now);
  return n;
}

/**
 * Removes future occurrences the user has not touched: still 'todo', task never edited,
 * and every session still planned and never edited. Touched occurrences are kept.
 * `guard` (rule id, owner, expected version) makes it apply only together with a
 * matching rule edit, so a stale edit cannot delete occurrences.
 */
function deleteUntouchedFuture(db: Db, ruleId: string, fromDate: string, guard?: { userId: string; version: number }): DbStatement {
  const base = `DELETE FROM tasks WHERE recurrence_rule_id = ? AND occurrence_date >= ? AND status = 'todo'
       AND updated_at = created_at
       AND NOT EXISTS (SELECT 1 FROM study_sessions s WHERE s.task_id = tasks.id
                       AND (s.status <> 'planned' OR s.updated_at <> s.created_at))`;
  if (!guard) return db.prepare(base).bind(ruleId, fromDate);
  return db.prepare(`${base} AND EXISTS (SELECT 1 FROM recurrence_rules WHERE id = ? AND user_id = ? AND version = ?)`)
    .bind(ruleId, fromDate, ruleId, guard.userId, guard.version);
}

/** Edits a rule at `expectedVersion` and regenerates its untouched future occurrences from today. */
export async function updateRule(db: Db, userId: string, id: string, patch: RuleInput, expectedVersion: number, now: string): Promise<RecurrenceRule> {
  const cur = await getRule(db, userId, id);
  if (cur.version !== expectedVersion) throw new ConflictError(cur);
  if (patch.freq && patch.freq !== cur.freq) throw new ValidationError('freq', 'cannot change; create a new rule');
  if (patch.start_date && patch.start_date !== cur.start_date) throw new ValidationError('start_date', 'cannot change; create a new rule');
  const today = localDate(now, cur.timezone);
  const { freq: _f, start_date: _s, ...rest } = patch;
  await assertOwnCourse(db, userId, rest.course_id);
  const resetTo = addDays(today, -1);
  const upd = updateWhere(db, 'recurrence_rules', {
    ...rest, updated_at: now, version: expectedVersion + 1,
    generated_through: cur.generated_through && cur.generated_through > resetTo ? resetTo : cur.generated_through,
  }, UPDATABLE, 'id = ? AND user_id = ? AND version = ?', [id, userId, expectedVersion]);
  if (!upd) throw new Error('nothing to update');
  // One transaction: delete (guarded) then update (guarded). A stale edit changes nothing.
  const results = await db.batch([deleteUntouchedFuture(db, id, today, { userId, version: expectedVersion }), upd]);
  if (!results[results.length - 1]!.meta.changes) throw new ConflictError(await getRule(db, userId, id));
  // If this step fails, generated_through is already reset, so the next pass regenerates.
  await materializeRule(db, await getRule(db, userId, id), now);
  return getRule(db, userId, id);
}

/** Deletes the rule and its untouched future occurrences; past and edited ones remain as plain tasks. */
export async function deleteRule(db: Db, userId: string, id: string, now: string): Promise<void> {
  const cur = await getRule(db, userId, id);
  await db.batch([
    deleteUntouchedFuture(db, id, localDate(now, cur.timezone)),
    db.prepare('DELETE FROM recurrence_rules WHERE id = ? AND user_id = ?').bind(id, userId),
  ]);
}

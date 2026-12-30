/**
 * Learning rules: how well a topic is known, when to review it, and what to work on.
 * Pure functions over recorded results. The thresholds and intervals are product choices
 * informed by spacing research, not measured constants.
 */
import { addDays, daysBetween, localDate } from './time';

export const EVIDENCE_KINDS = ['quiz', 'assignment', 'practice', 'self_check'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface Evidence { kind: EvidenceKind; score: number; occurred_at: string }

export type TopicLevel = 'not_started' | 'weak' | 'solid' | 'strong';

/** Below this a topic is weak, and a result counts as a failed recall. */
export const SOLID = 70;
/** At or above this a review counts as a clear success. */
export const STRONG = 85;
/** Days until the next review, by schedule step. */
export const INTERVALS = [1, 3, 7, 14, 30, 60] as const;
/** A weak topic needed by a deadline this close comes first. */
export const DEADLINE_WINDOW_DAYS = 14;

const RECENCY = 0.6;
const RECENT_RESULTS = 5;
/** People tend to overrate themselves, so a self-check counts half. */
const SELF_CHECK_WEIGHT = 0.5;

export interface TopicState {
  level: TopicLevel;
  /** Weighted average of the latest results, 0–100. Null when nothing was recorded. */
  mastery: number | null;
  last_result_on: string | null;
  /** Local date of the next review. Null when nothing was recorded. */
  review_on: string | null;
}

export function topicState(evidence: Evidence[], tz: string): TopicState {
  if (!evidence.length) return { level: 'not_started', mastery: null, last_result_on: null, review_on: null };
  const byTime = [...evidence].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));

  let sum = 0;
  let weights = 0;
  byTime.slice(-RECENT_RESULTS).reverse().forEach((e, i) => {
    const w = RECENCY ** i * (e.kind === 'self_check' ? SELF_CHECK_WEIGHT : 1);
    sum += w * e.score;
    weights += w;
  });
  const mastery = Math.round(sum / weights);

  // A review before its due date can lower the step but not raise it: cramming the same
  // day says little about retention.
  let step = 0;
  let last = '';
  let due = '';
  for (const e of byTime) {
    const day = localDate(e.occurred_at, tz);
    if (e.score < SOLID) step = 1;
    else if (step === 0) step = 1;
    else if (e.score >= STRONG && day >= due) step = Math.min(step + 1, INTERVALS.length);
    last = day;
    due = addDays(day, INTERVALS[step - 1]!);
  }

  const provenDays = new Set(byTime.filter((e) => e.kind !== 'self_check' && e.score >= STRONG)
    .map((e) => localDate(e.occurred_at, tz)));
  const level = mastery < SOLID ? 'weak' : mastery >= STRONG && provenDays.size >= 2 ? 'strong' : 'solid';
  return { level, mastery, last_result_on: last, review_on: due };
}

export interface LearningTopic extends TopicState {
  id: string;
  title: string;
  requires: string[];
  /** Local date of the earliest upcoming deadline among linked open tasks. */
  next_deadline: string | null;
  /** Title of the task with that deadline. */
  next_deadline_task: string | null;
}

/** Brings a review forward to the day before the next linked deadline, if it would fall later. */
export function reviewBeforeDeadline(s: TopicState, deadline: string | null): string | null {
  if (!s.review_on || !deadline || s.review_on < deadline) return s.review_on;
  const dayBefore = addDays(deadline, -1);
  return s.last_result_on! < dayBefore ? dayBefore : s.review_on;
}

const known = (t: LearningTopic) => t.level === 'solid' || t.level === 'strong';

export function unmetPrerequisites(t: LearningTopic, byId: Map<string, LearningTopic>): string[] {
  return t.requires.filter((id) => { const p = byId.get(id); return !!p && !known(p); });
}

/** Would adding `requires` to `topicId` make a topic depend on itself? */
export function createsCycle(topicId: string, requires: string[], edges: Map<string, string[]>): boolean {
  const stack = [...requires];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!;
    if (id === topicId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(edges.get(id) ?? []));
  }
  return false;
}

export interface FocusItem {
  topic_id: string;
  title: string;
  reason: 'needed_for_deadline' | 'review_due' | 'weak' | 'ready_to_learn';
  deadline: string | null;
  deadline_task: string | null;
  /** Set when this is a prerequisite of the topic that is actually wanted. */
  unlocks: string | null;
}

/**
 * What to learn next. Ordered rules; each topic appears once, under its first match:
 *  1. Topics not yet solid that a deadline in the next 14 days needs, earliest first.
 *  2. Reviews that are due, longest overdue first.
 *  3. Other weak topics, lowest mastery first.
 *  4. Topics not started whose prerequisites are solid.
 * In 1 and 3, unmet prerequisites are listed before the topic that needs them.
 */
export function learningFocus(topics: LearningTopic[], today: string, limit = 5): FocusItem[] {
  const byId = new Map(topics.map((t) => [t.id, t]));
  const out = new Map<string, FocusItem>();

  const addWithPrerequisites = (
    t: LearningTopic, reason: FocusItem['reason'], wanted: LearningTopic | null, unlocks: string | null, path: Set<string>,
  ) => {
    if (path.has(t.id) || out.has(t.id)) return;
    path.add(t.id);
    for (const id of unmetPrerequisites(t, byId)) addWithPrerequisites(byId.get(id)!, reason, wanted, t.title, path);
    if (!out.has(t.id)) out.set(t.id, {
      topic_id: t.id, title: t.title, reason, unlocks,
      deadline: wanted?.next_deadline ?? null, deadline_task: wanted?.next_deadline_task ?? null,
    });
  };

  topics.filter((t) => !known(t) && t.next_deadline && daysBetween(today, t.next_deadline) <= DEADLINE_WINDOW_DAYS)
    .sort((a, b) => a.next_deadline!.localeCompare(b.next_deadline!) || (a.mastery ?? 0) - (b.mastery ?? 0) || a.id.localeCompare(b.id))
    .forEach((t) => addWithPrerequisites(t, 'needed_for_deadline', t, null, new Set()));

  topics.filter((t) => t.review_on && t.review_on <= today && !out.has(t.id))
    .sort((a, b) => a.review_on!.localeCompare(b.review_on!) || a.id.localeCompare(b.id))
    .forEach((t) => out.set(t.id, { topic_id: t.id, title: t.title, reason: 'review_due', deadline: null, deadline_task: null, unlocks: null }));

  topics.filter((t) => t.level === 'weak')
    .sort((a, b) => a.mastery! - b.mastery! || a.id.localeCompare(b.id))
    .forEach((t) => addWithPrerequisites(t, 'weak', null, null, new Set()));

  topics.filter((t) => t.level === 'not_started' && !out.has(t.id) && !unmetPrerequisites(t, byId).length)
    .forEach((t) => out.set(t.id, { topic_id: t.id, title: t.title, reason: 'ready_to_learn', deadline: null, deadline_task: null, unlocks: null }));

  return [...out.values()].slice(0, limit);
}

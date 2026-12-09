/**
 * Pure logic for Core 3: mastery from self-ratings, spaced-review scheduling,
 * daily review allocation, and prerequisite ordering. No database access here.
 */
import { addDays, daysBetween } from './time';

/** What each rating means; shown in the UI so ratings stay consistent over time. */
export const RATING_LABELS: Record<number, string> = {
  1: "Couldn't recall it",
  2: 'Recalled fragments',
  3: 'Got it with effort',
  4: 'Got it easily',
  5: 'Could teach it',
};

/** Mastery below this (or no rating at all) counts as weak. */
export const WEAK_BELOW = 3;
/** A topic not rated for this many days is "stale". */
export const STALE_AFTER_DAYS = 30;
/** Half-life of a rating's weight in the mastery average. */
export const RATING_HALF_LIFE_DAYS = 30;
/** Review gap ladder, in days. */
export const INTERVALS = [1, 3, 7, 14, 30] as const;
/** At most this many review tasks land on one day; the rest move to later days. */
export const REVIEWS_PER_DAY = 6;
/** Review tasks are created this many days ahead (today included as day 0). */
export const REVIEW_HORIZON_DAYS = 3;
/** Unrated topics covered by an exam this close get a first review automatically. */
export const EXAM_COVER_DAYS = 14;
/** Exams closer than this are "upcoming" for ranking weak areas. */
export const EXAM_SOON_DAYS = 21;

export interface Rating { rating: number; rated_at: string }

export interface MasteryStats {
  mastery: number | null;       // 1..5, one decimal; null if never rated
  ratings: number;
  last_rating: number | null;
  last_rated_at: string | null;
  stale: boolean;
}

/**
 * Recency-weighted mean of ratings: a rating's weight halves every RATING_HALF_LIFE_DAYS,
 * so recent evidence dominates but one bad day does not erase a history of good ones.
 */
export function masteryOf(ratings: Rating[], now: string): MasteryStats {
  if (!ratings.length) return { mastery: null, ratings: 0, last_rating: null, last_rated_at: null, stale: false };
  const nowMs = Date.parse(now);
  let num = 0;
  let den = 0;
  let last = ratings[0]!;
  for (const r of ratings) {
    const ageDays = Math.max(0, (nowMs - Date.parse(r.rated_at)) / 86_400_000);
    const w = 0.5 ** (ageDays / RATING_HALF_LIFE_DAYS);
    num += w * r.rating;
    den += w;
    if (r.rated_at > last.rated_at) last = r;
  }
  return {
    mastery: Math.round((num / den) * 10) / 10,
    ratings: ratings.length,
    last_rating: last.rating,
    last_rated_at: last.rated_at,
    stale: (nowMs - Date.parse(last.rated_at)) / 86_400_000 > STALE_AFTER_DAYS,
  };
}

/**
 * Next review gap. ≤ 2 resets to 1 day; 3 keeps the current step; 4–5 moves up one step.
 * A first rating of 4–5 starts at 3 days, otherwise at 1 day.
 */
export function nextInterval(prev: number | null, rating: number): number {
  if (rating <= 2) return INTERVALS[0];
  if (prev === null) return rating >= 4 ? INTERVALS[1] : INTERVALS[0];
  let step = 0;
  for (let i = 0; i < INTERVALS.length; i++) if (INTERVALS[i]! <= prev) step = i;
  if (rating >= 4) step = Math.min(step + 1, INTERVALS.length - 1);
  return INTERVALS[step]!;
}

/**
 * Date of the next review. When an exam falls inside the gap, the review is pulled in to
 * the day before the exam so there is always one review before it (unless the exam is
 * today or tomorrow, where there is no earlier day left).
 */
export function nextReviewDate(ratedOn: string, interval: number, examOn: string | null): string {
  const next = addDays(ratedOn, interval);
  if (examOn && examOn > addDays(ratedOn, 1) && next >= examOn) return addDays(examOn, -1);
  return next;
}

export interface DueReview {
  topic_id: string;
  due_on: string;               // topic.next_review_on
  exam_on: string | null;
  mastery: number | null;
}

/**
 * Assigns due reviews to days from `today` to `today + horizonDays`, at most `perDay`
 * per day including reviews already planned (`taken`). Overdue reviews land today first.
 * Order of priority: earliest due, then nearest exam, then weakest. Reviews that do not
 * fit inside the horizon are left out; a later pass places them.
 */
export function allocateReviews(
  due: DueReview[], today: string, horizonDays: number, perDay: number, taken: Map<string, number> = new Map(),
): Map<string, string> {
  const sorted = [...due].sort((a, b) =>
    cmp(a.due_on, b.due_on) || cmp(a.exam_on ?? '9999', b.exam_on ?? '9999') ||
    (a.mastery ?? 0) - (b.mastery ?? 0) || cmp(a.topic_id, b.topic_id));
  const used = new Map(taken);
  const out = new Map<string, string>();
  const last = addDays(today, horizonDays);
  for (const d of sorted) {
    let day = d.due_on > today ? d.due_on : today;
    while (day <= last && (used.get(day) ?? 0) >= perDay) day = addDays(day, 1);
    if (day > last) continue;
    used.set(day, (used.get(day) ?? 0) + 1);
    out.set(d.topic_id, day);
  }
  return out;
}

/** Edges are [topic, requires]. True if adding topic → requires would close a cycle. */
export function wouldCycle(edges: [string, string][], topic: string, requires: string): boolean {
  if (topic === requires) return true;
  const req = adjacency(edges);
  // Cycle iff `requires` already (transitively) requires `topic`.
  const seen = new Set<string>();
  const stack = [requires];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === topic) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const m of req.get(n) ?? []) stack.push(m);
  }
  return false;
}

/**
 * Topological order (prerequisites first) of `ids`, considering only edges between them.
 * Among topics that are ready at the same time, `tieBreak` decides. Never throws: if the
 * data somehow holds a cycle, the remaining topics are appended in tie-break order.
 */
export function studyOrder(ids: string[], edges: [string, string][], tieBreak: (a: string, b: string) => number): string[] {
  const inScope = new Set(ids);
  const remaining = new Map(ids.map((id) => [id, 0]));
  const dependents = new Map<string, string[]>();
  for (const [t, r] of edges) {
    if (!inScope.has(t) || !inScope.has(r) || t === r) continue;
    remaining.set(t, remaining.get(t)! + 1);
    (dependents.get(r) ?? dependents.set(r, []).get(r)!).push(t);
  }
  const ready = ids.filter((id) => remaining.get(id) === 0);
  const out: string[] = [];
  while (ready.length) {
    ready.sort(tieBreak);
    const n = ready.shift()!;
    out.push(n);
    for (const d of dependents.get(n) ?? []) {
      const left = remaining.get(d)! - 1;
      remaining.set(d, left);
      if (left === 0) ready.push(d);
    }
  }
  if (out.length < ids.length) out.push(...ids.filter((id) => !out.includes(id)).sort(tieBreak));
  return out;
}

export function daysUntil(today: string, date: string | null): number | null {
  return date ? daysBetween(today, date) : null;
}

function adjacency(edges: [string, string][]) {
  const m = new Map<string, string[]>();
  for (const [t, r] of edges) (m.get(t) ?? m.set(t, []).get(t)!).push(r);
  return m;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

import { minutesBetween } from './time';
import type { StudySession, Task } from './types';

export interface TaskProgress {
  estimated: number | null;
  /** Effort already spent: done sessions (actual minutes when recorded, else planned length). */
  done: number;
  /** Effort still needed: estimate − done, never negative. Null when there is no estimate. */
  remaining: number | null;
  /** Future planned session minutes. */
  scheduled: number;
  /** Remaining effort that has no planned session yet. */
  unscheduled: number | null;
  /** Planned sessions whose time has passed without being marked done or skipped. */
  overdueSessions: number;
}

export function sessionMinutes(s: Pick<StudySession, 'start_at' | 'end_at'>): number {
  return minutesBetween(s.start_at, s.end_at);
}

export function taskProgress(
  task: Pick<Task, 'estimated_minutes' | 'status'>,
  sessions: Pick<StudySession, 'start_at' | 'end_at' | 'status' | 'actual_minutes'>[],
  nowIso: string,
): TaskProgress {
  let done = 0;
  let scheduled = 0;
  let overdueSessions = 0;
  for (const s of sessions) {
    if (s.status === 'done') done += s.actual_minutes ?? sessionMinutes(s);
    else if (s.status === 'planned') {
      if (s.end_at > nowIso) scheduled += sessionMinutes(s);
      else overdueSessions += 1;
    }
  }
  const est = task.estimated_minutes;
  const closed = task.status === 'done' || task.status === 'cancelled';
  const remaining = closed ? 0 : est === null ? null : Math.max(0, est - done);
  const unscheduled = remaining === null ? null : Math.max(0, remaining - scheduled);
  return { estimated: est, done, remaining, scheduled, unscheduled, overdueSessions };
}

/** Moodle boxes that only accept an assignment after its deadline ("תיבת הגשה למאחרים - תרגיל 1"). */
export function isLateSubmissionBox(title: string): boolean {
  return /למאחרים|תיבת מאחרים|הגש(ה|ות)\s+(מאוחר(ת|ות)|באיחור)|\blate[\s-]+(submissions?|hand-?ins?)\b/i.test(title);
}

/**
 * Does an open task add to the workload? Everything does, except imported items that are
 * probably not work: late-submission boxes, and items the source no longer lists. They
 * stay visible, and count as soon as the student does something with them (sets an
 * estimate, starts, or plans or records a session) or renames the box.
 */
export function countsAsWork(
  task: Pick<Task, 'title' | 'source' | 'status' | 'estimated_minutes'>, progress: TaskProgress, missingAtSource: boolean,
): boolean {
  if (task.source !== 'moodle' || !(missingAtSource || isLateSubmissionBox(task.title))) return true;
  return task.status === 'in_progress' || task.estimated_minutes !== null
    || progress.done > 0 || progress.scheduled > 0 || progress.overdueSessions > 0;
}

export type DueBucket = 'overdue' | 'today' | 'week' | 'later' | 'none';

/** Buckets by local date; `todayLocal` and `dueLocal` are YYYY-MM-DD in the user's timezone. */
export function dueBucket(dueAtIso: string | null, nowIso: string, dueLocal: string | null, todayLocal: string, weekEndLocal: string): DueBucket {
  if (!dueAtIso || !dueLocal) return 'none';
  if (dueAtIso < nowIso) return 'overdue';
  if (dueLocal === todayLocal) return 'today';
  if (dueLocal <= weekEndLocal) return 'week';
  return 'later';
}

/**
 * Splits `totalMinutes` into chunks of at most `chunkMinutes`; the last chunk takes
 * the remainder, unless it would be shorter than `minChunk`, in which case it is
 * merged into the previous chunk.
 */
export function splitMinutes(totalMinutes: number, chunkMinutes: number, minChunk = 15): number[] {
  if (totalMinutes <= 0 || chunkMinutes <= 0) return [];
  const out: number[] = [];
  let left = totalMinutes;
  while (left > 0) {
    const c = Math.min(chunkMinutes, left);
    out.push(c);
    left -= c;
  }
  if (out.length > 1 && out[out.length - 1]! < minChunk) {
    const tail = out.pop()!;
    out[out.length - 1]! += tail;
  }
  return out;
}

/**
 * Transparent, rule-based planning helpers. No hidden model: every suggestion carries
 * the numbers behind it so the student can judge it. This is deliberately NOT a
 * scheduler — it ranks and sizes, it does not move sessions.
 */
import { daysBetween } from './time';

export interface PlanTask {
  id: string;
  title: string;
  course_id: string | null;
  priority: number;          // 1 = urgent … 4 = someday
  due_at: string | null;
  due_local: string | null;  // local date of due_at
  remaining: number | null;  // minutes; null = no estimate
  unscheduled: number | null;
}

export interface Suggestion {
  task_id: string;
  title: string;
  course_id: string | null;
  /** Suggested minutes for today, rounded to 5. */
  minutes: number;
  /** Minutes per day needed to finish the unplanned remainder by the deadline. */
  per_day: number | null;
  days_left: number | null;
  reason: 'overdue' | 'deadline' | 'priority' | 'no_deadline';
}

const PRIORITY_WEIGHT: Record<number, number> = { 1: 2, 2: 1, 3: 0.6, 4: 0.3 };

/** Whole local days until the due date, counting today (due today = 1). Overdue = 0. */
export function daysLeft(dueAt: string, dueLocal: string, now: string, todayLocal: string): number {
  if (dueAt <= now) return 0;
  return Math.max(1, daysBetween(todayLocal, dueLocal) + 1);
}

const round5 = (m: number) => Math.max(5, Math.ceil(m / 5) * 5);

/**
 * Ranks what to work on today. Only unscheduled effort counts: work already planned
 * in a session is handled by the calendar. Deadlines dominate; priority breaks ties
 * and lifts tasks without deadlines. Tasks without an estimate are skipped (the UI
 * flags them separately) because their size is unknown.
 */
export function suggestToday(tasks: PlanTask[], now: string, todayLocal: string, limit = 5): Suggestion[] {
  const scored: (Suggestion & { score: number })[] = [];
  for (const t of tasks) {
    if (!t.unscheduled || t.unscheduled <= 0) continue;
    const w = PRIORITY_WEIGHT[t.priority] ?? 1;
    if (t.due_at && t.due_local) {
      const d = daysLeft(t.due_at, t.due_local, now, todayLocal);
      if (d === 0) {
        scored.push({ task_id: t.id, title: t.title, course_id: t.course_id, minutes: round5(Math.min(t.unscheduled, 120)),
          per_day: t.unscheduled, days_left: 0, reason: 'overdue', score: 1e6 + t.unscheduled * w });
        continue;
      }
      const perDay = t.unscheduled / d;
      scored.push({ task_id: t.id, title: t.title, course_id: t.course_id,
        minutes: round5(Math.min(t.unscheduled, Math.max(perDay, 25))), per_day: Math.round(perDay), days_left: d,
        reason: 'deadline', score: perDay * w * (1 + 1 / d) });
    } else {
      scored.push({ task_id: t.id, title: t.title, course_id: t.course_id,
        minutes: round5(Math.min(t.unscheduled, 45)), per_day: null, days_left: null,
        reason: t.priority === 1 ? 'priority' : 'no_deadline',
        // Undated work scores like ~1–2 min/day of deadline pressure: a deadline that needs
        // real daily time ranks first; a far-off, nearly-planned one can be overtaken.
        score: w });
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map(({ score: _s, ...s }) => s);
}

/**
 * Minutes per day needed, from today on, to finish all estimated work with deadlines
 * (whether planned or not). Overdue work counts fully today. This is the "is my
 * workload realistic?" number.
 */
export function requiredDailyPace(tasks: PlanTask[], now: string, todayLocal: string): number {
  let total = 0;
  for (const t of tasks) {
    if (!t.remaining || !t.due_at || !t.due_local) continue;
    const d = daysLeft(t.due_at, t.due_local, now, todayLocal);
    total += d === 0 ? t.remaining : t.remaining / d;
  }
  return Math.round(total);
}

export interface CourseBalance {
  course_id: string | null;
  open_tasks: number;
  remaining_minutes: number;
  due_next_7d_minutes: number;
  planned_next_7d_minutes: number;
  done_last_7d_minutes: number;
  last_studied_at: string | null;
  /** Has open estimated work but nothing done in the last 7 days and nothing planned in the next 7. */
  neglected: boolean;
}

export interface BalanceSession {
  course_id: string | null;
  start_at: string;
  end_at: string;
  status: 'planned' | 'done' | 'skipped';
  actual_minutes: number | null;
}

export function courseBalance(
  tasks: (PlanTask & { open: boolean })[], sessions: BalanceSession[], now: string,
): CourseBalance[] {
  const nowMs = Date.parse(now);
  const in7 = new Date(nowMs + 7 * 86_400_000).toISOString();
  const ago7 = new Date(nowMs - 7 * 86_400_000).toISOString();
  const by = new Map<string | null, CourseBalance>();
  const get = (id: string | null) => {
    let b = by.get(id);
    if (!b) {
      b = { course_id: id, open_tasks: 0, remaining_minutes: 0, due_next_7d_minutes: 0, planned_next_7d_minutes: 0,
        done_last_7d_minutes: 0, last_studied_at: null, neglected: false };
      by.set(id, b);
    }
    return b;
  };
  for (const t of tasks) {
    if (!t.open) continue;
    const b = get(t.course_id);
    b.open_tasks += 1;
    b.remaining_minutes += t.remaining ?? 0;
    if (t.due_at && t.due_at <= in7) b.due_next_7d_minutes += t.remaining ?? 0;
  }
  for (const s of sessions) {
    const b = get(s.course_id);
    const len = Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000);
    if (s.status === 'done') {
      if (s.end_at > ago7 && s.start_at <= now) b.done_last_7d_minutes += s.actual_minutes ?? len;
      if (!b.last_studied_at || s.end_at > b.last_studied_at) b.last_studied_at = s.end_at;
    } else if (s.status === 'planned' && s.end_at > now && s.start_at < in7) {
      b.planned_next_7d_minutes += len;
    }
  }
  for (const b of by.values()) {
    b.neglected = b.remaining_minutes > 0 && b.done_last_7d_minutes === 0 && b.planned_next_7d_minutes === 0;
  }
  return [...by.values()].filter((b) => b.open_tasks > 0 || b.done_last_7d_minutes > 0 || b.planned_next_7d_minutes > 0)
    .sort((a, b) => b.remaining_minutes - a.remaining_minutes);
}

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
  /** Spaced-review task for a topic (Core 3); labelled 'review' instead of 'deadline'. */
  review?: boolean;
}

export interface Suggestion {
  task_id: string;
  title: string;
  course_id: string | null;
  /** Minutes suggested for today (rounded to 5, cut to fit the remaining budget). */
  minutes: number;
  /** Minutes per day needed to finish the unplanned part by the deadline (null if undated). */
  per_day: number | null;
  days_left: number | null;
  reason: 'overdue' | 'deadline' | 'priority' | 'no_deadline' | 'review';
}

export interface SuggestOptions {
  /** Study time available today, in minutes (user setting). */
  budgetMinutes: number;
  /** Minutes studied per course in the last 7 days; used to balance undated work. */
  courseStudied7d?: Map<string | null, number>;
  limit?: number;
}

export interface SuggestResult {
  items: Suggestion[];
  /** Budget minutes covered by the suggestions. */
  allocated: number;
}

/** Whole local days until the due date, counting today (due today = 1). Overdue = 0. */
export function daysLeft(dueAt: string, dueLocal: string, now: string, todayLocal: string): number {
  if (dueAt <= now) return 0;
  return Math.max(1, daysBetween(todayLocal, dueLocal) + 1);
}

const round5 = (m: number) => Math.max(5, Math.ceil(m / 5) * 5);

/**
 * What to study today. The rules are ordered, not weighted, so each result can be
 * explained by one line:
 *
 *  1. Overdue unplanned work first (then priority, then the most remaining work).
 *  2. Then deadline work by the daily amount it needs: unscheduled ÷ days left, largest
 *     first (then priority, then the earlier deadline).
 *  3. Then undated work by priority. Among equal priority, the course studied least in
 *     the last 7 days comes first (course balance).
 *
 * Only unscheduled effort is considered: planned sessions are already on the calendar.
 * Each item gets a share of today's budget: at least 25 min for a deadline, at most
 * 120 min for overdue and 45 min for undated work. Suggestions stop when the budget is
 * used. Tasks without an estimate are skipped (their size is unknown).
 */
export function suggestToday(tasks: PlanTask[], now: string, todayLocal: string, opts: SuggestOptions): SuggestResult {
  type Cand = { t: PlanTask; group: 0 | 1 | 2; need: number | null; days: number | null };
  const cands: Cand[] = [];
  for (const t of tasks) {
    if (!t.unscheduled || t.unscheduled <= 0) continue;
    if (t.due_at && t.due_local) {
      const d = daysLeft(t.due_at, t.due_local, now, todayLocal);
      if (d === 0) cands.push({ t, group: 0, need: t.unscheduled, days: 0 });
      else cands.push({ t, group: 1, need: Math.ceil(t.unscheduled / d), days: d });
    } else {
      cands.push({ t, group: 2, need: null, days: null });
    }
  }
  const studied = opts.courseStudied7d ?? new Map<string | null, number>();
  cands.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    const pa = a.t.priority, pb = b.t.priority;
    if (a.group === 0) return pa - pb || b.t.unscheduled! - a.t.unscheduled! || a.t.id.localeCompare(b.t.id);
    if (a.group === 1) return b.need! - a.need! || pa - pb || (a.t.due_at! < b.t.due_at! ? -1 : 1) || a.t.id.localeCompare(b.t.id);
    return pa - pb || (studied.get(a.t.course_id) ?? 0) - (studied.get(b.t.course_id) ?? 0) || a.t.id.localeCompare(b.t.id);
  });

  const limit = opts.limit ?? 5;
  let left = Math.max(0, Math.floor(opts.budgetMinutes));
  const items: Suggestion[] = [];
  for (const c of cands) {
    if (left < 5 || items.length >= limit) break;
    const t = c.t;
    const want = c.group === 0 ? Math.min(t.unscheduled!, 120)
      : c.group === 1 ? Math.min(t.unscheduled!, Math.max(c.need!, 25))
      : Math.min(t.unscheduled!, 45);
    const minutes = Math.min(round5(want), left);
    if (minutes < 5) break;
    left -= minutes;
    items.push({
      task_id: t.id, title: t.title, course_id: t.course_id, minutes,
      per_day: c.need, days_left: c.days,
      reason: c.group === 0 ? 'overdue' : t.review ? 'review' : c.group === 1 ? 'deadline' : t.priority === 1 ? 'priority' : 'no_deadline',
    });
  }
  return { items, allocated: Math.max(0, Math.floor(opts.budgetMinutes)) - left };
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

import type { Db } from '../db';
import { courseBalance, requiredDailyPace, suggestToday, type BalanceSession, type CourseBalance, type PlanTask, type Suggestion } from '../domain/planning';
import { addDays, localDate, zonedToUtc } from '../domain/time';
import { examCountdown, type ExamCountdown } from '../domain/exams';
import { quoteFor, type Quote } from '../domain/quotes';
import type { SyncRun } from '../domain/types';
import { dueBucket, type DueBucket } from '../domain/workload';
import { listMissedSessions, listSessions, type AgendaSession } from './sessions';
import { listTasksWithProgress, type TaskWithProgress } from './tasks';
import { examCoverage, weakAreas, type WeakArea } from './topics';

export interface Overview {
  now: string;
  today: string;
  timezone: string;
  buckets: Record<DueBucket, TaskWithProgress[]>;
  workload: {
    open_tasks: number;
    remaining_minutes: number;          // across open tasks with an estimate
    unestimated_tasks: number;          // open tasks without an estimate (not in the totals)
    scheduled_next_7d_minutes: number;  // planned sessions in the next 7 days
    due_next_7d_unscheduled_minutes: number; // effort due within 7 days with no session yet
    required_daily_minutes: number;     // pace needed from today to meet every deadline
    planned_today_minutes: number;      // planned (not yet done) session time left today
    at_risk: { id: string; title: string; due_at: string; unscheduled: number }[];
  };
  budget: {
    daily_minutes: number;          // the student's available study time per day (setting)
    planned_today_minutes: number;  // planned, not yet done, from now until tomorrow
    left_minutes: number;           // daily_minutes − planned_today_minutes (never below 0)
    suggested_minutes: number;      // sum of suggestions; never exceeds left_minutes
  };
  suggestions: Suggestion[];
  courses: CourseBalance[];
  missed: AgendaSession[];
  agenda: AgendaSession[];
  last_sync: SyncRun | null;
  /** The five most urgent weak topics (Core 3): nearest exam first, then weakest. */
  weak_areas: WeakArea[];
  /** One topic to study today: the weakest topic before the nearest exam (≤ 21 days), if any. */
  focus: WeakArea | null;
  /** Upcoming exams and quizzes (≤ 60 days): days left and whether the prep is on pace. */
  exams: ExamCountdown[];
  /** Today's quote (the same one the phone reminder carries). */
  quote: Quote;
}

export async function getOverview(db: Db, userId: string, now: string, tz: string, dailyMinutes: number): Promise<Overview> {
  const today = localDate(now, tz);
  const weekEnd = addDays(today, 6);
  const tasks = await listTasksWithProgress(db, userId, { status: 'open' }, now);
  const buckets: Overview['buckets'] = { overdue: [], today: [], week: [], later: [], none: [] };
  const in7d = new Date(Date.parse(now) + 7 * 86_400_000).toISOString();
  const w: Overview['workload'] = {
    open_tasks: tasks.length, remaining_minutes: 0, unestimated_tasks: 0, scheduled_next_7d_minutes: 0,
    due_next_7d_unscheduled_minutes: 0, required_daily_minutes: 0, planned_today_minutes: 0, at_risk: [],
  };
  const plan: (PlanTask & { open: boolean })[] = [];
  for (const t of tasks) {
    const dueLocal = t.due_at ? localDate(t.due_at, tz) : null;
    buckets[dueBucket(t.due_at, now, dueLocal, today, weekEnd)].push(t);
    if (t.progress.remaining === null) w.unestimated_tasks += 1;
    else w.remaining_minutes += t.progress.remaining;
    // Short review tasks are done whenever there's a gap; they don't need a planned session.
    if (t.due_at && t.due_at <= in7d && t.progress.unscheduled && !t.review_topic_id) {
      w.due_next_7d_unscheduled_minutes += t.progress.unscheduled;
      w.at_risk.push({ id: t.id, title: t.title, due_at: t.due_at, unscheduled: t.progress.unscheduled });
    }
    // A review dated later must not be pulled forward: doing it early defeats the spacing.
    const futureReview = !!t.review_topic_id && !!t.occurrence_date && t.occurrence_date > today;
    plan.push({ id: t.id, title: t.title, course_id: t.course_id, priority: t.priority, due_at: t.due_at,
      due_local: dueLocal, remaining: t.progress.remaining, unscheduled: futureReview ? 0 : t.progress.unscheduled, open: true,
      review: !!t.review_topic_id });
  }
  w.required_daily_minutes = requiredDailyPace(plan, now, today);

  const dayStart = zonedToUtc(today, '00:00', tz);
  const agenda = await listSessions(db, userId, dayStart, zonedToUtc(addDays(today, 7), '00:00', tz));
  const tomorrowStart = zonedToUtc(addDays(today, 1), '00:00', tz);
  for (const s of agenda) {
    const len = Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000);
    if (s.status !== 'planned' || s.end_at <= now) continue;
    if (s.start_at < in7d) w.scheduled_next_7d_minutes += len;
    if (s.start_at < tomorrowStart) w.planned_today_minutes += len;
  }

  // Course balance: sessions from 7 days back to 7 days ahead, plus all-time last study date.
  const balanceSessions = await listSessions(db, userId, new Date(Date.parse(now) - 7 * 86_400_000).toISOString(), in7d);
  const balance = courseBalance(plan, balanceSessions.map((s): BalanceSession => ({
    course_id: s.course_id, start_at: s.start_at, end_at: s.end_at, status: s.status, actual_minutes: s.actual_minutes,
  })), now);
  const last = (await db.prepare(
    `SELECT t.course_id AS course_id, MAX(s.end_at) AS last FROM study_sessions s JOIN tasks t ON t.id = s.task_id
     WHERE t.user_id = ? AND s.status = 'done' GROUP BY t.course_id`,
  ).bind(userId).all<{ course_id: string | null; last: string }>()).results;
  const lastBy = new Map(last.map((r) => [r.course_id, r.last]));
  for (const b of balance) b.last_studied_at = lastBy.get(b.course_id) ?? b.last_studied_at;

  const last_sync = await db.prepare('SELECT * FROM sync_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 1')
    .bind(userId).first<SyncRun>();
  const leftToday = Math.max(0, dailyMinutes - w.planned_today_minutes);
  const weak = await weakAreas(db, userId, tz, now);
  const sug = suggestToday(plan, now, today, {
    budgetMinutes: leftToday,
    courseStudied7d: new Map(balance.map((b) => [b.course_id, b.done_last_7d_minutes])),
  });
  return {
    now, today, timezone: tz, buckets, workload: w,
    budget: { daily_minutes: dailyMinutes, planned_today_minutes: w.planned_today_minutes,
      left_minutes: leftToday, suggested_minutes: sug.allocated },
    suggestions: sug.items,
    courses: balance,
    missed: await listMissedSessions(db, userId, now),
    agenda, last_sync,
    weak_areas: weak.slice(0, 5),
    focus: weak.find((x) => x.exam_in_days !== null && x.exam_in_days <= 21 && !x.topic.review_due) ?? null,
    exams: examCountdown(tasks, now, tz, dailyMinutes, await examCoverage(db, userId, tz, now)),
    quote: quoteFor(today),
  };
}

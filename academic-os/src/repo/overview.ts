import type { Db } from '../db';
import { addDays, localDate, zonedToUtc } from '../domain/time';
import type { SyncRun } from '../domain/types';
import { dueBucket, type DueBucket } from '../domain/workload';
import { listSessions } from './sessions';
import { listTasksWithProgress, type TaskWithProgress } from './tasks';
import { weakAreas, type WeakArea } from './topics';

export interface Overview {
  now: string;
  today: string;
  buckets: Record<DueBucket, TaskWithProgress[]>;
  workload: {
    open_tasks: number;
    remaining_minutes: number;          // across open tasks with an estimate
    unestimated_tasks: number;          // open tasks without an estimate (not in the totals)
    scheduled_next_7d_minutes: number;  // planned sessions in the next 7 days
    due_next_7d_unscheduled_minutes: number; // effort due within 7 days with no session yet
    at_risk: { id: string; title: string; due_at: string; unscheduled: number }[];
  };
  agenda: Awaited<ReturnType<typeof listSessions>>;
  last_sync: SyncRun | null;
  /** The five most urgent weak topics (Core 3). */
  weak_areas: WeakArea[];
  /** One ordered list of what to do today (Core 4). */
  today_plan: TodayItem[];
}

export interface TodayItem {
  kind: 'session' | 'review' | 'due' | 'focus';
  title: string;
  task_id: string | null;
  topic_id: string | null;
  session_id: string | null;
  start_at: string | null;
  minutes: number | null;
  note: string | null;
}

export async function getOverview(db: Db, now: string, tz: string): Promise<Overview> {
  const today = localDate(now, tz);
  const weekEnd = addDays(today, 6);
  const tasks = await listTasksWithProgress(db, { status: 'open' }, now);
  const buckets: Overview['buckets'] = { overdue: [], today: [], week: [], later: [], none: [] };
  const in7d = new Date(Date.parse(now) + 7 * 86_400_000).toISOString();
  const w: Overview['workload'] = {
    open_tasks: tasks.length, remaining_minutes: 0, unestimated_tasks: 0,
    scheduled_next_7d_minutes: 0, due_next_7d_unscheduled_minutes: 0, at_risk: [],
  };
  for (const t of tasks) {
    buckets[dueBucket(t.due_at, now, t.due_at ? localDate(t.due_at, tz) : null, today, weekEnd)].push(t);
    if (t.progress.remaining === null) w.unestimated_tasks += 1;
    else w.remaining_minutes += t.progress.remaining;
    // Short review tasks are done whenever there's a gap; they don't need a planned session.
    if (t.due_at && t.due_at <= in7d && t.progress.unscheduled && !t.review_topic_id) {
      w.due_next_7d_unscheduled_minutes += t.progress.unscheduled;
      w.at_risk.push({ id: t.id, title: t.title, due_at: t.due_at, unscheduled: t.progress.unscheduled });
    }
  }
  const agendaFrom = zonedToUtc(today, '00:00', tz);
  const agendaTo = zonedToUtc(addDays(today, 7), '00:00', tz);
  const agenda = await listSessions(db, agendaFrom, agendaTo);
  for (const s of agenda) {
    if (s.status === 'planned' && s.end_at > now && s.start_at < in7d) {
      w.scheduled_next_7d_minutes += Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000);
    }
  }
  const last_sync = await db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1').first<SyncRun>();
  const allWeak = await weakAreas(db, tz, now);
  const weak_areas = allWeak.slice(0, 5);

  // Today: remaining planned sessions in time order, then open reviews and tasks due today
  // (or overdue) that have no session today, then one focus topic before the next exam.
  const today_plan: TodayItem[] = [];
  const todaySessions = agenda.filter((s) => s.status === 'planned' && s.end_at > now && localDate(s.start_at, tz) === today);
  const withSessionToday = new Set(todaySessions.map((s) => s.task_id));
  for (const s of todaySessions) {
    today_plan.push({
      kind: 'session', title: s.task_title, task_id: s.task_id, topic_id: null, session_id: s.id, start_at: s.start_at,
      minutes: Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000), note: s.course_name,
    });
  }
  const dueNow = [...buckets.overdue, ...buckets.today].filter((t) => !withSessionToday.has(t.id));
  const reviews = tasks.filter((t) => t.review_topic_id && t.occurrence_date && t.occurrence_date <= today && !withSessionToday.has(t.id));
  for (const t of reviews) {
    today_plan.push({ kind: 'review', title: t.title, task_id: t.id, topic_id: t.review_topic_id, session_id: null, start_at: null, minutes: t.progress.remaining, note: null });
  }
  for (const t of dueNow.filter((t) => !t.review_topic_id)) {
    today_plan.push({
      kind: 'due', title: t.title, task_id: t.id, topic_id: null, session_id: null, start_at: null, minutes: t.progress.remaining,
      note: t.due_at && t.due_at < now ? 'overdue' : 'due today',
    });
  }
  const reviewed = new Set(today_plan.map((i) => i.topic_id).filter(Boolean));
  const focus = allWeak.find((x) => x.exam_in_days !== null && x.exam_in_days <= 21 && !reviewed.has(x.topic.id));
  if (focus) {
    today_plan.push({
      kind: 'focus', title: focus.topic.name, task_id: null, topic_id: focus.topic.id, session_id: null, start_at: null, minutes: 25,
      note: `weakest before ${focus.topic.exam_title ?? 'the exam'} (in ${focus.exam_in_days}d)`,
    });
  }
  return { now, today, buckets, workload: w, agenda, last_sync, weak_areas, today_plan };
}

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
  const weak_areas = (await weakAreas(db, tz, now)).slice(0, 5);
  return { now, today, buckets, workload: w, agenda, last_sync, weak_areas };
}

import type { Db } from '../db';
import { examCountdown, type ExamCountdown } from '../domain/exams';
import { addDays, localDate, minutesBetween, zonedToUtc } from '../domain/time';
import { listSessions } from './sessions';
import { listTasksWithProgress } from './tasks';
import { examCoverage, weakAreas } from './topics';
import type { User } from './users';

export interface WeeklySummary {
  /** Last week: the 7 local days before today, [from, to). */
  from: string;
  to: string;
  studied_minutes: number;
  sessions_done: number;
  sessions_skipped: number;
  by_course: { course_id: string | null; name: string | null; color: string | null; minutes: number }[];
  tasks_done: number;
  reviews_done: number;
  topics_rated: number;
  /** The weakest topics now (up to 3), nearest exam first. */
  weak_topics: { id: string; name: string; mastery: number | null }[];
  next_week: {
    planned_minutes: number;
    tasks_due: number;
    exams: ExamCountdown[];
  };
}

/** What happened last week and what the coming week holds. Computed, nothing is stored. */
export async function weeklySummary(db: Db, user: User, now: string): Promise<WeeklySummary> {
  const tz = user.timezone;
  const today = localDate(now, tz);
  const from = addDays(today, -7);
  const fromIso = zonedToUtc(from, '00:00', tz);
  const todayIso = zonedToUtc(today, '00:00', tz);
  const nextIso = zonedToUtc(addDays(today, 7), '00:00', tz);

  const past = (await listSessions(db, user.id, fromIso, todayIso)).filter((s) => s.start_at >= fromIso);
  const byCourse = new Map<string | null, WeeklySummary['by_course'][number]>();
  let studied = 0;
  for (const s of past) {
    if (s.status !== 'done') continue;
    const m = s.actual_minutes ?? minutesBetween(s.start_at, s.end_at);
    studied += m;
    const c = byCourse.get(s.course_id) ?? { course_id: s.course_id, name: s.course_name, color: s.course_color, minutes: 0 };
    c.minutes += m;
    byCourse.set(s.course_id, c);
  }

  const done = (await db.prepare(
    `SELECT review_topic_id FROM tasks WHERE user_id = ? AND status = 'done' AND completed_at >= ? AND completed_at < ?`,
  ).bind(user.id, fromIso, todayIso).all<{ review_topic_id: string | null }>()).results;
  const rated = (await db.prepare(
    `SELECT COUNT(DISTINCT r.topic_id) AS n FROM topic_ratings r JOIN topics t ON t.id = r.topic_id
     WHERE t.user_id = ? AND r.rated_at >= ? AND r.rated_at < ?`,
  ).bind(user.id, fromIso, todayIso).first<{ n: number }>())!.n;

  const open = await listTasksWithProgress(db, user.id, { status: 'open' }, now);
  const upcoming = (await listSessions(db, user.id, now, nextIso)).filter((s) => s.status === 'planned' && s.start_at >= now);
  const weak = await weakAreas(db, user.id, tz, now);
  const exams = examCountdown(open, now, tz, user.daily_study_minutes, await examCoverage(db, user.id, tz, now))
    .filter((e) => e.days_left <= 14);

  return {
    from, to: today,
    studied_minutes: studied,
    sessions_done: past.filter((s) => s.status === 'done').length,
    sessions_skipped: past.filter((s) => s.status === 'skipped').length,
    by_course: [...byCourse.values()].sort((a, b) => b.minutes - a.minutes),
    tasks_done: done.filter((t) => !t.review_topic_id).length,
    reviews_done: done.filter((t) => t.review_topic_id).length,
    topics_rated: rated,
    weak_topics: weak.slice(0, 3).map((w) => ({ id: w.topic.id, name: w.topic.name, mastery: w.topic.mastery })),
    next_week: {
      planned_minutes: upcoming.reduce((n, s) => n + minutesBetween(s.start_at, s.end_at), 0),
      tasks_due: open.filter((t) => t.due_at && t.due_at < nextIso && !t.review_topic_id).length,
      exams,
    },
  };
}

const hm = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The Sunday notification, built from the summary. */
export function weeklyMessage(s: WeeklySummary): { title: string; body: string; url: string; tag: string } {
  const lines: string[] = [];
  const parts = [plural(s.tasks_done, 'task'), plural(s.reviews_done, 'review')];
  lines.push(`Last week: ${hm(s.studied_minutes)} studied, ${parts.join(', ')} done.`);
  if (s.weak_topics.length) lines.push(`Weakest: ${s.weak_topics.map((w) => w.name).join(', ')}.`);
  const e = s.next_week.exams[0];
  if (e) lines.push(`${e.title} ${e.days_left === 0 ? 'is today' : e.days_left === 1 ? 'is tomorrow' : `in ${e.days_left} days`}.`);
  lines.push(`This week: ${hm(s.next_week.planned_minutes)} planned, ${plural(s.next_week.tasks_due, 'task')} due.`);
  return { title: 'Your week', body: lines.join(' ').slice(0, 400), url: '/#/week', tag: 'academic-os-weekly' };
}

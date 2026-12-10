import { daysBetween, localDate } from './time';
import type { TaskType } from './types';
import type { TaskProgress } from './workload';

/** Exams further away than this are left off the countdown. */
export const COUNTDOWN_DAYS = 60;

export type PaceStatus =
  | 'ready'        // all estimated prep time is done
  | 'on_pace'      // the rest of the prep time is planned in the calendar before the exam
  | 'needs_plan'   // some prep time has no session yet; it fits in the daily study time
  | 'at_risk'      // the unplanned prep time needs more per day than the daily study time
  | 'no_estimate'; // no prep estimate, so pace can't be judged

export interface ExamCountdown {
  task_id: string;
  title: string;
  course_id: string | null;
  due_at: string;
  days_left: number;
  estimated: number | null;
  done: number;
  scheduled: number;
  unscheduled: number | null;
  /** Unplanned minutes spread over the days left (the exam day itself counts only on the day). */
  per_day_needed: number;
  status: PaceStatus;
  topics: number;
  weak_topics: number;
}

export interface ExamTaskInput {
  id: string; title: string; course_id: string | null; type: TaskType; due_at: string | null;
  status: string; review_topic_id: string | null; progress: TaskProgress;
}

export const isExam = (t: Pick<ExamTaskInput, 'type' | 'review_topic_id'>) =>
  (t.type === 'exam_prep' || t.type === 'quiz') && !t.review_topic_id;

export function examCountdown(
  tasks: ExamTaskInput[], now: string, tz: string, dailyMinutes: number,
  coverage: Map<string, { topics: number; weak: number }> = new Map(),
): ExamCountdown[] {
  const today = localDate(now, tz);
  const out: ExamCountdown[] = [];
  for (const t of tasks) {
    if (!isExam(t) || !t.due_at || t.due_at <= now || (t.status !== 'todo' && t.status !== 'in_progress')) continue;
    const days = daysBetween(today, localDate(t.due_at, tz));
    if (days > COUNTDOWN_DAYS) continue;
    const p = t.progress;
    const unplanned = p.unscheduled ?? 0;
    const perDay = Math.ceil(unplanned / Math.max(1, days));
    let status: PaceStatus;
    if (p.remaining === null) status = 'no_estimate';
    else if (p.remaining === 0) status = 'ready';
    else if (unplanned === 0) status = 'on_pace';
    else status = perDay > dailyMinutes ? 'at_risk' : 'needs_plan';
    const cov = coverage.get(t.id) ?? { topics: 0, weak: 0 };
    out.push({
      task_id: t.id, title: t.title, course_id: t.course_id, due_at: t.due_at, days_left: days,
      estimated: p.estimated, done: p.done, scheduled: p.scheduled, unscheduled: p.unscheduled,
      per_day_needed: status === 'needs_plan' || status === 'at_risk' ? perDay : 0, status,
      topics: cov.topics, weak_topics: cov.weak,
    });
  }
  return out.sort((a, b) => a.due_at.localeCompare(b.due_at));
}

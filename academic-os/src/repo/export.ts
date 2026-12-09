import type { Db } from '../db';
import type { Course, RecurrenceRule, StudySession, Task, TaskFile } from '../domain/types';
import { getUser } from './users';

/** Full, portable copy of one user's workspace (backup / moving devices / leaving the app). */
export async function exportWorkspace(db: Db, userId: string, now: string) {
  const user = await getUser(db, userId);
  const q = async <T>(sql: string) => (await db.prepare(sql).bind(userId).all<T>()).results;
  return {
    format: 'academic-os-export',
    version: 1,
    exported_at: now,
    settings: {
      timezone: user.timezone, week_start: user.week_start, daily_study_minutes: user.daily_study_minutes, auto_plan: user.auto_plan, reminder_hour: user.reminder_hour,
    },
    courses: await q<Course>('SELECT * FROM courses WHERE user_id = ? ORDER BY created_at'),
    tasks: await q<Task>('SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at'),
    study_sessions: await q<StudySession>(
      'SELECT s.* FROM study_sessions s JOIN tasks t ON t.id = s.task_id WHERE t.user_id = ? ORDER BY s.start_at'),
    task_files: await q<TaskFile>(
      'SELECT f.* FROM task_files f JOIN tasks t ON t.id = f.task_id WHERE t.user_id = ? ORDER BY f.created_at'),
    recurrence_rules: await q<RecurrenceRule>('SELECT * FROM recurrence_rules WHERE user_id = ? ORDER BY created_at'),
    external_links: await q<Record<string, unknown>>(
      'SELECT source, external_id, entity_type, entity_id, remote_status, first_seen_at, last_seen_at FROM external_links WHERE user_id = ?'),
    // Learning layer (Core 3–5). Child rows are reached through a topic or quiz owned by the user.
    topics: await q<Record<string, unknown>>('SELECT * FROM topics WHERE user_id = ? ORDER BY created_at'),
    topic_ratings: await q<Record<string, unknown>>(
      'SELECT r.* FROM topic_ratings r JOIN topics t ON t.id = r.topic_id WHERE t.user_id = ? ORDER BY r.rated_at'),
    topic_prerequisites: await q<Record<string, unknown>>(
      'SELECT p.* FROM topic_prerequisites p JOIN topics t ON t.id = p.topic_id WHERE t.user_id = ?'),
    task_topics: await q<Record<string, unknown>>(
      'SELECT x.* FROM task_topics x JOIN tasks t ON t.id = x.task_id WHERE t.user_id = ?'),
    study_windows: await q<Record<string, unknown>>('SELECT * FROM study_windows WHERE user_id = ? ORDER BY weekday, start_time'),
    quizzes: await q<Record<string, unknown>>('SELECT * FROM quizzes WHERE user_id = ? ORDER BY created_at'),
    quiz_questions: await q<Record<string, unknown>>(
      'SELECT q.* FROM quiz_questions q JOIN quizzes z ON z.id = q.quiz_id WHERE z.user_id = ? ORDER BY q.quiz_id, q.position'),
  };
}

/** RFC 5545 TEXT escaping. */
export function icsText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Folds a content line at 75 octets without splitting a UTF-8 character. */
export function icsFold(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const icsDate = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * Planned/done study sessions and deadlines as an .ics file, importable into any
 * calendar app. A one-off download, not a live feed (a feed needs its own token auth).
 */
export async function exportCalendar(db: Db, userId: string, now: string): Promise<string> {
  const from = new Date(Date.parse(now) - 30 * 86_400_000).toISOString();
  const to = new Date(Date.parse(now) + 120 * 86_400_000).toISOString();
  const sessions = (await db.prepare(
    `SELECT s.id, s.start_at, s.end_at, s.status, t.title, c.name AS course
     FROM study_sessions s JOIN tasks t ON t.id = s.task_id LEFT JOIN courses c ON c.id = t.course_id
     WHERE t.user_id = ? AND s.status <> 'skipped' AND s.start_at < ? AND s.end_at > ?`,
  ).bind(userId, to, from).all<{ id: string; start_at: string; end_at: string; status: string; title: string; course: string | null }>()).results;
  const deadlines = (await db.prepare(
    `SELECT t.id, t.title, t.due_at, c.name AS course FROM tasks t LEFT JOIN courses c ON c.id = t.course_id
     WHERE t.user_id = ? AND t.due_at IS NOT NULL AND t.status IN ('todo', 'in_progress') AND t.due_at > ? AND t.due_at < ?`,
  ).bind(userId, from, to).all<{ id: string; title: string; due_at: string; course: string | null }>()).results;
  const stamp = icsDate(now);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Academic OS//EN', 'CALSCALE:GREGORIAN'];
  const label = (title: string, course: string | null) => icsText(course ? `${title} (${course})` : title);
  for (const s of sessions) {
    lines.push('BEGIN:VEVENT', `UID:session-${s.id}@academic-os`, `DTSTAMP:${stamp}`,
      `DTSTART:${icsDate(s.start_at)}`, `DTEND:${icsDate(s.end_at)}`,
      `SUMMARY:${s.status === 'done' ? '✓ ' : ''}${label(s.title, s.course)}`, 'END:VEVENT');
  }
  for (const d of deadlines) {
    const start = new Date(Date.parse(d.due_at) - 30 * 60_000).toISOString();
    lines.push('BEGIN:VEVENT', `UID:due-${d.id}@academic-os`, `DTSTAMP:${stamp}`,
      `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(d.due_at)}`, `SUMMARY:Due: ${label(d.title, d.course)}`,
      'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}

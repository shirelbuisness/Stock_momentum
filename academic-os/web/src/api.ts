import type { Course, RecurrenceRule, StudySession, SyncRun, Task, TaskFile } from '../../src/domain/types';

export interface Progress {
  estimated: number | null; done: number; remaining: number | null;
  scheduled: number; unscheduled: number | null; overdueSessions: number;
}
export interface TaskRow extends Task {
  progress: Progress;
  sync: { remote_status: 'present' | 'missing'; conflicts: { field: string; local: unknown; remote: unknown }[] | null; last_seen_at: string } | null;
}
export interface AgendaSession extends StudySession {
  task_title: string; task_type: string; task_status: string;
  course_id: string | null; course_name: string | null; course_color: string | null;
}
export interface Me { timezone: string; week_start: number; email: string | null; sync_configured: boolean }
export interface Suggestion {
  task_id: string; title: string; course_id: string | null; minutes: number;
  per_day: number | null; days_left: number | null; reason: 'overdue' | 'deadline' | 'priority' | 'no_deadline';
}
export interface CourseBalance {
  course_id: string | null; open_tasks: number; remaining_minutes: number; due_next_7d_minutes: number;
  planned_next_7d_minutes: number; done_last_7d_minutes: number; last_studied_at: string | null; neglected: boolean;
}
export interface Overview {
  now: string; today: string; timezone: string;
  suggestions: Suggestion[]; courses: CourseBalance[]; missed: AgendaSession[];
  buckets: Record<'overdue' | 'today' | 'week' | 'later' | 'none', TaskRow[]>;
  workload: {
    open_tasks: number; remaining_minutes: number; unestimated_tasks: number;
    scheduled_next_7d_minutes: number; due_next_7d_unscheduled_minutes: number;
    required_daily_minutes: number; planned_today_minutes: number;
    at_risk: { id: string; title: string; due_at: string; unscheduled: number }[];
  };
  agenda: AgendaSession[];
  last_sync: SyncRun | null;
}
export interface TaskDetail { task: Task; sessions: StudySession[]; files: TaskFile[]; progress: Progress }

export class ApiError extends Error {
  constructor(public status: number, message: string, public field?: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const text = await r.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!r.ok) {
    const d = data as { error?: string; field?: string } | null;
    throw new ApiError(r.status, d?.error ?? (text.slice(0, 200) || r.statusText), d?.field);
  }
  return data as T;
}

export const api = {
  me: () => req<Me>('GET', '/api/me'),
  updateMe: (b: Partial<Pick<Me, 'timezone' | 'week_start'>>) => req<Me>('PATCH', '/api/me', b),
  overview: () => req<Overview>('GET', '/api/overview'),
  courses: () => req<Course[]>('GET', '/api/courses'),
  createCourse: (b: Partial<Course>) => req<Course>('POST', '/api/courses', b),
  updateCourse: (id: string, b: Partial<Course>) => req<Course>('PATCH', `/api/courses/${id}`, b),
  deleteCourse: (id: string) => req('DELETE', `/api/courses/${id}`),
  tasks: (status: 'open' | 'closed' | 'all', courseId?: string) =>
    req<TaskRow[]>('GET', `/api/tasks?status=${status}${courseId ? `&course_id=${courseId}` : ''}`),
  task: (id: string) => req<TaskDetail>('GET', `/api/tasks/${id}`),
  createTask: (b: Partial<Task>) => req<Task>('POST', '/api/tasks', b),
  updateTask: (id: string, b: Partial<Task>) => req<Task>('PATCH', `/api/tasks/${id}`, b),
  deleteTask: (id: string) => req('DELETE', `/api/tasks/${id}`),
  addSession: (taskId: string, b: { start_at: string; minutes: number }) => req<StudySession>('POST', `/api/tasks/${taskId}/sessions`, b),
  split: (taskId: string, b: { first_start: string; chunk_minutes: number; every_days: number; total_minutes?: number }) =>
    req<StudySession[]>('POST', `/api/tasks/${taskId}/split`, b),
  updateSession: (id: string, b: Partial<StudySession> & { minutes?: number }) => req<StudySession>('PATCH', `/api/sessions/${id}`, b),
  deleteSession: (id: string) => req('DELETE', `/api/sessions/${id}`),
  sessions: (from: string, to: string) =>
    req<AgendaSession[]>('GET', `/api/sessions?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
  addFile: (taskId: string, b: { name: string; url: string }) => req<TaskFile>('POST', `/api/tasks/${taskId}/files`, b),
  deleteFile: (id: string) => req('DELETE', `/api/files/${id}`),
  rules: () => req<RecurrenceRule[]>('GET', '/api/recurrences'),
  createRule: (b: Record<string, unknown>) => req<RecurrenceRule>('POST', '/api/recurrences', b),
  updateRule: (id: string, b: Record<string, unknown>) => req<RecurrenceRule>('PATCH', `/api/recurrences/${id}`, b),
  deleteRule: (id: string) => req('DELETE', `/api/recurrences/${id}`),
  syncRuns: () => req<SyncRun[]>('GET', '/api/sync/runs'),
  syncNow: () => req('POST', '/api/sync/run'),
};

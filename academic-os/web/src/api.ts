import type { Course, RecurrenceRule, StudySession, SyncRun, Task, TaskFile } from '../../src/domain/types';
import type { EvidenceKind, FocusItem, LearningTopic } from '../../src/domain/learning';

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
export interface Me {
  timezone: string; week_start: number; daily_study_minutes: number; email: string | null; version: number;
  integrations_available: boolean; is_legacy_owner: boolean;
}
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
  budget: { daily_minutes: number; planned_today_minutes: number; left_minutes: number; suggested_minutes: number };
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
export interface Integration {
  id: string; provider: 'ical_feed'; label: string | null; host: string; enabled: 0 | 1;
  last_synced_at: string | null; last_status: 'ok' | 'error' | null; last_error: string | null; version: number;
}
export interface LegacyStatus { claimed: boolean; claimed_by: string | null; unowned: Record<string, number> }

export interface TopicResult { id: string; kind: EvidenceKind; score: number; occurred_at: string; note: string | null }
export interface TopicView extends LearningTopic {
  course_id: string | null; version: number; task_ids: string[]; unmet: string[]; evidence: TopicResult[];
}
export interface Learning { today: string; topics: TopicView[]; focus: FocusItem[] }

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
  if (r.status === 409) {
    throw new ApiError(409, 'This changed on another device. Your input is still here: reload to see the latest version, then reapply your change.');
  }
  if (!r.ok) {
    const d = data as { error?: string; field?: string } | null;
    throw new ApiError(r.status, d?.error ?? (text.slice(0, 200) || r.statusText), d?.field);
  }
  return data as T;
}

/**
 * Every update sends the version it was read at. The server applies it only if that is
 * still the current version; otherwise it answers 409 (see ApiError above).
 */
export const api = {
  me: () => req<Me>('GET', '/api/me'),
  updateMe: (version: number, b: Partial<Pick<Me, 'timezone' | 'week_start' | 'daily_study_minutes'>>) =>
    req<Me>('PATCH', '/api/me', { ...b, version }),
  overview: () => req<Overview>('GET', '/api/overview'),
  courses: () => req<Course[]>('GET', '/api/courses'),
  createCourse: (b: Partial<Course>) => req<Course>('POST', '/api/courses', b),
  updateCourse: (id: string, version: number, b: Partial<Course>) => req<Course>('PATCH', `/api/courses/${id}`, { ...b, version }),
  deleteCourse: (id: string) => req('DELETE', `/api/courses/${id}`),
  tasks: (status: 'open' | 'closed' | 'all', courseId?: string) =>
    req<TaskRow[]>('GET', `/api/tasks?status=${status}${courseId ? `&course_id=${courseId}` : ''}`),
  task: (id: string) => req<TaskDetail>('GET', `/api/tasks/${id}`),
  createTask: (b: Partial<Task>) => req<Task>('POST', '/api/tasks', b),
  updateTask: (id: string, version: number, b: Partial<Task>) => req<Task>('PATCH', `/api/tasks/${id}`, { ...b, version }),
  deleteTask: (id: string) => req('DELETE', `/api/tasks/${id}`),
  addSession: (taskId: string, b: { start_at: string; minutes: number }) => req<StudySession>('POST', `/api/tasks/${taskId}/sessions`, b),
  split: (taskId: string, b: { first_start: string; chunk_minutes: number; every_days: number; total_minutes?: number }) =>
    req<StudySession[]>('POST', `/api/tasks/${taskId}/split`, b),
  updateSession: (id: string, version: number, b: Partial<StudySession> & { minutes?: number }) =>
    req<StudySession>('PATCH', `/api/sessions/${id}`, { ...b, version }),
  deleteSession: (id: string) => req('DELETE', `/api/sessions/${id}`),
  sessions: (from: string, to: string) =>
    req<AgendaSession[]>('GET', `/api/sessions?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
  addFile: (taskId: string, b: { name: string; url: string }) => req<TaskFile>('POST', `/api/tasks/${taskId}/files`, b),
  deleteFile: (id: string) => req('DELETE', `/api/files/${id}`),
  rules: () => req<RecurrenceRule[]>('GET', '/api/recurrences'),
  createRule: (b: Record<string, unknown>) => req<RecurrenceRule>('POST', '/api/recurrences', b),
  updateRule: (id: string, version: number, b: Record<string, unknown>) => req<RecurrenceRule>('PATCH', `/api/recurrences/${id}`, { ...b, version }),
  deleteRule: (id: string) => req('DELETE', `/api/recurrences/${id}`),
  learning: () => req<Learning>('GET', '/api/topics'),
  createTopics: (b: { course_id: string | null; titles: string[] }) => req<{ id: string }[]>('POST', '/api/topics', b),
  updateTopic: (id: string, version: number, b: { title?: string; course_id?: string | null; archived?: boolean; requires?: string[]; task_ids?: string[] }) =>
    req('PATCH', `/api/topics/${id}`, { ...b, version }),
  deleteTopic: (id: string) => req('DELETE', `/api/topics/${id}`),
  addResult: (topicId: string, b: { kind: EvidenceKind; score: number; occurred_at?: string }) =>
    req<TopicResult>('POST', `/api/topics/${topicId}/evidence`, b),
  deleteResult: (id: string) => req('DELETE', `/api/evidence/${id}`),
  integrations: () => req<Integration[]>('GET', '/api/integrations'),
  createIntegration: (b: { provider: 'ical_feed'; url: string; label?: string }) => req<Integration>('POST', '/api/integrations', b),
  updateIntegration: (id: string, version: number, b: { url?: string; label?: string; enabled?: boolean }) =>
    req<Integration>('PATCH', `/api/integrations/${id}`, { ...b, version }),
  deleteIntegration: (id: string) => req('DELETE', `/api/integrations/${id}`),
  syncNow: () => req<{ id: string; ok: boolean; error?: string }[]>('POST', '/api/sync/run'),
  syncRuns: () => req<SyncRun[]>('GET', '/api/sync/runs'),
  legacyStatus: () => req<LegacyStatus>('GET', '/api/admin/legacy'),
  claimLegacy: () => req<LegacyStatus>('POST', '/api/admin/legacy/claim'),
};

import type { Course, RecurrenceRule, StudySession, StudyWindow, SyncRun, Task, TaskFile, Topic, TopicRating } from '../../src/domain/types';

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
export interface Overview {
  now: string; today: string;
  buckets: Record<'overdue' | 'today' | 'week' | 'later' | 'none', TaskRow[]>;
  workload: {
    open_tasks: number; remaining_minutes: number; unestimated_tasks: number;
    scheduled_next_7d_minutes: number; due_next_7d_unscheduled_minutes: number;
    at_risk: { id: string; title: string; due_at: string; unscheduled: number }[];
  };
  agenda: AgendaSession[];
  last_sync: SyncRun | null;
  weak_areas: WeakArea[];
  today_plan: TodayItem[];
}
export interface TodayItem {
  kind: 'session' | 'review' | 'due' | 'focus'; title: string; task_id: string | null; topic_id: string | null;
  session_id: string | null; start_at: string | null; minutes: number | null; note: string | null;
}
export interface AutoPlanResult {
  windows: number; removed: number; created: number; planned_minutes: number;
  unplaced: { id: string; title: string; due_at: string | null; minutes: number }[]; unestimated: number;
}
export interface TopicSummary extends Topic {
  mastery: number | null; ratings: number; last_rating: number | null; last_rated_at: string | null; stale: boolean;
  course_name: string | null; exam_on: string | null; exam_title: string | null; review_due: boolean; prerequisites: string[];
}
export interface WeakArea {
  topic: TopicSummary; reasons: ('unrated' | 'low_mastery' | 'review_overdue' | 'stale')[]; exam_in_days: number | null;
}
export interface TopicBrief { id: string; name: string; course_name: string | null; mastery: number | null }
export interface PlanItem { topic: TopicSummary; ready: boolean; weak_prerequisites: TopicBrief[] }
export interface RateResult { topic: TopicSummary; rating: TopicRating; weak_prerequisites: TopicBrief[] }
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
  topics: (courseId?: string) => req<TopicSummary[]>('GET', `/api/topics${courseId ? `?course_id=${courseId}` : ''}`),
  weakAreas: (courseId?: string) => req<WeakArea[]>('GET', `/api/topics/weak${courseId ? `?course_id=${courseId}` : ''}`),
  studyPlan: (courseId?: string) => req<PlanItem[]>('GET', `/api/topics/plan${courseId ? `?course_id=${courseId}` : ''}`),
  createTopic: (b: { name: string; course_id: string | null }) => req<Topic>('POST', '/api/topics', b),
  updateTopic: (id: string, b: Partial<Topic>) => req<Topic>('PATCH', `/api/topics/${id}`, b),
  deleteTopic: (id: string) => req('DELETE', `/api/topics/${id}`),
  rateTopic: (id: string, b: { rating: number; task_id?: string; session_id?: string }) =>
    req<RateResult>('POST', `/api/topics/${id}/ratings`, b),
  addPrerequisite: (id: string, requiresId: string) => req('POST', `/api/topics/${id}/prerequisites`, { requires_id: requiresId }),
  removePrerequisite: (id: string, requiresId: string) => req('DELETE', `/api/topics/${id}/prerequisites/${requiresId}`),
  taskTopics: (taskId: string) => req<Topic[]>('GET', `/api/tasks/${taskId}/topics`),
  setTaskTopics: (taskId: string, topicIds: string[]) => req<Topic[]>('PUT', `/api/tasks/${taskId}/topics`, { topic_ids: topicIds }),
  studyWindows: () => req<StudyWindow[]>('GET', '/api/study-windows'),
  setStudyWindows: (windows: { weekday: number; start_time: string; end_time: string }[]) =>
    req<StudyWindow[]>('PUT', '/api/study-windows', { windows }),
  settings: () => req<{ auto_plan: boolean }>('GET', '/api/settings'),
  updateSettings: (b: { auto_plan: boolean }) => req<{ auto_plan: boolean }>('PATCH', '/api/settings', b),
  autoPlan: () => req<AutoPlanResult>('POST', '/api/plan/auto', {}),
  syncRuns: () => req<SyncRun[]>('GET', '/api/sync/runs'),
  syncNow: () => req('POST', '/api/sync/run', {}),
};

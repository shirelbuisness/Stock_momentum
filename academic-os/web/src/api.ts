import type { StudyWindow, Topic, TopicRating } from '../../src/domain/types';
import type { Course, RecurrenceRule, StudySession, SyncRun, Task, TaskFile, TaskType } from '../../src/domain/types';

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
  timezone: string; week_start: number; daily_study_minutes: number; email: string | null; version: number; auto_plan: boolean;
  integrations_available: boolean; ai_available: boolean; is_legacy_owner: boolean;
  push_public_key: string | null; reminder_hour: number | null;
}
export interface Suggestion {
  task_id: string; title: string; course_id: string | null; minutes: number;
  per_day: number | null; days_left: number | null; reason: 'overdue' | 'deadline' | 'priority' | 'no_deadline' | 'review';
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
  weak_areas: WeakArea[];
  focus: WeakArea | null;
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
export interface AutoPlanResult {
  windows: number; removed: number; created: number; planned_minutes: number;
  unplaced: { id: string; title: string; due_at: string | null; minutes: number }[]; unestimated: number;
}
export interface TaskDetail { task: Task; sessions: StudySession[]; files: TaskFile[]; progress: Progress }
export interface Integration {
  id: string; provider: 'ical_feed'; label: string | null; host: string; enabled: 0 | 1;
  last_synced_at: string | null; last_status: 'ok' | 'error' | null; last_error: string | null; version: number;
}
export interface LegacyStatus { claimed: boolean; claimed_by: string | null; unowned: Record<string, number> }

export interface QuizQuestion {
  id: string; quiz_id: string; topic_id: string | null; topic_name: string | null; position: number; question: string; choices: string[];
}
export interface Quiz { id: string; title: string; course_id: string | null; created_at: string; questions: QuizQuestion[]; new_topics: string[] }
export interface QuizListItem { id: string; title: string; course_id: string | null; created_at: string; questions: number; answered: number }
export interface QuizResult {
  score: { correct: number; total: number };
  results: { question_id: string; choice: number; correct: boolean; answer_index: number; explanation: string | null }[];
  topics: { topic_id: string; name: string; correct: number; total: number; rating: number; mastery: number | null; next_review_on: string | null }[];
}

export interface PreviewAssessment {
  title: string; kind: string; type: TaskType; due_date: string | null; due_time: string | null; weight_percent: number | null;
  estimated_minutes: number | null; topics: string[]; duplicate: boolean; include: boolean;
}
export interface SemesterPreview {
  course: { id: string | null; name: string; code: string | null; institution: string | null };
  topics: { name: string; week: number | null; exists: boolean }[];
  assessments: PreviewAssessment[];
  warnings: string[];
}
export interface ImportResult { course_id: string; topics_created: number; tasks_created: number; skipped_duplicates: number }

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
  updateMe: (version: number, b: Partial<Pick<Me, 'timezone' | 'week_start' | 'daily_study_minutes' | 'auto_plan' | 'reminder_hour'>>) =>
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
  integrations: () => req<Integration[]>('GET', '/api/integrations'),
  createIntegration: (b: { provider: 'ical_feed'; url: string; label?: string }) => req<Integration>('POST', '/api/integrations', b),
  updateIntegration: (id: string, version: number, b: { url?: string; label?: string; enabled?: boolean }) =>
    req<Integration>('PATCH', `/api/integrations/${id}`, { ...b, version }),
  deleteIntegration: (id: string) => req('DELETE', `/api/integrations/${id}`),
  syncNow: () => req<{ id: string; ok: boolean; error?: string }[]>('POST', '/api/sync/run', {}),
  topics: (courseId?: string) => req<TopicSummary[]>('GET', `/api/topics${courseId ? `?course_id=${courseId}` : ''}`),
  weakAreas: (courseId?: string) => req<WeakArea[]>('GET', `/api/topics/weak${courseId ? `?course_id=${courseId}` : ''}`),
  studyPlan: (courseId?: string) => req<PlanItem[]>('GET', `/api/topics/plan${courseId ? `?course_id=${courseId}` : ''}`),
  createTopic: (b: { name: string; course_id: string | null }) => req<Topic>('POST', '/api/topics', b),
  updateTopic: (id: string, version: number, b: Partial<Topic>) => req<Topic>('PATCH', `/api/topics/${id}`, { ...b, version }),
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
  autoPlan: () => req<AutoPlanResult>('POST', '/api/plan/auto', {}),
  quizzes: () => req<QuizListItem[]>('GET', '/api/quizzes'),
  quiz: (id: string) => req<Quiz>('GET', `/api/quizzes/${id}`),
  createQuiz: (b: { course_id: string | null; text?: string; pdf_base64?: string; question_count?: number }) =>
    req<Quiz>('POST', '/api/quizzes', b),
  deleteQuiz: (id: string) => req('DELETE', `/api/quizzes/${id}`),
  topicQuiz: (topicId: string) => req<QuizQuestion[]>('GET', `/api/topics/${topicId}/quiz`),
  answerQuiz: (b: { answers: { question_id: string; choice: number }[]; task_id?: string }) =>
    req<QuizResult>('POST', '/api/quiz-answers', b),
  previewSyllabus: (b: { course_id: string | null; text?: string; pdf_base64?: string }) =>
    req<SemesterPreview>('POST', '/api/import/syllabus', b),
  applyImport: (b: { course: SemesterPreview['course']; topics: { name: string }[]; assessments: PreviewAssessment[] }) =>
    req<ImportResult>('POST', '/api/import/apply', b),
  pushDevices: () => req<{ devices: number }>('GET', '/api/push/devices'),
  pushSubscribe: (sub: PushSubscriptionJSON) => req<{ devices: number }>('POST', '/api/push/subscriptions', sub),
  pushUnsubscribe: (endpoint: string) => req<{ devices: number }>('POST', '/api/push/unsubscribe', { endpoint }),
  pushTest: () => req<{ sent: number; failed: number }>('POST', '/api/push/test', {}),
  syncRuns: () => req<SyncRun[]>('GET', '/api/sync/runs'),
  legacyStatus: () => req<LegacyStatus>('GET', '/api/admin/legacy'),
  claimLegacy: () => req<LegacyStatus>('POST', '/api/admin/legacy/claim'),
};

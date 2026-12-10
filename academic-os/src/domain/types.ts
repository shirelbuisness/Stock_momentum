export const TASK_TYPES = [
  'assignment', 'quiz', 'lecture', 'study', 'revision', 'reading', 'exam_prep', 'other',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const SESSION_STATUSES = ['planned', 'done', 'skipped'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export type TaskSource = 'manual' | 'moodle';

export interface Course {
  version: number;
  id: string;
  name: string;
  code: string | null;
  institution: string | null;
  color: string;
  archived: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface Task {
  version: number;
  id: string;
  title: string;
  description: string | null;
  course_id: string | null;
  source: TaskSource;
  type: TaskType;
  estimated_minutes: number | null;
  due_at: string | null;
  priority: number;
  status: TaskStatus;
  completed_at: string | null;
  url: string | null;
  notes: string | null;
  recurrence_rule_id: string | null;
  occurrence_date: string | null;
  /** Set on review tasks generated for a topic (Core 3). */
  review_topic_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskFile {
  id: string;
  task_id: string;
  name: string;
  kind: 'link' | 'stored';
  url: string | null;
  storage_key: string | null;
  created_at: string;
}

export interface StudySession {
  version: number;
  id: string;
  task_id: string;
  start_at: string;
  end_at: string;
  status: SessionStatus;
  actual_minutes: number | null;
  notes: string | null;
  /** 1 = placed by the auto-planner. */
  auto: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface RecurrenceRule {
  version: number;
  id: string;
  user_id: string;
  title: string;
  course_id: string | null;
  type: TaskType;
  estimated_minutes: number | null;
  priority: number;
  freq: 'daily' | 'weekly';
  interval: number;
  by_weekday: string | null;
  start_date: string;
  until_date: string | null;
  session_time: string | null;
  session_minutes: number | null;
  due_offset_days: number | null;
  timezone: string;
  generated_through: string | null;
  active: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface SyncRun {
  id: string;
  source: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'ok' | 'error';
  seen: number;
  created: number;
  updated: number;
  missing: number;
  conflicts: number;
  error: string | null;
}

export interface Topic {
  id: string;
  user_id: string;
  course_id: string | null;
  name: string;
  notes: string | null;
  /** Where this topic's quiz lives (e.g. the Moodle quiz). The app links to it; it does not run quizzes. */
  quiz_url: string | null;
  active: 0 | 1;
  review_interval_days: number | null;
  next_review_on: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface TopicRating {
  id: string;
  topic_id: string;
  rating: number;
  rated_at: string;
  task_id: string | null;
  session_id: string | null;
}

export interface StudyWindow {
  id: string;
  user_id: string;
  weekday: number;
  start_time: string;
  end_time: string;
  created_at: string;
}

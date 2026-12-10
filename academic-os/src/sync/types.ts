import type { TaskType } from '../domain/types';

/**
 * The integration boundary. A source adapter turns whatever an external system exposes
 * (iCal feed, Moodle web service, a browser-extension upload…) into ExternalItems.
 * Everything after that — dedup, merge, conflict handling, missing detection — is
 * source-independent and lives in merge.ts.
 */
export interface ExternalCourse {
  externalId: string;
  name: string;
  code?: string | null;
  institution?: string | null;
}

export interface ExternalItem {
  /** Stable id inside the source (e.g. Moodle event id). Never reused for another item. */
  externalId: string;
  title: string;
  type: TaskType;
  dueAt: string | null;
  url: string | null;
  description: string | null;
  course: ExternalCourse | null;
}

export interface SourceSnapshot {
  /** Platform + site + term, e.g. "moodle:example-university:2026". Scoped per user in external_links. */
  source: string;
  items: ExternalItem[];
  /**
   * The due-date window the snapshot covers completely. A previously seen item whose
   * last known due date is inside the window but which is absent from the snapshot is
   * marked missing. Items outside the window are left alone (e.g. an iCal export only
   * contains recent and upcoming events, so old ones disappear without being deleted).
   * `null` = the snapshot is not complete; never mark anything missing.
   */
  window: { from: string; to: string } | null;
  /** Courses to create or rename even when no item belongs to them yet (e.g. every enrolled course). */
  courses?: ExternalCourse[];
}

export interface SourceAdapter {
  readonly source: string;
  fetchSnapshot(now: Date): Promise<SourceSnapshot>;
}

/** Fields the source owns. Everything else on a task (status, priority, estimate, notes, sessions) is user-owned. */
export const REMOTE_TASK_FIELDS = ['title', 'type', 'due_at', 'url', 'description', 'course_id'] as const;
export type RemoteTaskField = (typeof REMOTE_TASK_FIELDS)[number];
export type RemoteTaskValues = Record<RemoteTaskField, string | null>;

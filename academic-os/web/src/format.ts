import type { TaskType } from '../../src/domain/types';

export const TYPE_LABEL: Record<TaskType, string> = {
  assignment: 'Assignment', quiz: 'Quiz', lecture: 'Lecture', study: 'Study', revision: 'Revision',
  reading: 'Reading', exam_prep: 'Exam prep', other: 'Other',
};
export const PRIORITY_LABEL: Record<number, string> = { 1: 'Urgent', 2: 'Normal', 3: 'Low', 4: 'Someday' };
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function minutes(m: number | null | undefined): string {
  if (m === null || m === undefined) return '—';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r}m`;
}

const dt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const d = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const t = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
export const fmtDateTime = (iso: string) => dt.format(new Date(iso));
export const fmtDate = (iso: string) => d.format(new Date(iso));
export const fmtTime = (iso: string) => t.format(new Date(iso));

/** <input type="datetime-local"> value (browser-local wall time) ↔ ISO instant. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const x = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}T${p(x.getHours())}:${p(x.getMinutes())}`;
}
export function fromLocalInput(v: string): string | null {
  return v ? new Date(v).toISOString() : null;
}
export function todayLocalDate(): string {
  return toLocalInput(new Date().toISOString()).slice(0, 10);
}

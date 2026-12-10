/**
 * Auto-planner (pure). Places study sessions for open tasks into the user's weekly study
 * hours, earliest deadline first, without overlapping anything already planned.
 */
import { addDays, localDate, weekday, zonedToUtc } from './time';

export const PLAN_HORIZON_DAYS = 14;
export const MIN_CHUNK = 25;      // never plan a session shorter than this, unless less is left
export const MAX_CHUNK = 90;      // longest single session
export const BREAK_MINUTES = 10;  // gap kept around every session

export interface Window { weekday: number; start_time: string; end_time: string }
export interface Interval { start: string; end: string }
export interface PlanTask {
  id: string;
  minutes: number;               // effort still unscheduled
  due_at: string | null;         // sessions must end by then (ignored if already past)
  not_before: string | null;     // e.g. a review's own date: never earlier
  priority: number;
}
export interface Placement { task_id: string; start: string; end: string }

const MS = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Free time inside the windows from `now` for `days` local days, minus busy intervals
 * (each padded by BREAK_MINUTES). Start times are rounded up to 5 minutes.
 */
export function freeSlots(windows: Window[], busy: Interval[], now: string, tz: string, days = PLAN_HORIZON_DAYS): Interval[] {
  const nowMs = Math.ceil(Date.parse(now) / (5 * MS)) * 5 * MS;
  const pad = BREAK_MINUTES * MS;
  const blocked = busy.map((b) => [Date.parse(b.start) - pad, Date.parse(b.end) + pad] as const).sort((a, b) => a[0] - b[0]);
  const today = localDate(now, tz);
  const out: Interval[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(today, i);
    for (const w of windows.filter((x) => x.weekday === weekday(d)).sort((a, b) => a.start_time.localeCompare(b.start_time))) {
      let pieces: [number, number][] = [[Math.max(Date.parse(zonedToUtc(d, w.start_time, tz)), nowMs), Date.parse(zonedToUtc(d, w.end_time, tz))]];
      for (const [bs, be] of blocked) {
        pieces = pieces.flatMap(([s, e]) => (be <= s || bs >= e ? [[s, e]] : [[s, Math.min(bs, e)], [Math.max(be, s), e]]) as [number, number][]);
      }
      for (const [s, e] of pieces) if (e - s >= 5 * MS) out.push({ start: iso(s), end: iso(e) });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/**
 * Greedy earliest-deadline-first placement. Each task gets at most one session per day
 * (spaced practice) in a first pass; a second pass allows more per day only if the
 * deadline would otherwise be missed. `dayBudget` (local date → minutes still available
 * that day, from the user's daily study budget) caps each day; days not in the map are
 * uncapped. Returns placements and minutes that did not fit.
 */
export function planSessions(tasks: PlanTask[], slots: Interval[], now: string, tz: string, dayBudget?: Map<string, number>) {
  const free = slots.map((s) => ({ start: Date.parse(s.start), end: Date.parse(s.end) }));
  const nowMs = Date.parse(now);
  const order = [...tasks].sort((a, b) =>
    (a.due_at ?? '9999').localeCompare(b.due_at ?? '9999') || a.priority - b.priority || a.id.localeCompare(b.id));
  const placements: Placement[] = [];
  const unplaced: { task_id: string; minutes: number }[] = [];
  for (const t of order) {
    let left = t.minutes;
    const deadline = t.due_at && Date.parse(t.due_at) > nowMs ? Date.parse(t.due_at) : Infinity;
    const notBefore = t.not_before ? Date.parse(t.not_before) : -Infinity;
    const days = new Set<string>();
    for (const spaced of [true, false]) {
      if (!spaced && deadline === Infinity) break;   // without a deadline there is no need to cram
      for (const slot of free) {
        if (left <= 0) break;
        const start = Math.max(slot.start, notBefore);
        const end = Math.min(slot.end, deadline);
        if (start >= deadline) break;
        const day = localDate(start, tz);
        if (spaced && days.has(day)) continue;
        const budget = dayBudget?.get(day) ?? Infinity;
        const len = Math.min(Math.floor((end - start) / MS), budget);
        const want = Math.min(left, MAX_CHUNK);
        if (len < Math.min(want, MIN_CHUNK)) continue;
        const take = Math.min(want, len);
        if (dayBudget?.has(day)) dayBudget.set(day, budget - take);
        placements.push({ task_id: t.id, start: iso(start), end: iso(start + take * MS) });
        days.add(day);
        left -= take;
        // Consume the slot from `start`; time skipped before a not_before stays free for others.
        if (start > slot.start) free.push({ start: slot.start, end: start - BREAK_MINUTES * MS });
        slot.start = start + (take + BREAK_MINUTES) * MS;
      }
      free.sort((a, b) => a.start - b.start);
    }
    if (left > 0) unplaced.push({ task_id: t.id, minutes: left });
  }
  return { placements: placements.sort((a, b) => a.start.localeCompare(b.start)), unplaced };
}

import { describe, expect, it } from 'vitest';
import { courseBalance, requiredDailyPace, suggestToday, type PlanTask } from '../src/domain/planning';
import { icsFold, icsText } from '../src/repo/export';

const NOW = '2026-11-30T08:00:00.000Z';
const TODAY = '2026-11-30';
const t = (o: Partial<PlanTask> & { id: string }): PlanTask => ({
  title: o.id, course_id: null, priority: 2, due_at: null, due_local: null, remaining: 60, unscheduled: 60, ...o,
});

describe('suggestToday', () => {
  it('puts overdue first, then the highest needed pace; skips fully planned or unestimated work', () => {
    const s = suggestToday([
      t({ id: 'later', due_at: '2026-12-10T20:00:00Z', due_local: '2026-12-10', unscheduled: 300 }), // 11 days → ~27/day
      t({ id: 'soon', due_at: '2026-12-01T20:00:00Z', due_local: '2026-12-01', unscheduled: 120 }),  // 2 days → 60/day
      t({ id: 'late', due_at: '2026-11-29T20:00:00Z', due_local: '2026-11-29', unscheduled: 30 }),
      t({ id: 'planned', due_at: '2026-12-01T20:00:00Z', due_local: '2026-12-01', unscheduled: 0 }),
      t({ id: 'unknown', remaining: null, unscheduled: null }),
      t({ id: 'free' }),
    ], NOW, TODAY);
    expect(s.map((x) => x.task_id)).toEqual(['late', 'soon', 'later', 'free']);
    expect(s[0]).toMatchObject({ reason: 'overdue', minutes: 30, days_left: 0 });
    expect(s[1]).toMatchObject({ reason: 'deadline', per_day: 60, days_left: 2, minutes: 60 });
    expect(s[2]).toMatchObject({ per_day: 27, minutes: 30 }); // per-day rounded up to 5, at least 25
  });
  it('a deadline needing real daily time outranks undated work; priority orders undated work', () => {
    const s = suggestToday([
      t({ id: 'p4', priority: 4 }), t({ id: 'p1', priority: 1 }),
      t({ id: 'due', due_at: '2026-12-20T20:00:00Z', due_local: '2026-12-20', unscheduled: 200 }),
    ], NOW, TODAY);
    expect(s.map((x) => x.task_id)).toEqual(['due', 'p1', 'p4']);
    expect(s[1]!.reason).toBe('priority');
    // A tiny need (10 min over ~3 weeks) is overtaken by an urgent undated task.
    const small = suggestToday([t({ id: 'p1', priority: 1 }),
      t({ id: 'tiny', due_at: '2026-12-20T20:00:00Z', due_local: '2026-12-20', unscheduled: 10 })], NOW, TODAY);
    expect(small.map((x) => x.task_id)).toEqual(['p1', 'tiny']);
  });
});

it('requiredDailyPace: remaining / days left, overdue counted fully today', () => {
  expect(requiredDailyPace([
    t({ id: 'a', due_at: '2026-12-01T20:00:00Z', due_local: '2026-12-01', remaining: 120 }), // 2 days → 60
    t({ id: 'b', due_at: '2026-11-29T20:00:00Z', due_local: '2026-11-29', remaining: 45 }),  // overdue → 45
    t({ id: 'c', remaining: 600 }),                                                         // no deadline → 0
  ], NOW, TODAY)).toBe(105);
});

it('courseBalance flags a course with open work and no study either side of today', () => {
  const b = courseBalance([
    { ...t({ id: 'x', course_id: 'bio', remaining: 90 }), open: true },
    { ...t({ id: 'y', course_id: 'math', remaining: 60, due_at: '2026-12-02T10:00:00Z' }), open: true },
  ], [
    { course_id: 'math', start_at: '2026-11-29T10:00:00Z', end_at: '2026-11-29T11:00:00Z', status: 'done', actual_minutes: 50 },
    { course_id: 'math', start_at: '2026-12-01T10:00:00Z', end_at: '2026-12-01T10:30:00Z', status: 'planned', actual_minutes: null },
  ], NOW);
  const bio = b.find((x) => x.course_id === 'bio')!;
  const math = b.find((x) => x.course_id === 'math')!;
  expect(bio).toMatchObject({ neglected: true, remaining_minutes: 90 });
  expect(math).toMatchObject({ neglected: false, done_last_7d_minutes: 50, planned_next_7d_minutes: 30, due_next_7d_minutes: 60 });
});

it('iCalendar text is escaped and folded at 75 octets without splitting characters', () => {
  expect(icsText('a,b;c\\d\ne')).toBe('a\\,b\;c\\\\d\\ne');
  const line = `SUMMARY:${'קורס '.repeat(30)}`; // 2-byte Hebrew letters
  const folded = icsFold(line).split('\r\n ');
  expect(folded.every((p) => new TextEncoder().encode(p).length <= 75)).toBe(true);
  expect(folded.join('')).toBe(line);
});

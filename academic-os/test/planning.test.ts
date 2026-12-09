import { describe, expect, it } from 'vitest';
import { courseBalance, requiredDailyPace, suggestToday, type PlanTask } from '../src/domain/planning';
import { icsFold, icsText } from '../src/repo/export';

// Today is Mon 30 Nov 2026. Deadlines are local dates; "2 days left" for due Dec 1.
const NOW = '2026-11-30T08:00:00.000Z';
const TODAY = '2026-11-30';
const t = (o: Partial<PlanTask> & { id: string }): PlanTask => ({
  title: o.id, course_id: null, priority: 2, due_at: null, due_local: null, remaining: 60, unscheduled: 60, ...o,
});
const due = (local: string, time = '20:00') => ({ due_at: `${local}T${time}:00Z`, due_local: local });

describe('suggestToday: ordered rules, capped by the daily budget', () => {
  it('ranks overdue, then deadline work by daily need, then undated work; minutes follow each rule', () => {
    const r = suggestToday([
      t({ id: 'late', ...due('2026-11-29'), unscheduled: 30 }),     // overdue
      t({ id: 'soon', ...due('2026-12-01'), unscheduled: 120 }),    // 2 days left → needs 60/day
      t({ id: 'later', ...due('2026-12-10'), unscheduled: 300 }),   // 11 days left → needs 28/day
      t({ id: 'undated', unscheduled: 60 }),
    ], NOW, TODAY, { budgetMinutes: 1000 });
    expect(r.items.map((x) => x.task_id)).toEqual(['late', 'soon', 'later', 'undated']);
    expect(r.items.map((x) => x.minutes)).toEqual([30, 60, 30, 45]);
    expect(r.items.map((x) => x.reason)).toEqual(['overdue', 'deadline', 'deadline', 'no_deadline']);
    expect(r.items[1]).toMatchObject({ per_day: 60, days_left: 2 });
    expect(r.allocated).toBe(165);
  });

  it('a student with 60 minutes available gets the overdue item, then the rest of the budget', () => {
    const r = suggestToday([
      t({ id: 'late', ...due('2026-11-29'), unscheduled: 30 }),
      t({ id: 'soon', ...due('2026-12-01'), unscheduled: 120 }),
    ], NOW, TODAY, { budgetMinutes: 60 });
    expect(r.items).toEqual([expect.objectContaining({ task_id: 'late', minutes: 30 }), expect.objectContaining({ task_id: 'soon', minutes: 30 })]);
    expect(r.allocated).toBe(60);
  });

  it('never suggests more than the budget; zero or sub-5-minute budget suggests nothing', () => {
    const tasks = [t({ id: 'a', unscheduled: 200 })];
    expect(suggestToday(tasks, NOW, TODAY, { budgetMinutes: 0 })).toEqual({ items: [], allocated: 0 });
    expect(suggestToday(tasks, NOW, TODAY, { budgetMinutes: 3 }).items).toEqual([]);
    const r = suggestToday(tasks, NOW, TODAY, { budgetMinutes: 20 });
    expect(r.items.map((x) => x.minutes)).toEqual([20]);
    expect(r.allocated).toBe(20);
  });

  it('deadline work ranks by the daily amount it needs, not by how soon it is due', () => {
    // X: due in 2 days but only 20 min left → 10/day. Y: due in 21 days, 400 min → 20/day.
    const r = suggestToday([
      t({ id: 'X', ...due('2026-12-02'), unscheduled: 20 }),
      t({ id: 'Y', ...due('2026-12-20'), unscheduled: 400 }),
    ], NOW, TODAY, { budgetMinutes: 1000 });
    expect(r.items.map((x) => x.task_id)).toEqual(['Y', 'X']);
    expect(r.items[0]).toMatchObject({ per_day: 20, minutes: 25 });
  });

  it('priority beats course balance; among equal priority the least-studied course comes first', () => {
    const tasks = [
      t({ id: 'A', course_id: 'math', priority: 2 }),
      t({ id: 'B', course_id: 'bio', priority: 2 }),
      t({ id: 'C', course_id: 'math', priority: 1 }),
    ];
    const studied = new Map<string | null, number>([['math', 90], ['bio', 0]]);
    expect(suggestToday(tasks, NOW, TODAY, { budgetMinutes: 1000, courseStudied7d: studied }).items.map((x) => x.task_id))
      .toEqual(['C', 'B', 'A']);
  });

  it('skips planned-only work and tasks without an estimate; is order-independent; respects limit', () => {
    const tasks = [
      t({ id: 'planned', unscheduled: 0 }),
      t({ id: 'unknown', remaining: null, unscheduled: null }),
      t({ id: 'p1', priority: 1 }), t({ id: 'p2' }), t({ id: 'p3' }), t({ id: 'p4' }), t({ id: 'p5' }), t({ id: 'p6' }),
    ];
    const a = suggestToday(tasks, NOW, TODAY, { budgetMinutes: 1000 });
    const b = suggestToday([...tasks].reverse(), NOW, TODAY, { budgetMinutes: 1000 });
    expect(a).toEqual(b);
    expect(a.items).toHaveLength(5);
    expect(a.items[0]!.task_id).toBe('p1');
    expect(a.items.some((x) => x.task_id === 'planned' || x.task_id === 'unknown')).toBe(false);
  });
});

it('requiredDailyPace: remaining / days left, overdue counted fully today', () => {
  expect(requiredDailyPace([
    t({ id: 'a', ...due('2026-12-01'), remaining: 120 }), // 2 days → 60
    t({ id: 'b', ...due('2026-11-29'), remaining: 45 }),  // overdue → 45
    t({ id: 'c', remaining: 600 }),                       // no deadline → 0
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
  const line = `SUMMARY:${'קורס '.repeat(30)}`;
  const folded = icsFold(line).split('\r\n ');
  expect(folded.every((p) => new TextEncoder().encode(p).length <= 75)).toBe(true);
  expect(folded.join('')).toBe(line);
});

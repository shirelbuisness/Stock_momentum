import { addDays, daysBetween, weekday } from './time';
import type { RecurrenceRule } from './types';

export type RuleShape = Pick<RecurrenceRule, 'freq' | 'interval' | 'by_weekday' | 'start_date' | 'until_date'>;

/** Hard cap so a malformed rule can never generate an unbounded number of rows. */
export const MAX_OCCURRENCES_PER_PASS = 400;

export function parseWeekdays(byWeekday: string | null, fallback: number): number[] {
  if (!byWeekday) return [fallback];
  const days = [...new Set(byWeekday.split(',').map((s) => Number(s.trim())))]
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    .sort((a, b) => a - b);
  return days.length ? days : [fallback];
}

/**
 * Local dates on which a rule occurs, within [from, through] (inclusive).
 * Weekly rules count weeks from the Sunday of the start date's week, so
 * "every 2 weeks on Mon+Wed" stays aligned no matter which day the rule starts.
 */
export function occurrenceDates(rule: RuleShape, from: string, through: string): string[] {
  const first = from > rule.start_date ? from : rule.start_date;
  const last = rule.until_date && rule.until_date < through ? rule.until_date : through;
  if (first > last) return [];

  const out: string[] = [];
  if (rule.freq === 'daily') {
    // Advance to the first date on the interval grid.
    const offset = daysBetween(rule.start_date, first);
    let d = addDays(first, (rule.interval - (offset % rule.interval)) % rule.interval);
    while (d <= last && out.length < MAX_OCCURRENCES_PER_PASS) {
      out.push(d);
      d = addDays(d, rule.interval);
    }
    return out;
  }

  const days = new Set(parseWeekdays(rule.by_weekday, weekday(rule.start_date)));
  const anchorSunday = addDays(rule.start_date, -weekday(rule.start_date));
  for (let d = first; d <= last && out.length < MAX_OCCURRENCES_PER_PASS; d = addDays(d, 1)) {
    const week = Math.floor(daysBetween(anchorSunday, d) / 7);
    if (week % rule.interval === 0 && days.has(weekday(d))) out.push(d);
  }
  return out;
}

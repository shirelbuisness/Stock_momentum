import type { TaskType } from '../domain/types';
import { parseIcs, type IcsEvent } from './ical';
import type { ExternalItem, SourceAdapter, SourceSnapshot } from './types';

/**
 * Moodle calendar-export adapter.
 *
 * STATUS: NOT VERIFIED AGAINST REAL TAU DATA. On 2026-11-30 we verified only that
 * https://moodle.tau.ac.il/2026/calendar/export_execute.php exists and rejects a bad
 * token ("Invalid authentication"). The mapping below follows Moodle's documented export
 * format (UID = "<eventid>@<host>", CATEGORIES = course short name) and must be checked
 * with scripts/probe-moodle-ical.mjs before the cron job is enabled.
 *
 * The export URL embeds a per-user authtoken. It is a secret: Worker secret only,
 * never in the database, logs, errors or the frontend.
 */

/** Best-effort type from the event title. Moodle's iCal export carries no module type. */
export function guessType(summary: string): TaskType {
  const s = summary.toLowerCase();
  if (/quiz|בוחן|מבדק/.test(s)) return 'quiz';
  if (/exam|מבחן|בחינה/.test(s)) return 'exam_prep';
  if (/assignment|is due|submission|להגשה|הגשה|מטלה|תרגיל/.test(s)) return 'assignment';
  if (/lecture|הרצאה/.test(s)) return 'lecture';
  return 'other';
}

export function eventToItem(e: IcsEvent): ExternalItem | null {
  const id = e.uid.split('@')[0]?.trim();
  if (!id || !e.summary) return null;
  const shortname = e.categories[0] ?? null;
  return {
    externalId: id,
    title: e.summary,
    type: guessType(e.summary),
    // Moodle puts the deadline in DTSTART (duration 0 for due dates).
    dueAt: e.start,
    url: e.url && /^https:\/\//.test(e.url) ? e.url : null,
    description: e.description ? e.description.slice(0, 5000) : null,
    course: shortname ? { externalId: shortname, name: shortname, code: null } : null,
  };
}

/** Only items due in this window are expected in every "recent and upcoming" export. */
const MISSING_WINDOW_DAYS = 14;

export class MoodleIcalAdapter implements SourceAdapter {
  constructor(
    readonly source: string,
    private readonly exportUrl: string,
    private readonly tz: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async fetchSnapshot(now: Date): Promise<SourceSnapshot> {
    let res: Response;
    try {
      res = await this.fetchFn(this.exportUrl, { headers: { accept: 'text/calendar' }, redirect: 'manual' });
    } catch {
      // Do not include the URL or the underlying error text: they could contain the token.
      throw new Error('calendar export: network error');
    }
    if (res.status !== 200) throw new Error(`calendar export: HTTP ${res.status}`);
    const text = await res.text();
    if (!text.includes('BEGIN:VCALENDAR')) {
      throw new Error(`calendar export: not an iCalendar response (${text.slice(0, 60).replace(/[^\w ]/g, ' ')})`);
    }
    const items = parseIcs(text, this.tz).map(eventToItem).filter((x): x is ExternalItem => x !== null);
    const from = new Date(now.getTime() + 86_400_000).toISOString();
    const to = new Date(now.getTime() + MISSING_WINDOW_DAYS * 86_400_000).toISOString();
    return { source: this.source, items, window: { from, to } };
  }
}

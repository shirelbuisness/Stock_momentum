import { endOfLocalDay, zonedToUtc } from '../domain/time';

/** Minimal RFC 5545 reader: VEVENTs with their properties. No recurrence expansion. */
export interface IcsEvent {
  uid: string;
  summary: string;
  description: string | null;
  start: string | null; // UTC ISO; null when absent or not a real date
  end: string | null;
  categories: string[];
  url: string | null;
  lastModified: string | null;
  cancelled: boolean;
}

interface Prop { name: string; params: Record<string, string>; value: string }

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter(Boolean);
}

function parseLine(line: string): Prop | null {
  // The value starts at the first ':' that is not inside a quoted parameter value.
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ':' && !inQuote) { colon = i; break; }
  }
  if (colon < 0) return null;
  const [rawName, ...rawParams] = line.slice(0, colon).split(';');
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: rawName!.toUpperCase(), params, value: line.slice(colon + 1) };
}

export function unescapeText(v: string): string {
  return v.replace(/\\([nN,;\\])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** False for impossible values such as month 13, which Date.UTC would silently roll over. */
function isRealTime(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): boolean {
  const x = new Date(Date.UTC(y, mo - 1, d, h, mi));
  return x.getUTCFullYear() === y && x.getUTCMonth() === mo - 1 && x.getUTCDate() === d
    && x.getUTCHours() === h && x.getUTCMinutes() === mi && s <= 60; // 60 = leap second
}

/** Parses DATE / DATE-TIME (UTC, floating or TZID) to a UTC ISO instant. Date-only → end of that local day. */
export function parseIcsDate(p: Prop, defaultTz: string): string | null {
  const v = p.value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dateOnly || p.params.VALUE === 'DATE') {
    if (!dateOnly || !isRealTime(+dateOnly[1]!, +dateOnly[2]!, +dateOnly[3]!)) return null;
    return endOfLocalDay(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`, defaultTz);
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (!isRealTime(+y!, +mo!, +d!, +h!, +mi!, +s!)) return null;
  if (z) return new Date(Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!)).toISOString();
  let tz = p.params.TZID ?? defaultTz;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = defaultTz; }
  return zonedToUtc(`${y}-${mo}-${d}`, `${h}:${mi}`, tz);
}

export function parseIcs(text: string, defaultTz: string): IcsEvent[] {
  const events: IcsEvent[] = [];
  let cur: Prop[] | null = null;
  let nested = 0; // inside a component of the event, such as VALARM: its properties are not the event's
  for (const line of unfold(text)) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT') { cur = []; nested = 0; continue; }
    if (p.name === 'END' && p.value.toUpperCase() === 'VEVENT') {
      if (cur) {
        const get = (n: string) => cur!.find((x) => x.name === n);
        const uid = get('UID')?.value.trim();
        if (uid) {
          const dt = (n: string) => { const x = get(n); return x ? parseIcsDate(x, defaultTz) : null; };
          events.push({
            uid,
            summary: unescapeText(get('SUMMARY')?.value ?? '').trim(),
            description: get('DESCRIPTION') ? unescapeText(get('DESCRIPTION')!.value).trim() || null : null,
            start: dt('DTSTART'),
            end: dt('DTEND'),
            categories: cur.filter((x) => x.name === 'CATEGORIES')
              .flatMap((x) => x.value.split(/(?<!\\),/).map((c) => unescapeText(c).trim())).filter(Boolean),
            url: get('URL')?.value.trim() || null,
            lastModified: dt('LAST-MODIFIED'),
            cancelled: get('STATUS')?.value.trim().toUpperCase() === 'CANCELLED',
          });
        }
      }
      cur = null;
      continue;
    }
    if (cur && p.name === 'BEGIN') { nested += 1; continue; }
    if (cur && p.name === 'END') { nested = Math.max(0, nested - 1); continue; }
    if (!nested) cur?.push(p);
  }
  return events;
}

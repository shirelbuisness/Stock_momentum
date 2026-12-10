/**
 * What we read from Moodle once signed in. Uses the same AJAX endpoint Moodle's own pages
 * use (lib/ajax/service.php with the session key), so it works even where the Moodle app
 * web service is switched off. Files come from each course's "Resources" page and folders.
 */
import { FeedError } from '../sync/url-policy';
import { attrs, decodeEntities, MOODLE_LIMITS, readText, textOf } from './http';
import type { MoodleSession } from './login';

export interface MoodleCourse { id: number; fullname: string; shortname: string }
export interface MoodleEvent {
  id: number; name: string; modulename: string | null; timesort: number; url: string | null;
  course: { id: number } | null; description: string | null;
}
export interface MoodleFile {
  /** Stable per file: resource:<cmid> or folder:<cmid>:<path>. */
  externalId: string;
  courseId: number;
  name: string;
  folder: string | null;
  /** Where to fetch the file: a pluginfile.php URL, or the resource page that redirects to it. */
  url: string;
  /** Changes when the file is replaced; null until known (resources tell it on the first hop). */
  revision: string | null;
}

export async function ajax<T>(s: MoodleSession, method: string, args: unknown): Promise<T> {
  const u = new URL('lib/ajax/service.php', s.site);
  u.searchParams.set('sesskey', s.sesskey);
  u.searchParams.set('info', method);
  const { res } = await s.browser.follow(u, {
    method: 'POST', body: JSON.stringify([{ index: 0, methodname: method, args }]),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
  });
  let body: any;
  try { body = JSON.parse(await readText(res, MOODLE_LIMITS.maxHtmlBytes)); } catch { throw new FeedError('moodle_unexpected_page'); }
  const r = Array.isArray(body) ? body[0] : body;
  if (!r || r.error) {
    const code = r?.exception?.errorcode ?? r?.errorcode;
    if (code === 'servicerequireslogin' || code === 'invalidsesskey') throw new FeedError('moodle_login_failed');
    throw new FeedError('moodle_unexpected_page');
  }
  return r.data as T;
}

export async function listCourses(s: MoodleSession): Promise<MoodleCourse[]> {
  const out = new Map<number, MoodleCourse>();
  // "inprogress" is this semester; "future" catches courses that start soon.
  for (const classification of ['inprogress', 'future']) {
    const d = await ajax<{ courses: any[] }>(s, 'core_course_get_enrolled_courses_by_timeline_classification',
      { offset: 0, limit: 0, classification, sort: 'fullname' });
    for (const c of d.courses ?? []) {
      if (typeof c.id !== 'number') continue;
      out.set(c.id, { id: c.id, fullname: String(c.fullname ?? c.shortname ?? c.id).slice(0, 200), shortname: String(c.shortname ?? '').slice(0, 100) });
    }
  }
  return [...out.values()];
}

/** Upcoming deadlines (assignments due, quizzes closing, …) from Moodle's timeline. */
export async function listEvents(s: MoodleSession, fromSec: number, toSec: number): Promise<MoodleEvent[]> {
  const out: MoodleEvent[] = [];
  let after: number | undefined;
  for (let page = 0; page < 6; page++) {
    const d = await ajax<{ events: any[]; lastid?: number }>(s, 'core_calendar_get_action_events_by_timesort',
      { timesortfrom: fromSec, timesortto: toSec, limitnum: 50, ...(after ? { aftereventid: after } : {}) });
    const evs = d.events ?? [];
    for (const e of evs) {
      if (typeof e.id !== 'number' || typeof e.timesort !== 'number') continue;
      out.push({
        id: e.id, name: String(e.activityname || e.name || '').slice(0, 300), modulename: e.modulename ?? null,
        timesort: e.timesort, url: typeof e.url === 'string' ? e.url : null,
        course: e.course && typeof e.course.id === 'number' ? { id: e.course.id } : null,
        description: typeof e.description === 'string' ? textOf(e.description).slice(0, 2000) : null,
      });
    }
    if (evs.length < 50) break;
    after = evs[evs.length - 1].id;
  }
  return out;
}

const LINK_RE = /<a\b[^>]*href="([^"]*\/mod\/(resource|folder)\/view\.php\?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/** The files of one course: every File resource, and every file inside a Folder. */
export async function listCourseFiles(s: MoodleSession, courseId: number): Promise<MoodleFile[]> {
  const page = await s.browser.page(new URL(`course/resources.php?id=${courseId}`, s.site));
  if (page.status !== 200) throw new FeedError('moodle_unexpected_page');
  const seen = new Set<string>();
  const out: MoodleFile[] = [];
  let m: RegExpExecArray | null;
  const links: { kind: string; cmid: string; name: string; href: string }[] = [];
  while ((m = LINK_RE.exec(page.html))) {
    const key = `${m[2]}:${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ kind: m[2]!, cmid: m[3]!, name: textOf(m[4]!).slice(0, 200), href: decodeEntities(m[1]!) });
  }
  for (const l of links) {
    if (l.kind === 'resource') {
      out.push({ externalId: `resource:${l.cmid}`, courseId, name: l.name || `file ${l.cmid}`, folder: null,
        url: new URL(`mod/resource/view.php?id=${l.cmid}&redirect=1`, s.site).toString(), revision: null });
      continue;
    }
    const f = await s.browser.page(new URL(`mod/folder/view.php?id=${l.cmid}`, s.site));
    for (const a of f.html.match(/<a\b[^>]*href="[^"]*\/pluginfile\.php\/[^"]*"[^>]*>/gi) ?? []) {
      const href = attrs(a).href!;
      const p = pluginfileParts(href);
      if (!p || p.area !== 'mod_folder') continue;
      const id = `folder:${l.cmid}:${p.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ externalId: id, courseId, name: p.filename, folder: l.name, url: new URL(href, s.site).toString(), revision: p.revision });
    }
  }
  return out;
}

/** /pluginfile.php/<context>/<component>/<area>/<revision>/<path…>/<filename> */
export function pluginfileParts(href: string): { area: string; revision: string; path: string; filename: string } | null {
  let u: URL;
  try { u = new URL(href, 'https://x.invalid/'); } catch { return null; }
  const m = /\/pluginfile\.php\/\d+\/([a-z_]+)\/content\/(\d+)\/(.+)$/.exec(u.pathname);
  if (!m) return null;
  const path = decodeURIComponent(m[3]!);
  return { area: m[1]!, revision: m[2]!, path, filename: path.split('/').pop()! };
}

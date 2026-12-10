/**
 * One Moodle sync for one user: sign in, import courses and deadlines through the shared
 * merge engine, then bring new or changed course files to the app and/or Google Drive.
 * Never throws; failures are stored as fixed codes.
 */
import { newId, type Db } from '../db';
import { ensureFolder, uploadFile, type GoogleConfig } from '../drive/google';
import type { TaskType } from '../domain/types';
import { driveSession, type DriveSession } from '../repo/drive';
import { openPassword, type MoodleAccountRow } from '../repo/moodle-account';
import { runSync } from '../sync/merge';
import { guessType } from '../sync/moodle-ical';
import type { KeyRing } from '../sync/secrets';
import type { ExternalItem, SourceSnapshot } from '../sync/types';
import { FeedError, safeErrorCode } from '../sync/url-policy';
import { listCourseFiles, listCourses, listEvents, pluginfileParts, type MoodleCourse, type MoodleFile } from './api';
import { MoodleBrowser, readText } from './http';
import { moodleLogin, type MoodleSession } from './login';

/** The subset of an R2 bucket the app uses. */
export interface FileStore {
  put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string; contentDisposition?: string } }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; size: number; httpMetadata?: { contentType?: string } } | null>;
  delete(key: string): Promise<void>;
}

export interface MoodleConfig {
  /** MOODLE_ALLOWED_HOSTS: the Moodle site and its login (identity provider) hosts. */
  allowedHosts: string[];
  fetchFn?: typeof fetch;
  files: FileStore | null;
  google: GoogleConfig | null;
  /** MOODLE_DEFAULT_SITE: pre-filled in Settings (e.g. this year's site of the university). */
  defaultSite?: string | null;
}

export const FILE_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  /** Per run, so one sync stays within the Workers time and request budget; the rest follow next run. */
  maxDownloads: 15,
  maxRunBytes: 120 * 1024 * 1024,
  maxResolves: 80,
} as const;

const LEASE_MS = 10 * 60_000;
export const MOODLE_MANUAL_COOLDOWN_MS = 5 * 60_000;
export const sourceFor = (accountId: string) => `moodle:${accountId}`;

const MODULE_TYPES: Record<string, TaskType> = { assign: 'assignment', quiz: 'quiz', workshop: 'assignment', lesson: 'study', forum: 'other' };

export function eventItem(e: { id: number; name: string; modulename: string | null; timesort: number; url: string | null; description: string | null; course: { id: number } | null },
  courses: Map<number, MoodleCourse>): ExternalItem {
  const guessed = guessType(e.name);
  const type = guessed === 'exam_prep' ? 'exam_prep' : (e.modulename && MODULE_TYPES[e.modulename]) || guessed;
  const c = e.course ? courses.get(e.course.id) : undefined;
  return {
    externalId: `event:${e.id}`, title: e.name || 'Moodle item', type,
    dueAt: new Date(e.timesort * 1000).toISOString(), url: e.url, description: e.description,
    course: c ? { externalId: String(c.id), name: c.fullname, code: c.shortname || null } : null,
  };
}

export interface MoodleSyncResult { ok: boolean; error?: string; files?: { downloaded: number; pending: number } }

export async function syncMoodleAccount(
  db: Db, ring: KeyRing | null, row: MoodleAccountRow, now: Date, cfg: MoodleConfig, opts: { manual?: boolean } = {},
): Promise<MoodleSyncResult> {
  if (opts.manual && row.last_synced_at && now.getTime() - Date.parse(row.last_synced_at) < MOODLE_MANUAL_COOLDOWN_MS) {
    return { ok: false, error: 'sync_too_soon' };
  }
  const nowIso = now.toISOString();
  const got = await db.prepare(
    `UPDATE moodle_accounts SET sync_lease_until = ? WHERE id = ? AND user_id = ? AND (sync_lease_until IS NULL OR sync_lease_until < ?)`,
  ).bind(new Date(now.getTime() + LEASE_MS).toISOString(), row.id, row.user_id, nowIso).run();
  if (!got.meta.changes) return { ok: false, error: 'sync_in_progress' };

  let result: MoodleSyncResult = { ok: false, error: 'import_failed' };
  try {
    const password = await openPassword(ring, row);
    let session: MoodleSession | null = null;
    let courses: MoodleCourse[] = [];
    const adapter = {
      source: sourceFor(row.id),
      async fetchSnapshot(): Promise<SourceSnapshot> {
        session = await moodleLogin(new URL(row.site_url), row.username, password, new MoodleBrowser(cfg.allowedHosts, cfg.fetchFn));
        courses = await listCourses(session);
        const byId = new Map(courses.map((c) => [c.id, c]));
        const from = Math.floor(now.getTime() / 1000) - 14 * 86_400;
        const events = await listEvents(session, from, from + 214 * 86_400);
        return {
          source: sourceFor(row.id),
          items: events.map((e) => eventItem(e, byId)),
          // Moodle's timeline drops items once they are submitted, so absence means "done or
          // removed", not "deleted": never mark anything missing.
          window: null,
          courses: courses.map((c) => ({ externalId: String(c.id), name: c.fullname, code: c.shortname || null })),
        };
      },
    };
    const r = await runSync(db, row.user_id, adapter, now);
    if (!r.ok) {
      result = { ok: false, error: r.error };
    } else {
      result = { ok: true };
      if (row.files_to !== 'none' && session) {
        result.files = await syncFiles(db, ring, cfg, row, session, courses, nowIso);
      }
    }
  } catch (e) {
    result = { ok: false, error: safeErrorCode(e) };
  } finally {
    await db.prepare(
      `UPDATE moodle_accounts SET sync_lease_until = NULL, last_synced_at = ?, last_status = ?, last_error = ? WHERE id = ? AND user_id = ?`,
    ).bind(nowIso, result.ok ? 'ok' : 'error', result.error ?? null, row.id, row.user_id).run();
  }
  return result;
}

interface FileRow { id: string; external_id: string; revision: string; status: string; storage_key: string | null; drive_file_id: string | null; course_id: string | null }

/** Where the file is: resolve a resource's redirect to its pluginfile URL (and revision) without downloading it. */
async function resolve(s: MoodleSession, f: MoodleFile): Promise<MoodleFile | null> {
  if (f.revision) return f;
  const res = await s.browser.raw(new URL(f.url));
  const loc = res.headers.get('location');
  let href: string | null = null;
  if (res.status >= 300 && res.status < 400 && loc) {
    await res.body?.cancel().catch(() => undefined);
    href = new URL(loc, f.url).toString();
  } else if (res.status === 200) {
    // "Embed" or "in frame" display: the page links to the file instead of redirecting.
    const html = await readText(res, 3 * 1024 * 1024);
    const m = /(?:href|src|data)="([^"]*\/pluginfile\.php\/[^"]*\/mod_resource\/content\/[^"]*)"/i.exec(html);
    href = m ? new URL(m[1]!.replace(/&amp;/g, '&'), f.url).toString() : null;
  } else {
    await res.body?.cancel().catch(() => undefined);
  }
  const p = href ? pluginfileParts(href) : null;
  return p ? { ...f, url: href!, revision: p.revision, name: p.filename } : null;
}

function filenameFrom(res: Response, fallback: string): string {
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
  if (star) { try { return decodeURIComponent(star[1]!.trim()); } catch { /* fall through */ } }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
  return (plain?.[1]?.trim() || fallback).replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200);
}

async function download(s: MoodleSession, url: string): Promise<{ bytes: Uint8Array; mime: string; name: string | null } | 'too_large'> {
  const u = new URL(url);
  u.searchParams.set('forcedownload', '1');
  const { res } = await s.browser.follow(u);
  if (res.status !== 200) { await res.body?.cancel().catch(() => undefined); throw new FeedError('feed_http_status'); }
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > FILE_LIMITS.maxFileBytes) { await res.body?.cancel().catch(() => undefined); return 'too_large'; }
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    total += c.value.byteLength;
    if (total > FILE_LIMITS.maxFileBytes) { await reader.cancel().catch(() => undefined); return 'too_large'; }
    parts.push(c.value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { bytes.set(p, off); off += p.byteLength; }
  return { bytes, mime: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim(), name: filenameFrom(res, '') || null };
}

async function syncFiles(
  db: Db, ring: KeyRing | null, cfg: MoodleConfig, row: MoodleAccountRow, s: MoodleSession, courses: MoodleCourse[], now: string,
): Promise<{ downloaded: number; pending: number }> {
  const userId = row.user_id;
  const toApp = (row.files_to === 'app' || row.files_to === 'both') && !!cfg.files;
  const wantDrive = row.files_to === 'drive' || row.files_to === 'both';
  const drive: DriveSession | null = wantDrive ? await driveSession(db, cfg.google, ring, userId) : null;
  if (!toApp && !drive) return { downloaded: 0, pending: 0 };

  const courseLinks = (await db.prepare(
    `SELECT l.external_id, l.entity_id, c.name FROM external_links l LEFT JOIN courses c ON c.id = l.entity_id AND c.user_id = l.user_id
     WHERE l.user_id = ? AND l.source = ? AND l.entity_type = 'course'`,
  ).bind(userId, sourceFor(row.id)).all<{ external_id: string; entity_id: string; name: string | null }>()).results;
  const courseOf = new Map(courseLinks.map((l) => [l.external_id.replace(/^course:/, ''), l]));
  const existing = new Map((await db.prepare('SELECT id, external_id, revision, status, storage_key, drive_file_id, course_id FROM course_files WHERE user_id = ?')
    .bind(userId).all<FileRow>()).results.map((r) => [r.external_id, r]));

  let resolves = 0;
  let downloaded = 0;
  let bytes = 0;
  let pending = 0;
  for (const c of courses) {
    let files: MoodleFile[];
    try { files = await listCourseFiles(s, c.id); } catch { continue; }
    const link = courseOf.get(String(c.id));
    for (const raw of files) {
      const prev = existing.get(raw.externalId);
      // Resources need one request to learn their revision; budgeted per run.
      if (!raw.revision && resolves >= FILE_LIMITS.maxResolves) { pending += 1; continue; }
      if (!raw.revision) resolves += 1;
      let f: MoodleFile | null;
      try { f = await resolve(s, raw); } catch { pending += 1; continue; }
      if (!f) continue;
      const needApp = toApp && (!prev?.storage_key || prev.revision !== f.revision);
      const needDrive = !!drive && (!prev?.drive_file_id || prev.revision !== f.revision);
      if (prev && prev.revision === f.revision && (prev.status === 'too_large' || (!needApp && !needDrive))) continue;
      if (downloaded >= FILE_LIMITS.maxDownloads || bytes >= FILE_LIMITS.maxRunBytes) { pending += 1; continue; }

      const id = prev?.id ?? newId();
      if (!prev) {
        await db.prepare(
          `INSERT INTO course_files (id, user_id, external_id, course_id, name, folder, revision, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '', 'pending', ?, ?)`,
        ).bind(id, userId, f.externalId, link?.entity_id ?? null, f.name, f.folder, now, now).run();
      }
      let got: Awaited<ReturnType<typeof download>>;
      try { got = await download(s, f.url); } catch {
        await db.prepare("UPDATE course_files SET status = 'error', updated_at = ? WHERE id = ?").bind(now, id).run();
        continue;
      }
      if (got === 'too_large') {
        await db.prepare("UPDATE course_files SET status = 'too_large', revision = ?, name = ?, updated_at = ? WHERE id = ?").bind(f.revision, f.name, now, id).run();
        continue;
      }
      downloaded += 1;
      bytes += got.bytes.byteLength;
      const name = got.name || f.name;
      let storageKey = prev?.storage_key ?? null;
      let driveId = prev?.drive_file_id ?? null;
      let ok = true;
      if (toApp) {
        storageKey = `files/${userId}/${id}`;
        await cfg.files!.put(storageKey, got.bytes, { httpMetadata: { contentType: got.mime } });
      }
      if (drive) {
        try {
          if (!drive.folders.root) drive.folders.root = await ensureFolder(cfg.google!, drive.token, 'Academic OS', null);
          const courseKey = link?.entity_id ?? 'none';
          if (!drive.folders[courseKey]) {
            drive.folders[courseKey] = await ensureFolder(cfg.google!, drive.token, (link?.name ?? c.fullname).replace(/[\\/]/g, '-'), drive.folders.root);
          }
          driveId = await uploadFile(cfg.google!, drive.token, drive.folders[courseKey]!, name, got.mime, got.bytes, driveId);
          await drive.saveFolders();
        } catch (e) {
          ok = false;
          await drive.fail(e instanceof Error && e.message === 'drive_auth' ? 'drive_auth' : 'drive_failed');
        }
      }
      // The revision is recorded only when every destination has it, so a failed copy is retried.
      await db.prepare(
        `UPDATE course_files SET name = ?, folder = ?, course_id = ?, revision = ?, size = ?, mime = ?, status = ?,
           storage_key = ?, drive_file_id = ?, opened_at = CASE WHEN revision <> ? THEN NULL ELSE opened_at END, updated_at = ? WHERE id = ?`,
      ).bind(name, f.folder, link?.entity_id ?? null, ok ? f.revision : (prev?.revision ?? ''), got.bytes.byteLength, got.mime,
        ok ? 'ready' : 'error', storageKey, driveId, f.revision, now, id).run();
    }
  }
  return { downloaded, pending };
}

/** Cron: every enabled account, least recently synced first. */
export async function syncDueMoodleAccounts(db: Db, ring: KeyRing | null, now: Date, cfg: MoodleConfig, limit = 10) {
  const rows = (await db.prepare(
    'SELECT * FROM moodle_accounts WHERE enabled = 1 ORDER BY last_synced_at IS NOT NULL, last_synced_at LIMIT ?',
  ).bind(limit).all<MoodleAccountRow>()).results;
  const out: MoodleSyncResult[] = [];
  for (const r of rows) out.push(await syncMoodleAccount(db, ring, r, now, cfg));
  return out;
}

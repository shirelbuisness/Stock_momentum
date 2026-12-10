import type { Db } from '../db';
import type { FileStore } from '../moodle/sync';
import { NotFoundError } from './util';

export interface CourseFile {
  id: string; course_id: string | null; course_name: string | null; name: string; folder: string | null; size: number | null;
  mime: string | null; status: 'pending' | 'ready' | 'too_large' | 'error'; in_app: boolean; in_drive: boolean;
  is_new: boolean; updated_at: string;
}

export async function listCourseFiles(db: Db, userId: string): Promise<CourseFile[]> {
  const rows = (await db.prepare(
    `SELECT f.*, c.name AS course_name FROM course_files f LEFT JOIN courses c ON c.id = f.course_id AND c.user_id = f.user_id
     WHERE f.user_id = ? ORDER BY c.name COLLATE NOCASE, f.folder COLLATE NOCASE, f.name COLLATE NOCASE`,
  ).bind(userId).all<any>()).results;
  return rows.map((r) => ({
    id: r.id, course_id: r.course_id, course_name: r.course_name, name: r.name, folder: r.folder, size: r.size, mime: r.mime,
    status: r.status, in_app: !!r.storage_key, in_drive: !!r.drive_file_id, is_new: r.status === 'ready' && !r.opened_at, updated_at: r.updated_at,
  }));
}

/** Streams one of the caller's files from the bucket, as an attachment. */
export async function downloadCourseFile(db: Db, store: FileStore | null, userId: string, id: string, now: string): Promise<Response> {
  const r = await db.prepare('SELECT name, mime, storage_key FROM course_files WHERE id = ? AND user_id = ?')
    .bind(id, userId).first<{ name: string; mime: string | null; storage_key: string | null }>();
  if (!r || !r.storage_key || !store) throw new NotFoundError('file', id);
  const obj = await store.get(r.storage_key);
  if (!obj) throw new NotFoundError('file', id);
  await db.prepare('UPDATE course_files SET opened_at = COALESCE(opened_at, ?) WHERE id = ? AND user_id = ?').bind(now, id, userId).run();
  const ascii = r.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return new Response(obj.body, {
    headers: {
      // Served as a download, never rendered on our origin (the content comes from Moodle).
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.name)}`,
      'content-length': String(obj.size),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  });
}

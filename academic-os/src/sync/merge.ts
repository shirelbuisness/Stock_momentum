import { newId, type Db, type DbStatement } from '../db';
import type { Task } from '../domain/types';
import { buildTask, insertTaskStatement } from '../repo/tasks';
import { FeedError, safeErrorCode } from './url-policy';
import { REMOTE_TASK_FIELDS, type ExternalCourse, type RemoteTaskValues, type SourceAdapter, type SourceSnapshot } from './types';

/**
 * Field ownership and conflict policy (three-way merge per field):
 *   base   = value last received from the source (external_links.remote_json)
 *   local  = current value on the task
 *   remote = value in this snapshot
 *
 *   local == base            → the user has not touched it: take remote.
 *   local != base, == remote → already agree: nothing to do.
 *   local != base, != remote → the user edited it: KEEP local, record a conflict
 *                              {field, local, remote} for the UI to show.
 *
 * User-owned fields (status, priority, estimate, notes, sessions, files) are never written.
 * A task the user deleted stays deleted: its link remains as a tombstone.
 * Items absent from a snapshot are flagged 'missing', never deleted. If every upcoming item
 * vanishes at once, the snapshot is refused instead.
 */
/** An empty snapshot that would flag at least this many items is refused as a fault. */
const EMPTIED_MIN = 3;

export interface SyncResult {
  seen: number;
  created: number;
  updated: number;
  missing: number;
  conflicts: number;
}

interface LinkRow {
  external_id: string;
  entity_id: string;
  remote_json: string;
  remote_status: 'present' | 'missing';
  conflicts_json: string | null;
}

const courseKey = (id: string) => `course:${id}`;
const taskKey = (id: string) => `item:${id}`;

async function loadLinks(db: Db, userId: string, source: string, entityType: 'task' | 'course'): Promise<Map<string, LinkRow>> {
  const rows = (await db.prepare(
    `SELECT external_id, entity_id, remote_json, remote_status, conflicts_json FROM external_links
     WHERE user_id = ? AND source = ? AND entity_type = ?`,
  ).bind(userId, source, entityType).all<LinkRow>()).results;
  return new Map(rows.map((r) => [r.external_id, r]));
}

async function syncCourses(db: Db, userId: string, source: string, courses: ExternalCourse[], now: string): Promise<Map<string, string | null>> {
  const links = await loadLinks(db, userId, source, 'course');
  // One query for all linked courses (no per-item reads: D1 limits queries per invocation).
  const existingRows = (await db.prepare(
    `SELECT c.id, c.name FROM courses c JOIN external_links l ON l.entity_id = c.id
     WHERE l.user_id = ? AND c.user_id = ? AND l.source = ? AND l.entity_type = 'course'`,
  ).bind(userId, userId, source).all<{ id: string; name: string }>()).results;
  const courseById = new Map(existingRows.map((c) => [c.id, c]));
  const map = new Map<string, string | null>();
  const stmts: DbStatement[] = [];
  for (const c of courses) {
    const key = courseKey(c.externalId);
    const link = links.get(key);
    if (!link) {
      const id = newId();
      stmts.push(db.prepare(
        `INSERT INTO courses (id, user_id, name, code, institution, color, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '#4f6bed', 0, ?, ?)`,
      ).bind(id, userId, c.name, c.code ?? null, c.institution ?? null, now, now));
      stmts.push(linkInsert(db, userId, source, key, 'course', id, { name: c.name }, now));
      map.set(c.externalId, id);
      continue;
    }
    const existing = courseById.get(link.entity_id);
    map.set(c.externalId, existing ? existing.id : null); // course deleted by the user: keep tasks course-less
    const base = JSON.parse(link.remote_json) as { name: string };
    if (existing && existing.name === base.name && c.name !== base.name) {
      stmts.push(db.prepare('UPDATE courses SET name = ?, updated_at = ?, version = version + 1 WHERE id = ? AND user_id = ?').bind(c.name, now, existing.id, userId));
    }
    if (base.name !== c.name) {
      stmts.push(db.prepare('UPDATE external_links SET remote_json = ? WHERE user_id = ? AND source = ? AND external_id = ?')
        .bind(JSON.stringify({ name: c.name }), userId, source, key));
    }
  }
  stmts.push(touchSeen(db, userId, source, courses.map((c) => courseKey(c.externalId)), now));
  if (stmts.length) await db.batch(stmts);
  return map;
}

/** One statement that marks every seen external id as seen now. */
function touchSeen(db: Db, userId: string, source: string, keys: string[], now: string): DbStatement {
  return db.prepare(
    `UPDATE external_links SET last_seen_at = ?
     WHERE user_id = ? AND source = ? AND external_id IN (SELECT value FROM json_each(?))`,
  ).bind(now, userId, source, JSON.stringify(keys));
}

function linkInsert(db: Db, userId: string, source: string, key: string, type: 'task' | 'course', entityId: string, remote: unknown, now: string) {
  return db.prepare(
    `INSERT INTO external_links (user_id, source, external_id, entity_type, entity_id, remote_json, remote_status,
       conflicts_json, first_seen_at, last_seen_at, missing_since) VALUES (?, ?, ?, ?, ?, ?, 'present', NULL, ?, ?, NULL)`,
  ).bind(userId, source, key, type, entityId, JSON.stringify(remote), now, now);
}

/** Adapters are untrusted input: only http(s) links reach the UI, and text is bounded. */
function cleanUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString().slice(0, 2048) : null;
  } catch {
    return null;
  }
}

export async function applySnapshot(db: Db, userId: string, snap: SourceSnapshot, now: string): Promise<SyncResult> {
  const result: SyncResult = { seen: 0, created: 0, updated: 0, missing: 0, conflicts: 0 };
  const links = await loadLinks(db, userId, snap.source, 'task');
  const dueInWindow = (l: LinkRow) => {
    const due = (JSON.parse(l.remote_json) as RemoteTaskValues).due_at;
    return !!snap.window && !!due && due >= snap.window.from && due <= snap.window.to;
  };
  if (!snap.items.length && [...links.values()].filter((l) => l.remote_status === 'present' && dueInWindow(l)).length >= EMPTIED_MIN) {
    throw new FeedError('feed_emptied');
  }

  const uniqueCourses = new Map<string, ExternalCourse>();
  for (const it of snap.items) if (it.course) uniqueCourses.set(it.course.externalId, it.course);
  const courseIds = await syncCourses(db, userId, snap.source, [...uniqueCourses.values()], now);

  const linkedTasks = new Map((await db.prepare(
    `SELECT t.* FROM tasks t JOIN external_links l ON l.entity_id = t.id
     WHERE l.user_id = ? AND t.user_id = ? AND l.source = ? AND l.entity_type = 'task'`,
  ).bind(userId, userId, snap.source).all<Task>()).results.map((t) => [t.id, t]));
  const seenKeys = new Set<string>();
  const stmts: DbStatement[] = [];

  for (const it of snap.items) {
    const key = taskKey(it.externalId);
    if (seenKeys.has(key)) continue; // duplicate inside one snapshot
    seenKeys.add(key);
    result.seen += 1;
    const link = links.get(key);
    const base = link ? JSON.parse(link.remote_json) as RemoteTaskValues : null;
    const remote: RemoteTaskValues = {
      title: it.title.slice(0, 300) || '(untitled)', type: it.type, 
      // An unreadable date never erases a deadline that was read before.
      due_at: it.dueAt === undefined ? base?.due_at ?? null : it.dueAt,
      url: cleanUrl(it.url),
      description: it.description ? it.description.slice(0, 10_000) : null,
      course_id: it.course ? courseIds.get(it.course.externalId) ?? null : null,
    };
    if (!link || !base) {
      const t = buildTask({ ...remote, title: remote.title!, type: it.type, source: 'moodle' }, now);
      stmts.push(insertTaskStatement(db, userId, t), linkInsert(db, userId, snap.source, key, 'task', t.id, remote, now));
      result.created += 1;
      continue;
    }
    const task = linkedTasks.get(link.entity_id); // undefined = deleted by the user (tombstone)
    const set: Record<string, string | null> = {};
    const conflicts: { field: string; local: unknown; remote: unknown }[] = [];
    if (task) {
      for (const f of REMOTE_TASK_FIELDS) {
        const local = task[f] ?? null;
        if (local === (base[f] ?? null)) {
          if (local !== remote[f]) set[f] = remote[f];
        } else if (local !== remote[f]) {
          conflicts.push({ field: f, local, remote: remote[f] });
        }
      }
      result.conflicts += conflicts.length ? 1 : 0;
    }
    const cols = Object.keys(set);
    const remoteJson = JSON.stringify(remote);
    const conflictsJson = conflicts.length ? JSON.stringify(conflicts) : null;
    // Write the link only when something changed; last_seen_at is updated in bulk below.
    if (remoteJson !== link.remote_json || conflictsJson !== link.conflicts_json || link.remote_status !== 'present') {
      // When a task update follows, both statements require the version that was read. If the
      // user saved the task during this run, neither applies, and the next run merges again.
      const guard = task && cols.length ? { sql: ' AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND version = ?)', args: [task.id, task.version] } : { sql: '', args: [] };
      stmts.push(db.prepare(
        `UPDATE external_links SET remote_json = ?, remote_status = 'present', missing_since = NULL,
           conflicts_json = ? WHERE user_id = ? AND source = ? AND external_id = ?${guard.sql}`,
      ).bind(remoteJson, conflictsJson, userId, snap.source, key, ...guard.args));
    }
    if (task && cols.length) {
      // Bumps the version: an editor that still holds the old version gets a conflict
      // instead of silently overwriting the imported change.
      stmts.push(db.prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ?, version = version + 1
          WHERE id = ? AND user_id = ? AND version = ?`)
        .bind(...cols.map((c) => set[c]), now, task.id, userId, task.version));
      result.updated += 1;
    }
  }
  stmts.push(touchSeen(db, userId, snap.source, [...seenKeys], now));

  if (snap.window) {
    for (const [key, link] of links) {
      if (seenKeys.has(key) || link.remote_status === 'missing') continue;
      if (dueInWindow(link)) {
        stmts.push(db.prepare(
          `UPDATE external_links SET remote_status = 'missing', missing_since = ? WHERE user_id = ? AND source = ? AND external_id = ?`,
        ).bind(now, userId, snap.source, key));
        result.missing += 1;
      }
    }
  }
  if (stmts.length) await db.batch(stmts);
  return result;
}

/** Runs one adapter, recording the run (and any error) in sync_runs. Never throws. */
export async function runSync(db: Db, userId: string, adapter: SourceAdapter, now: Date = new Date()) {
  const id = newId();
  const started = now.toISOString();
  await db.prepare(`INSERT INTO sync_runs (id, user_id, source, started_at, status) VALUES (?, ?, ?, ?, 'running')`)
    .bind(id, userId, adapter.source, started).run();
  try {
    const snap = await adapter.fetchSnapshot(now);
    if (snap.source !== adapter.source) throw new Error('adapter returned a snapshot for another source');
    const r = await applySnapshot(db, userId, snap, started);
    await db.prepare(
      `UPDATE sync_runs SET status = 'ok', finished_at = ?, seen = ?, created = ?, updated = ?, missing = ?, conflicts = ? WHERE id = ?`,
    ).bind(new Date().toISOString(), r.seen, r.created, r.updated, r.missing, r.conflicts, id).run();
    return { id, ok: true as const, ...r };
  } catch (e) {
    // Only a fixed code is stored or returned. Raw messages can contain SQL, or text that
    // came from the feed or the URL.
    const code = safeErrorCode(e);
    await db.prepare(`UPDATE sync_runs SET status = 'error', finished_at = ?, error = ? WHERE id = ?`)
      .bind(new Date().toISOString(), code, id).run();
    return { id, ok: false as const, error: code };
  }
}

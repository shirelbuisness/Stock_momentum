import { newId, type Db, type DbStatement } from '../db';
import type { Task } from '../domain/types';
import { buildTask, insertTaskStatement } from '../repo/tasks';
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
 * Items absent from a snapshot are flagged 'missing', never deleted.
 */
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

async function loadLinks(db: Db, source: string, entityType: 'task' | 'course'): Promise<Map<string, LinkRow>> {
  const rows = (await db.prepare(
    'SELECT external_id, entity_id, remote_json, remote_status, conflicts_json FROM external_links WHERE source = ? AND entity_type = ?',
  ).bind(source, entityType).all<LinkRow>()).results;
  return new Map(rows.map((r) => [r.external_id, r]));
}

async function syncCourses(db: Db, source: string, courses: ExternalCourse[], now: string): Promise<Map<string, string | null>> {
  const links = await loadLinks(db, source, 'course');
  // One query for all linked courses (no per-item reads: D1 limits queries per invocation).
  const existingRows = (await db.prepare(
    `SELECT c.id, c.name FROM courses c JOIN external_links l ON l.entity_id = c.id
     WHERE l.source = ? AND l.entity_type = 'course'`,
  ).bind(source).all<{ id: string; name: string }>()).results;
  const courseById = new Map(existingRows.map((c) => [c.id, c]));
  const map = new Map<string, string | null>();
  const stmts: DbStatement[] = [];
  for (const c of courses) {
    const key = courseKey(c.externalId);
    const link = links.get(key);
    if (!link) {
      const id = newId();
      stmts.push(db.prepare(
        `INSERT INTO courses (id, name, code, institution, color, archived, created_at, updated_at)
         VALUES (?, ?, ?, 'TAU', '#4f6bed', 0, ?, ?)`,
      ).bind(id, c.name, c.code ?? null, now, now));
      stmts.push(linkInsert(db, source, key, 'course', id, { name: c.name }, now));
      map.set(c.externalId, id);
      continue;
    }
    const existing = courseById.get(link.entity_id);
    map.set(c.externalId, existing ? existing.id : null); // course deleted by the user: keep tasks course-less
    const base = JSON.parse(link.remote_json) as { name: string };
    if (existing && existing.name === base.name && c.name !== base.name) {
      stmts.push(db.prepare('UPDATE courses SET name = ?, updated_at = ? WHERE id = ?').bind(c.name, now, existing.id));
    }
    if (base.name !== c.name) {
      stmts.push(db.prepare('UPDATE external_links SET remote_json = ? WHERE source = ? AND external_id = ?')
        .bind(JSON.stringify({ name: c.name }), source, key));
    }
  }
  stmts.push(touchSeen(db, source, courses.map((c) => courseKey(c.externalId)), now));
  if (stmts.length) await db.batch(stmts);
  return map;
}

/** One statement that marks every seen external id as seen now. */
function touchSeen(db: Db, source: string, keys: string[], now: string): DbStatement {
  return db.prepare(
    `UPDATE external_links SET last_seen_at = ? WHERE source = ? AND external_id IN (SELECT value FROM json_each(?))`,
  ).bind(now, source, JSON.stringify(keys));
}

function linkInsert(db: Db, source: string, key: string, type: 'task' | 'course', entityId: string, remote: unknown, now: string) {
  return db.prepare(
    `INSERT INTO external_links (source, external_id, entity_type, entity_id, remote_json, remote_status,
       conflicts_json, first_seen_at, last_seen_at, missing_since) VALUES (?, ?, ?, ?, ?, 'present', NULL, ?, ?, NULL)`,
  ).bind(source, key, type, entityId, JSON.stringify(remote), now, now);
}

export async function applySnapshot(db: Db, snap: SourceSnapshot, now: string): Promise<SyncResult> {
  const result: SyncResult = { seen: 0, created: 0, updated: 0, missing: 0, conflicts: 0 };
  const uniqueCourses = new Map<string, ExternalCourse>();
  for (const it of snap.items) if (it.course) uniqueCourses.set(it.course.externalId, it.course);
  const courseIds = await syncCourses(db, snap.source, [...uniqueCourses.values()], now);

  const links = await loadLinks(db, snap.source, 'task');
  const linkedTasks = new Map((await db.prepare(
    `SELECT t.* FROM tasks t JOIN external_links l ON l.entity_id = t.id
     WHERE l.source = ? AND l.entity_type = 'task'`,
  ).bind(snap.source).all<Task>()).results.map((t) => [t.id, t]));
  const seenKeys = new Set<string>();
  const stmts: DbStatement[] = [];

  for (const it of snap.items) {
    const key = taskKey(it.externalId);
    if (seenKeys.has(key)) continue; // duplicate inside one snapshot
    seenKeys.add(key);
    result.seen += 1;
    const remote: RemoteTaskValues = {
      title: it.title, type: it.type, due_at: it.dueAt, url: it.url, description: it.description,
      course_id: it.course ? courseIds.get(it.course.externalId) ?? null : null,
    };
    const link = links.get(key);
    if (!link) {
      const t = buildTask({ ...remote, title: it.title, type: it.type, source: 'moodle' }, now);
      stmts.push(insertTaskStatement(db, t), linkInsert(db, snap.source, key, 'task', t.id, remote, now));
      result.created += 1;
      continue;
    }
    const task = linkedTasks.get(link.entity_id); // undefined = deleted by the user (tombstone)
    const base = JSON.parse(link.remote_json) as RemoteTaskValues;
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
      if (Object.keys(set).length) {
        const cols = Object.keys(set);
        stmts.push(db.prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .bind(...cols.map((c) => set[c]), now, task.id));
        result.updated += 1;
      }
      result.conflicts += conflicts.length ? 1 : 0;
    }
    const remoteJson = JSON.stringify(remote);
    const conflictsJson = conflicts.length ? JSON.stringify(conflicts) : null;
    // Write the link only when something changed; last_seen_at is updated in bulk below.
    if (remoteJson !== link.remote_json || conflictsJson !== link.conflicts_json || link.remote_status !== 'present') {
      stmts.push(db.prepare(
        `UPDATE external_links SET remote_json = ?, remote_status = 'present', missing_since = NULL,
           conflicts_json = ? WHERE source = ? AND external_id = ?`,
      ).bind(remoteJson, conflictsJson, snap.source, key));
    }
  }
  stmts.push(touchSeen(db, snap.source, [...seenKeys], now));

  if (snap.window) {
    for (const [key, link] of links) {
      if (seenKeys.has(key) || link.remote_status === 'missing') continue;
      const due = (JSON.parse(link.remote_json) as RemoteTaskValues).due_at;
      if (due && due >= snap.window.from && due <= snap.window.to) {
        stmts.push(db.prepare(
          `UPDATE external_links SET remote_status = 'missing', missing_since = ? WHERE source = ? AND external_id = ?`,
        ).bind(now, snap.source, key));
        result.missing += 1;
      }
    }
  }
  if (stmts.length) await db.batch(stmts);
  return result;
}

/** Runs one adapter, recording the run (and any error) in sync_runs. Never throws. */
export async function runSync(db: Db, adapter: SourceAdapter, now: Date = new Date()) {
  const id = newId();
  const started = now.toISOString();
  await db.prepare(`INSERT INTO sync_runs (id, source, started_at, status) VALUES (?, ?, ?, 'running')`)
    .bind(id, adapter.source, started).run();
  try {
    const snap = await adapter.fetchSnapshot(now);
    const r = await applySnapshot(db, snap, started);
    await db.prepare(
      `UPDATE sync_runs SET status = 'ok', finished_at = ?, seen = ?, created = ?, updated = ?, missing = ?, conflicts = ? WHERE id = ?`,
    ).bind(new Date().toISOString(), r.seen, r.created, r.updated, r.missing, r.conflicts, id).run();
    return { id, ok: true as const, ...r };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.prepare(`UPDATE sync_runs SET status = 'error', finished_at = ?, error = ? WHERE id = ?`)
      .bind(new Date().toISOString(), msg.slice(0, 1000), id).run();
    return { id, ok: false as const, error: msg };
  }
}

import type { Db, DbStatement } from '../db';
import { ValidationError } from '../domain/validate';

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`);
  }
}

/**
 * The record changed since the client read it. `current` is the latest version of the
 * same record (owned by the same user), so the client can show what changed.
 */
export class ConflictError extends Error {
  constructor(public readonly current: unknown) {
    super('stale_version');
  }
}

/** A mutable record was updated without saying which version the edit is based on. */
export class PreconditionRequiredError extends Error {
  constructor() {
    super('version is required: send the version you read (it changes on every save)');
  }
}

/** Reads the `version` a client must send with every update. */
export function requireVersion(body: unknown): number {
  const v = (body as { version?: unknown } | null)?.version;
  if (v === undefined || v === null) throw new PreconditionRequiredError();
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new ValidationError('version', 'must be a positive integer');
  }
  return v;
}

/**
 * UPDATE that only applies when `where` holds. Returns null when there is nothing to set.
 * Callers always pass ownership and version in `where`, so a stale or foreign write
 * matches zero rows instead of changing data.
 */
export function updateWhere(
  db: Db, table: string, fields: Record<string, unknown>, allowed: readonly string[],
  where: string, whereArgs: unknown[],
): DbStatement | null {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
  for (const k of keys) if (!allowed.includes(k)) throw new Error(`column ${k} is not updatable on ${table}`);
  if (!keys.length) return null;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE ${where}`;
  return db.prepare(sql).bind(...keys.map((k) => fields[k]), ...whereArgs);
}

/** An error with a status and a message that is safe to show the user (rate limits, missing setup). */
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

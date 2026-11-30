import type { Db, DbStatement } from '../db';

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`);
  }
}

/** Builds `UPDATE table SET a = ?, b = ? … WHERE id = ?` for the provided fields only (null if none). */
export function updateStatement(
  db: Db, table: string, id: string, fields: Record<string, unknown>, allowed: readonly string[],
): DbStatement | null {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
  for (const k of keys) if (!allowed.includes(k)) throw new Error(`column ${k} is not updatable on ${table}`);
  if (!keys.length) return null;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  return db.prepare(sql).bind(...keys.map((k) => fields[k]), id);
}

export async function updateRow(
  db: Db, table: string, id: string, fields: Record<string, unknown>, allowed: readonly string[],
): Promise<number> {
  const stmt = updateStatement(db, table, id, fields, allowed);
  return stmt ? (await stmt.run()).meta.changes : 0;
}

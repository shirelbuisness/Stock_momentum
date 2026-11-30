import type { Db } from '../db';

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`);
  }
}

/** Builds and runs `UPDATE table SET a = ?, b = ? … WHERE id = ?` for the provided fields only. */
export async function updateRow(
  db: Db, table: string, id: string, fields: Record<string, unknown>, allowed: readonly string[],
): Promise<number> {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
  for (const k of keys) if (!allowed.includes(k)) throw new Error(`column ${k} is not updatable on ${table}`);
  if (!keys.length) return 0;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  const r = await db.prepare(sql).bind(...keys.map((k) => fields[k]), id).run();
  return r.meta.changes;
}

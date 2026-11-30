import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Db, DbStatement } from '../src/db';

/** In-memory SQLite with the real migrations applied, behind the D1-shaped Db interface. */
class Stmt implements DbStatement {
  constructor(private readonly db: DatabaseSync, readonly sql: string, readonly args: unknown[] = []) {}
  bind(...values: unknown[]) { return new Stmt(this.db, this.sql, values); }
  private prep(): StatementSync { return this.db.prepare(this.sql); }
  private params() { return this.args.map((v) => (v === undefined ? null : v)) as (string | number | null)[]; }
  async all<T>() { return { results: this.prep().all(...this.params()) as T[] }; }
  async first<T>() { return (this.prep().get(...this.params()) as T | undefined) ?? null; }
  async run() { return { meta: { changes: Number(this.prep().run(...this.params()).changes) } }; }
  runSync() { this.prep().run(...this.params()); }
}

export function createTestDb(): Db & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  const dir = join(import.meta.dirname, '..', 'migrations');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, f), 'utf8'));
  return {
    raw,
    prepare: (sql: string) => new Stmt(raw, sql),
    async batch(stmts: DbStatement[]) {
      raw.exec('BEGIN');
      try {
        for (const s of stmts) (s as Stmt).runSync();
        raw.exec('COMMIT');
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
      return [];
    },
  };
}

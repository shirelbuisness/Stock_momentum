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
  runSync() { return { meta: { changes: Number(this.prep().run(...this.params()).changes) } }; }
}

const MIGRATIONS = join(import.meta.dirname, '..', 'migrations');
export const migrationFiles = () => readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
export const applyMigration = (raw: DatabaseSync, file: string) => raw.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));

/** `upTo` (a migration file name) stops after that migration, to test upgrades of old data. */
export function createTestDb(upTo?: string): Db & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  for (const f of migrationFiles()) {
    applyMigration(raw, f);
    if (f === upTo) break;
  }
  return {
    raw,
    prepare: (sql: string) => new Stmt(raw, sql),
    async batch(stmts: DbStatement[]) {
      // Same contract as D1: one transaction, per-statement results in order.
      raw.exec('BEGIN');
      try {
        const out = stmts.map((s) => (s as Stmt).runSync());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

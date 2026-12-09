/**
 * The subset of Cloudflare D1's API that the app uses. D1Database satisfies it
 * structurally; tests use a node:sqlite adapter (test/sqlite-d1.ts).
 */
export interface DbStatement {
  bind(...values: unknown[]): DbStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface Db {
  prepare(sql: string): DbStatement;
  /** Executes statements atomically (one transaction). Returns per-statement results (with meta.changes). */
  batch(statements: DbStatement[]): Promise<{ meta: { changes: number } }[]>;
}

export const newId = (): string => crypto.randomUUID();

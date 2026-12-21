// The storage interface the store is written against. Two implementations: SQLite (the default,
// one file in the data directory) and Postgres (when a database URL is set, e.g. on Heroku).
//
// SQL is written once, in the subset both understand, with `?` placeholders. Things that differ
// stay in the adapters (placeholders, transactions, locking) or behind `dialect`.

export type Dialect = 'sqlite' | 'postgres';

export interface Database {
  readonly dialect: Dialect;
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Returns the number of rows changed. */
  run(sql: string, params?: unknown[]): Promise<number>;
  /** Runs several statements with no parameters (migrations). */
  exec(sql: string): Promise<void>;
  /**
   * Runs `fn` in a transaction. Every query made through this database while `fn` runs, including
   * from nested calls, joins it; a nested `tx` joins the outer one. Throwing rolls it back.
   */
  tx<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** True for a UNIQUE or PRIMARY KEY violation, in either database. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

import { AsyncLocalStorage } from 'node:async_hooks';
import BetterSqlite3, { type Statement } from 'better-sqlite3';
import type { Database } from './database.js';

/**
 * better-sqlite3 behind the async interface. It has one connection, so transactions are
 * serialized: a transaction holds the lock until it ends, and queries from outside it wait, so
 * they can neither see its uncommitted writes nor become part of it.
 */
export class SqliteDatabase implements Database {
  readonly dialect = 'sqlite' as const;
  private readonly cache = new Map<string, Statement>();
  private readonly inTx = new AsyncLocalStorage<true>();
  private tail: Promise<void> = Promise.resolve();
  private txOpen = false;

  constructor(readonly raw: BetterSqlite3.Database) {}

  private stmt(sql: string): Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  /** Waits for any open transaction (unless we're inside it), then runs `op`. */
  private async query<T>(op: () => T): Promise<T> {
    // Checked and run with no await in between, so no transaction can open in the gap.
    if (this.txOpen && !this.inTx.getStore()) return this.exclusive(async () => op());
    return op();
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.query(() => this.stmt(sql).get(...params) as T | undefined);
  }

  all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.query(() => this.stmt(sql).all(...params) as T[]);
  }

  run(sql: string, params: unknown[] = []): Promise<number> {
    return this.query(() => this.stmt(sql).run(...params).changes);
  }

  exec(sql: string): Promise<void> {
    return this.query(() => void this.raw.exec(sql));
  }

  tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inTx.getStore()) return fn();
    return this.exclusive(async () => {
      this.raw.exec('BEGIN IMMEDIATE');
      this.txOpen = true;
      try {
        const result = await this.inTx.run(true, fn);
        this.raw.exec('COMMIT');
        return result;
      } catch (err) {
        if (this.raw.inTransaction) this.raw.exec('ROLLBACK');
        throw err;
      } finally {
        this.txOpen = false;
      }
    });
  }

  async close(): Promise<void> {
    await this.exclusive(async () => this.raw.close());
  }
}

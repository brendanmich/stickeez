import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import type { Database } from './database.js';

// BIGINT (timestamps, counters, COUNT(*)) comes back as a string by default. Every value we store
// is far below 2^53, so numbers are exact.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

/**
 * node-postgres behind the async interface. A transaction checks out one pooled connection and
 * every query inside it uses that connection. Transactions run at READ COMMITTED; the store locks
 * the rows it reads and then writes (`FOR UPDATE`).
 */
export class PostgresDatabase implements Database {
  readonly dialect = 'postgres' as const;
  private readonly client = new AsyncLocalStorage<pg.PoolClient>();
  private readonly converted = new Map<string, string>();

  constructor(readonly pool: pg.Pool) {}

  /** `?` placeholders → `$1, $2, …`. Our SQL never has a `?` inside a string literal. */
  private sql(text: string): string {
    let out = this.converted.get(text);
    if (out === undefined) {
      let n = 0;
      out = text.replace(/\?/g, () => `$${++n}`);
      this.converted.set(text, out);
    }
    return out;
  }

  private conn(): pg.Pool | pg.PoolClient {
    return this.client.getStore() ?? this.pool;
  }

  async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.conn().query(this.sql(sql), params)).rows[0] as T | undefined;
  }

  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.conn().query(this.sql(sql), params)).rows as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.conn().query(this.sql(sql), params)).rowCount ?? 0;
  }

  async exec(sql: string): Promise<void> {
    // No parameters: the simple query protocol, which allows several statements.
    await this.conn().query(sql);
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.client.getStore()) return fn();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.client.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import pg from 'pg';
import { randomId } from '../util.js';
import type { Database } from './database.js';
import { migrations } from './migrations.js';
import { postgresMigrations } from './migrations-postgres.js';
import { PostgresDatabase } from './postgres.js';
import { SqliteDatabase } from './sqlite.js';

export type { Database } from './database.js';

/** Set inside backup copies. A server that boots from one gives every user a new `log_id`. */
const RESTORED_FLAG = 'restored_from_backup';

export function dbPath(dataDir: string): string {
  return path.join(dataDir, 'stickeez.db');
}

/** Where the data lives: Postgres if a URL is configured, else SQLite in the data directory. */
export type DatabaseTarget =
  | { kind: 'sqlite'; file: string }
  | { kind: 'postgres'; url: string; ssl: 'off' | 'verify' | 'no-verify'; schema?: string };

/**
 * `migrate: false` (admin commands against Postgres) refuses to touch a schema that doesn't match
 * this code instead of upgrading it: a checkout newer than the deployed server would otherwise
 * migrate production under it, and the server would fail at its next start.
 */
export async function openDatabase(target: DatabaseTarget, opts: { migrate?: boolean } = {}): Promise<Database> {
  return target.kind === 'sqlite' ? openSqlite(target.file) : openPostgres(target, opts);
}

/** Opens (creating if needed) and migrates a SQLite database. Pass ':memory:' for tests. */
export async function openSqlite(file: string): Promise<SqliteDatabase> {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const raw = new BetterSqlite3(file);
  raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');
  raw.pragma('busy_timeout = 5000');
  raw.pragma('synchronous = NORMAL');
  // In one exclusive transaction, so a CLI command and a booting server can't race.
  raw
    .transaction(() => {
      const current = raw.pragma('user_version', { simple: true }) as number;
      checkVersion(current, migrations.length);
      for (let v = current; v < migrations.length; v++) raw.exec(migrations[v]!);
      if (current < migrations.length) raw.pragma(`user_version = ${migrations.length}`);
    })
    .immediate();
  const db = new SqliteDatabase(raw);
  await resetLogsIfRestored(db);
  return db;
}

/** Connects to and migrates a Postgres database. `schema` (tests) uses and creates that schema. */
export async function openPostgres(
  target: Extract<DatabaseTarget, { kind: 'postgres' }>,
  { migrate = true }: { migrate?: boolean } = {},
): Promise<PostgresDatabase> {
  const pool = new pg.Pool({
    connectionString: target.url,
    max: 10,
    // Hosted Postgres (Heroku) uses certificates that don't chain to a public root; 'no-verify'
    // still encrypts the connection.
    ssl: target.ssl === 'off' ? false : { rejectUnauthorized: target.ssl === 'verify' },
    ...(target.schema ? { options: `-c search_path=${target.schema}` } : {}),
  });
  // Postgres (and Heroku's maintenance) can close idle pooled connections. Without a listener the
  // pool's 'error' event would crash the process; the pool replaces the connection on its own.
  pool.on('error', (err) => console.error(`Postgres connection lost: ${err.message}`));
  const db = new PostgresDatabase(pool);
  try {
    if (!migrate) {
      const current = await db
        .get<{ version: number }>('SELECT version FROM schema_version')
        .then((r) => r?.version ?? 0, () => 0);
      if (current !== postgresMigrations.length) {
        throw new Error(
          `The database schema is v${current} but this checkout expects v${postgresMigrations.length}. ` +
            'Run admin commands from the same version as the deployed server (and start the server once first).',
        );
      }
      return db;
    }
    if (target.schema) await db.exec(`CREATE SCHEMA IF NOT EXISTS ${target.schema}`);
    await db.tx(async () => {
      // One server or CLI command migrates at a time.
      await db.get('SELECT pg_advisory_xact_lock(7371900)');
      await db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
      const current = (await db.get<{ version: number }>('SELECT version FROM schema_version'))?.version ?? 0;
      checkVersion(current, postgresMigrations.length);
      for (let v = current; v < postgresMigrations.length; v++) await db.exec(postgresMigrations[v]!);
      await db.run('DELETE FROM schema_version');
      await db.run('INSERT INTO schema_version (version) VALUES (?)', [postgresMigrations.length]);
    });
    await resetLogsIfRestored(db);
  } catch (err) {
    await db.close();
    throw err;
  }
  return db;
}

function checkVersion(current: number, known: number): void {
  if (current > known) throw new Error(`Database schema v${current} is newer than this server (v${known}). Upgrade stickeez-server.`);
}

/**
 * A restored backup is missing blobs that clients may already have seen, and its sequence numbers
 * would be reused. Changing `log_id` makes every client re-upload its full state (§7.3 `hello`).
 */
async function resetLogsIfRestored(db: Database): Promise<void> {
  if (!(await db.get('SELECT value FROM meta WHERE key = ?', [RESTORED_FLAG]))) return;
  await db.tx(async () => {
    for (const { id } of await db.all<{ id: string }>('SELECT id FROM users')) {
      await db.run('UPDATE users SET log_id = ? WHERE id = ?', [randomId(), id]);
    }
    await db.run('DELETE FROM meta WHERE key = ?', [RESTORED_FLAG]);
  });
}

/**
 * For a database restored by other means (Postgres: pg_dump or the host's backups). The next boot
 * resets every user's log, as for a SQLite backup copy.
 */
export async function markRestored(db: Database): Promise<void> {
  await db.run(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    [RESTORED_FLAG, String(Date.now())],
  );
}

/**
 * SQLite only. Writes a consistent snapshot to `dest` and marks it as a backup copy. The
 * token-signing key is removed from the copy, so a leaked backup can't mint sessions; a restored
 * server makes a new key (existing access tokens stop working, refresh tokens keep working).
 */
export async function backupDb(db: SqliteDatabase, dest: string): Promise<void> {
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
  await db.raw.backup(dest);
  const copy = new BetterSqlite3(dest);
  try {
    copy.transaction(() => {
      copy.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(RESTORED_FLAG, String(Date.now()));
      copy.prepare('DELETE FROM server_keys').run();
    })();
    copy.pragma('journal_mode = DELETE');
    copy.exec('VACUUM'); // don't leave the deleted key in free pages
  } finally {
    copy.close();
  }
  fs.chmodSync(dest, 0o600);
}

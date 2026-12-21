import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { randomId } from '../util.js';
import { migrations } from './migrations.js';

export type DB = Database.Database;

/** Set inside backup copies. A server that boots from one gives every user a new `log_id`. */
const RESTORED_FLAG = 'restored_from_backup';

export function dbPath(dataDir: string): string {
  return path.join(dataDir, 'stickeez.db');
}

/** Opens (creating if needed) and migrates the database. Pass ':memory:' for tests. */
export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  migrate(db);
  resetLogsIfRestored(db);
  return db;
}

/** Runs pending migrations in one exclusive transaction, so a CLI command and a booting server can't race. */
function migrate(db: DB): void {
  db.transaction(() => {
    const current = db.pragma('user_version', { simple: true }) as number;
    if (current > migrations.length) {
      throw new Error(`Database schema v${current} is newer than this server (v${migrations.length}). Upgrade stickeez-server.`);
    }
    for (let v = current; v < migrations.length; v++) db.exec(migrations[v]!);
    if (current < migrations.length) db.pragma(`user_version = ${migrations.length}`);
  }).immediate();
}

/**
 * A restored backup is missing blobs that clients may already have seen, and its sequence numbers
 * would be reused. Changing `log_id` makes every client re-upload its full state (§7.3 `hello`).
 */
function resetLogsIfRestored(db: DB): void {
  const flag = db.prepare('SELECT value FROM meta WHERE key = ?').get(RESTORED_FLAG);
  if (!flag) return;
  db.transaction(() => {
    const update = db.prepare('UPDATE users SET log_id = ? WHERE id = ?');
    for (const { id } of db.prepare('SELECT id FROM users').all() as { id: string }[]) update.run(randomId(), id);
    db.prepare('DELETE FROM meta WHERE key = ?').run(RESTORED_FLAG);
  })();
}

/**
 * Writes a consistent snapshot to `dest` and marks it as a backup copy. The token-signing key is
 * removed from the copy, so a leaked backup can't mint sessions; a restored server makes a new key
 * (existing access tokens stop working, refresh tokens keep working).
 */
export async function backupDb(db: DB, dest: string): Promise<void> {
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
  await db.backup(dest);
  const copy = new Database(dest);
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

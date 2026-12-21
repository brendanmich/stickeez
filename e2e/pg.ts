// Postgres helpers for phase2.sh when E2E_DATABASE_URL is set (a server where we may create
// databases, e.g. postgres://postgres:postgres@127.0.0.1:55432/postgres).
//   tsx pg.ts create <db> | drop <db>             (connects to E2E_DATABASE_URL)
//   tsx pg.ts count <db>                          blobs on the server
//   tsx pg.ts contains <db> <word>...             exit 1 if any word appears in any column of any table
import pg from 'pg';

const admin = process.env.E2E_DATABASE_URL;
if (!admin) throw new Error('E2E_DATABASE_URL is not set');
const [command, db, ...words] = process.argv.slice(2);
if (!command || !db || !/^[a-z0-9_]+$/.test(db)) throw new Error('usage: pg.ts create|drop|count|contains <db> [words...]');

function urlFor(database: string): string {
  const url = new URL(admin!);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

if (command === 'create') {
  await withClient(admin, (c) => c.query(`CREATE DATABASE ${db}`));
} else if (command === 'drop') {
  await withClient(admin, (c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));
} else if (command === 'count') {
  const n = await withClient(urlFor(db), async (c) => (await c.query('SELECT COUNT(*) AS n FROM blobs')).rows[0].n).catch(() => 0);
  console.log(String(n));
} else if (command === 'contains') {
  // Every column of every table, as raw bytes, the way an attacker with a dump would see it.
  const found = await withClient(urlFor(db), async (c) => {
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map((r) => r.tablename as string);
    const hits: string[] = [];
    for (const table of tables) {
      for (const row of (await c.query(`SELECT * FROM ${table}`)).rows) {
        for (const value of Object.values(row)) {
          const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
          for (const word of words) if (bytes.includes(word)) hits.push(`${word} in ${table}`);
        }
      }
    }
    return hits;
  });
  if (found.length) {
    console.log(found.join('\n'));
    process.exit(1);
  }
} else {
  throw new Error(`unknown command ${command}`);
}

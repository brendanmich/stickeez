#!/usr/bin/env node
// stickeez-server <command>. Every command but `serve` works on the database directly, so it can run
// next to a live server (`docker compose run --rm stickeez dist/cli.js user list`).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { QuotaPatch, Username } from '@stickeez/shared';
import WebSocket from 'ws';
import { buildApp } from './app.js';
import {
  createInvite,
  createResetLink,
  createSetupLink,
  deleteUser,
  needsSetup,
  requireUser,
  setUserDisabled,
  userSummary,
} from './admin.js';
import { loadConfig, type Config } from './config.js';
import { backupDb, markRestored, openDatabase, openSqlite } from './db/db.js';
import { Store } from './store.js';
import { ApiError, parse } from './util.js';
import { VERSION } from './version.js';

const HELP = `stickeez-server ${VERSION}

Usage: stickeez-server <command> [options]

  serve                              Run the server (default)
  user list [--json]
  user create <username> [--admin]   Prints a one-time link where the user sets a password
  user invite [--admin] [--days N]   Prints a single-use invite code for the Mac app
  user disable|enable <user>
  user delete <user> --yes           Deletes the user and all their encrypted data
  user reset-password <user>         Prints a one-time password link (24 h)
  quota show [<user>]
  quota set [<user>] [--max-mb N] [--max-blobs N] [--max-blob-kb N] [--max-devices N] [--push-per-minute N]
                                     Without <user>, sets the default. Use 0 to clear an override.
  backup <file>                      Consistent snapshot of a SQLite database (ciphertext only)
  mark-restored                      After restoring a Postgres backup: clients re-upload what it lacks
  doctor [--json]                    Checks config, storage, TLS, WebSocket and admin

Configuration comes from the environment: STICKEEZ_PUBLIC_URL (required), STICKEEZ_DATA_DIR,
STICKEEZ_DATABASE_URL (or DATABASE_URL; Postgres instead of SQLite), STICKEEZ_DATABASE_SSL,
STICKEEZ_PORT (or PORT), STICKEEZ_HOST, STICKEEZ_DEFAULT_QUOTA_MB, STICKEEZ_MAX_BLOB_KB,
STICKEEZ_LOG_LEVEL, STICKEEZ_TRUST_PROXY.
`;

function out(json: boolean, value: unknown, text: string): void {
  console.log(json ? JSON.stringify(value, null, 2) : text);
}

async function withStore<T>(config: Config, fn: (store: Store) => Promise<T>): Promise<T> {
  const db = await openDatabase(config.database, { migrate: false });
  try {
    return await fn(new Store(db, config));
  } finally {
    await db.close();
  }
}

async function serve(config: Config): Promise<void> {
  const db = await openDatabase(config.database);
  const { app, ctx } = await buildApp(config, db);
  if (await needsSetup(ctx.store)) {
    const link = await createSetupLink(ctx.store);
    app.log.warn(
      `No admin account yet. Open this one-time link within 1 hour to create it (a new one is printed on each restart):\n\n    ${link.url}\n`,
    );
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, 'shutting down');
      void app.close().then(() => process.exit(0));
    });
  }
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`stickeez ${VERSION} serving ${config.publicUrl}`);
}

function userCommand(config: Config, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { admin: { type: 'boolean' }, days: { type: 'string' }, json: { type: 'boolean' }, yes: { type: 'boolean' } },
  });
  const [sub, name] = positionals;
  const json = !!values.json;
  return withStore(config, async (store) => {
    switch (sub) {
      case 'list': {
        const users = await Promise.all((await store.listUsers()).map((u) => userSummary(store, u)));
        out(
          json,
          users,
          users.length
            ? users
                .map((u) => `${u.username.padEnd(20)} ${u.role.padEnd(6)} ${u.disabled ? 'disabled' : u.initialized ? 'active' : 'no keys yet'}  ${u.activeDevices} devices  ${(u.usedBytes / 1048576).toFixed(1)} MB`)
                .join('\n')
            : 'No users yet.',
        );
        return;
      }
      case 'create': {
        if (!name) throw new Error('Usage: user create <username> [--admin]');
        const user = await store.createUser({ username: parse(Username, name), passwordHash: null, role: values.admin ? 'admin' : 'user' });
        const link = await createResetLink(store, user.id);
        out(json, { user: await userSummary(store, user), ...link }, `Created ${user.username}. Send them this one-time link to choose a password (expires in 24 hours):\n\n  ${link.url}`);
        return;
      }
      case 'invite': {
        const days = values.days ? Number(values.days) : 7;
        if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('--days must be between 1 and 30');
        const invite = await createInvite(store, { role: values.admin ? 'admin' : 'user', expiresInDays: days, createdBy: null });
        out(
          json,
          invite,
          `Invite code (single use, expires ${new Date(invite.expiresAt).toISOString()}):\n\n  ${invite.code}\n\nThe new user enters it in the Stickeez Mac app.`,
        );
        return;
      }
      case 'disable':
      case 'enable': {
        const user = await requireUser(store, name ?? '');
        await setUserDisabled(store, user, sub === 'disable');
        out(json, await userSummary(store, (await store.userById(user.id))!), `${user.username} ${sub}d.`);
        return;
      }
      case 'delete': {
        const user = await requireUser(store, name ?? '');
        if (!values.yes) throw new Error(`This deletes ${user.username} and all their encrypted notes. Re-run with --yes.`);
        await deleteUser(store, user);
        out(json, { deleted: user.id }, `${user.username} deleted.`);
        return;
      }
      case 'reset-password': {
        const user = await requireUser(store, name ?? '');
        const link = await createResetLink(store, user.id);
        out(json, link, `One-time link for ${user.username} (expires in 24 hours):\n\n  ${link.url}`);
        return;
      }
      default:
        throw new Error('Usage: user list|create|invite|disable|enable|delete|reset-password');
    }
  });
}

function quotaCommand(config: Config, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'max-mb': { type: 'string' },
      'max-blobs': { type: 'string' },
      'max-blob-kb': { type: 'string' },
      'max-devices': { type: 'string' },
      'push-per-minute': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const [sub, name] = positionals;
  return withStore(config, async (store) => {
    const scope = name ? (await requireUser(store, name)).id : 'default';
    if (sub === 'set') {
      const num = (v: string | undefined, scale = 1) => (v === undefined ? undefined : Number(v) === 0 ? null : Number(v) * scale);
      const patch = parse(QuotaPatch, {
        maxBytes: num(values['max-mb'], 1048576),
        maxBlobs: num(values['max-blobs']),
        maxBlobBytes: num(values['max-blob-kb'], 1024),
        maxDevices: num(values['max-devices']),
        pushPerMinute: num(values['push-per-minute']),
      });
      await store.setQuota(scope, patch);
    } else if (sub !== 'show') {
      throw new Error('Usage: quota show|set [<user>] [options]');
    }
    const result = {
      scope: name ?? 'default',
      overrides: await store.quotaOverrides(scope),
      effective: await store.effectiveQuota(name ? scope : null),
    };
    out(!!values.json, result, JSON.stringify(result, null, 2));
  });
}

type Check = { name: string; ok: boolean; detail: string };

async function doctor(config: Config, json: boolean): Promise<boolean> {
  const checks: Check[] = [];
  const check = async (name: string, fn: () => Promise<string> | string) => {
    try {
      checks.push({ name, ok: true, detail: await fn() });
    } catch (err) {
      const e = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
      checks.push({ name, ok: false, detail: e.cause?.code ?? e.cause?.message ?? (e.message || e.code) ?? String(err) });
    }
  };
  if (config.database.kind === 'sqlite') {
    await check('data_dir_writable', () => {
      fs.mkdirSync(config.dataDir, { recursive: true });
      const probe = path.join(config.dataDir, `.doctor-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe);
      return config.dataDir;
    });
  }
  await check('database', () =>
    withStore(config, async (s) => `${config.database.kind}, ${(await s.listUsers()).length} users`),
  );
  await check('admin_exists', () =>
    withStore(config, async (s) => {
      if (await needsSetup(s)) throw new Error('No admin yet. Restart the server and open the setup link from its log.');
      return 'yes';
    }),
  );
  await check('public_url_reachable', async () => {
    const res = await fetch(`${config.publicUrl}/healthz`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`GET /healthz returned ${res.status}`);
    const body = (await res.json()) as { version?: string };
    return `reachable (server ${body.version ?? '?'})`;
  });
  await check('websocket_upgrade', async () => {
    const url = `${config.publicUrl.replace(/^http/, 'ws')}/v1/sync`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { origin: config.origin });
      const timer = setTimeout(() => (ws.terminate(), reject(new Error('timed out'))), 10_000);
      ws.on('open', () => (clearTimeout(timer), ws.close(), resolve()));
      ws.on('error', (err) => (clearTimeout(timer), reject(err)));
    });
    return 'upgrades through the proxy';
  });
  await check('clock', async () => {
    const res = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
    const date = res.headers.get('date');
    if (!date) return 'skipped (no Date header)';
    const skew = Math.abs(Date.parse(date) - Date.now()) / 1000;
    if (skew > 60) throw new Error(`clock is ${Math.round(skew)} s off; enable NTP`);
    return `within ${Math.ceil(skew)} s`;
  });
  const ok = checks.every((c) => c.ok);
  out(json, { ok, version: VERSION, checks }, checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'}  ${c.name.padEnd(20)} ${c.detail}`).join('\n'));
  return ok;
}

async function main(argv: string[]): Promise<number> {
  const [command = 'serve', ...rest] = argv;
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }
  if (command === 'version' || command === '--version') {
    console.log(VERSION);
    return 0;
  }
  const config = loadConfig();
  switch (command) {
    case 'serve':
      await serve(config);
      return -1; // keep running
    case 'user':
      await userCommand(config, rest);
      return 0;
    case 'quota':
      await quotaCommand(config, rest);
      return 0;
    case 'backup': {
      const dest = rest[0];
      if (!dest) throw new Error('Usage: backup <file>');
      if (config.database.kind !== 'sqlite') {
        throw new Error("backup is for SQLite. For Postgres use your host's backups or pg_dump, then run mark-restored after restoring one.");
      }
      const db = await openSqlite(config.database.file);
      try {
        await backupDb(db, path.resolve(dest));
      } finally {
        await db.close();
      }
      console.log(`Backup written to ${path.resolve(dest)}. It holds ciphertext only. Restoring it makes clients re-upload newer changes.`);
      return 0;
    }
    case 'mark-restored': {
      const db = await openDatabase(config.database, { migrate: false });
      try {
        await markRestored(db);
      } finally {
        await db.close();
      }
      console.log('Marked as restored. On its next start the server resets every log, and clients re-upload what the backup lacks.');
      return 0;
    }
    case 'doctor':
      return (await doctor(config, rest.includes('--json'))) ? 0 : 1;
    default:
      console.error(HELP);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err: unknown) => {
    console.error(err instanceof ApiError || err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);

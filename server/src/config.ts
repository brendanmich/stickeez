import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTH_DEADLINE_MS } from '@stickeez/shared';
import { dbPath, type DatabaseTarget } from './db/db.js';

export type Config = {
  /** The URL users open, e.g. `https://notes.example.com`. Used for Origin checks and the WebAuthn RP ID. */
  publicUrl: string;
  origin: string;
  rpId: string;
  secureCookies: boolean;
  dataDir: string;
  /** The built PWA (web/dist). If it's missing, `/` serves a placeholder. */
  webDir: string;
  /** SQLite in `dataDir`, or Postgres when STICKEEZ_DATABASE_URL (or Heroku's DATABASE_URL) is set. */
  database: DatabaseTarget;
  host: string;
  port: number;
  logLevel: string;
  trustProxy: boolean | number | string;
  /** Hard per-blob ceiling (STICKEEZ_MAX_BLOB_KB). Quotas can lower it but never exceed it. */
  maxBlobBytesCeiling: number;
  defaults: {
    maxBytes: number;
    maxBlobs: number;
    maxBlobBytes: number;
    maxDevices: number;
    pushPerMinute: number;
  };
  limits: {
    /** Requests per minute per IP, all routes. */
    globalPerMinute: number;
    /** Requests per minute per IP on sign-in and account routes. */
    authPerMinute: number;
    /** Failed password attempts per username per 15 minutes. */
    failuresPerUsername: number;
  };
  accessTokenTtlSec: number;
  refreshTokenTtlDays: number;
  /** Argon2id cost (§8.2: m=64 MiB, t=3, p=1). Tests lower it. */
  argon2: { memoryCost: number; timeCost: number };
  /** How long a new sync socket may wait before sending `auth`. */
  syncAuthDeadlineMs: number;
  /**
   * How often the server pings each sync socket. Keeps proxies that drop idle connections (Heroku:
   * 55 s) from closing them, and finds dead peers: one that misses a pong is dropped at the next ping.
   */
  syncPingIntervalMs: number;
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLocalUrl(url: URL): boolean {
  return LOCAL_HOSTS.has(url.hostname);
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

function trustProxy(raw: string | undefined): boolean | number | string {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const raw = overrides.publicUrl ?? env.STICKEEZ_PUBLIC_URL;
  if (!raw) throw new Error('STICKEEZ_PUBLIC_URL is required, e.g. https://notes.example.com');
  const url = new URL(raw);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalUrl(url))) {
    throw new Error('STICKEEZ_PUBLIC_URL must use https:// (http:// is allowed only for localhost)');
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('STICKEEZ_PUBLIC_URL must be an origin with no path, e.g. https://notes.example.com');
  }
  const base: Config = {
    publicUrl: url.origin,
    origin: url.origin,
    rpId: url.hostname,
    secureCookies: url.protocol === 'https:',
    dataDir: path.resolve(env.STICKEEZ_DATA_DIR ?? './data'),
    webDir: env.STICKEEZ_WEB_DIR ? path.resolve(env.STICKEEZ_WEB_DIR) : fileURLToPath(new URL('../../web/dist/', import.meta.url)),
    host: env.STICKEEZ_HOST ?? '0.0.0.0',
    // PORT: what Heroku and similar hosts assign.
    port: int(env, 'STICKEEZ_PORT', int(env, 'PORT', 8080)),
    logLevel: env.STICKEEZ_LOG_LEVEL ?? 'info',
    trustProxy: trustProxy(env.STICKEEZ_TRUST_PROXY),
    maxBlobBytesCeiling: int(env, 'STICKEEZ_MAX_BLOB_KB', 4096) * 1024,
    defaults: {
      maxBytes: int(env, 'STICKEEZ_DEFAULT_QUOTA_MB', 256) * 1024 * 1024,
      maxBlobs: 100_000,
      maxBlobBytes: 1024 * 1024,
      maxDevices: 10,
      pushPerMinute: 600,
    },
    limits: { globalPerMinute: 600, authPerMinute: 20, failuresPerUsername: 10 },
    accessTokenTtlSec: 15 * 60,
    refreshTokenTtlDays: 60,
    argon2: { memoryCost: 64 * 1024, timeCost: 3 },
    syncAuthDeadlineMs: AUTH_DEADLINE_MS,
    syncPingIntervalMs: 25_000,
    database: { kind: 'sqlite', file: '' }, // set below
  };
  base.database = databaseTarget(env, base.dataDir);
  return { ...base, ...overrides, publicUrl: base.publicUrl, origin: base.origin, rpId: base.rpId };
}

function databaseTarget(env: NodeJS.ProcessEnv, dataDir: string): DatabaseTarget {
  const url = env.STICKEEZ_DATABASE_URL || env.DATABASE_URL;
  if (!url) {
    // A Heroku dyno's disk is wiped on every restart: SQLite there would lose every account.
    if (env.DYNO) throw new Error('On Heroku, attach Heroku Postgres (it sets DATABASE_URL). A dyno\'s disk is wiped on restart.');
    return { kind: 'sqlite', file: dbPath(dataDir) };
  }
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('STICKEEZ_DATABASE_URL must be a postgres:// URL');
  const ssl = env.STICKEEZ_DATABASE_SSL;
  if (ssl !== undefined && ssl !== '' && ssl !== 'off' && ssl !== 'verify' && ssl !== 'no-verify') {
    throw new Error('STICKEEZ_DATABASE_SSL must be off, verify or no-verify');
  }
  // Default: encrypted but unverified for remote hosts (Heroku Postgres certificates don't chain to
  // a public root), plain for a database on this machine.
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  return { kind: 'postgres', url, ssl: ssl || (local ? 'off' : 'no-verify') };
}

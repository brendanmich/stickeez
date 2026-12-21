// Regression tests for findings from the Phase 1 review.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createResetLink } from '../src/admin.js';
import { loadConfig } from '../src/config.js';
import { backupDb, openSqlite } from '../src/db/db.js';
import { PAGE_BYTES } from '../src/store.js';
import {
  bearer,
  Client,
  createUser,
  docId,
  fakeCiphertext,
  json,
  MAC,
  ORIGIN,
  PASSWORD,
  settle,
  startServer,
  WEB,
  type TestServer,
} from './helpers.js';

describe('review regressions', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  const login = (payload: object, headers: Record<string, string> = {}) =>
    s.app.inject({ method: 'POST', url: '/v1/auth/login', payload, headers });

  it('counts concurrent wrong passwords toward the per-username lockout', async () => {
    await createUser(s, 'alice');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => login({ username: 'alice', password: 'wrong-password-123', device: MAC })),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(5);
    expect(codes.filter((c) => c === 429)).toHaveLength(15);
  });

  it("refuses browsers that claim to be a Mac, on password and passkey sign-in", async () => {
    await createUser(s, 'bob', { initialize: false });
    const pw = await login({ username: 'bob', password: PASSWORD, device: MAC }, { origin: ORIGIN });
    expect(json(pw).error.code).toBe('mac_required');
    const passkey = await s.app.inject({
      method: 'POST',
      url: '/v1/auth/passkey/login/verify',
      headers: { origin: ORIGIN },
      payload: { challengeId: 'x', response: { id: 'y' }, device: MAC },
    });
    expect(json(passkey).error.code).toBe('mac_required');
  });

  it('clears the lockout when the user sets a new password from a reset link', async () => {
    const alice = await createUser(s, 'alice');
    for (let i = 0; i < 6; i++) await login({ username: 'alice', password: 'wrong-password-123', device: MAC });
    expect((await login({ username: 'alice', password: PASSWORD, device: MAC })).statusCode).toBe(429);
    const token = new URL((await createResetLink(s.ctx.store, alice.user.id)).url).hash.split('=')[1];
    const newPassword = 'teal-Harbor-9-silent-comet';
    await s.app.inject({ method: 'POST', url: '/v1/auth/set-password', payload: { token, password: newPassword } });
    expect((await login({ username: 'alice', password: newPassword, device: MAC })).statusCode).toBe(200);
  });

  it('a flood of sign-in challenges evicts old ones instead of blocking new ones', () => {
    const { challenges } = s.ctx;
    const register = challenges.put({ challenge: 'r', purpose: 'register', userId: 'u' });
    const first = challenges.put({ challenge: 'first', purpose: 'login', userId: null });
    for (let i = 0; i < 10_000; i++) challenges.put({ challenge: `c${i}`, purpose: 'login', userId: null });
    const latest = challenges.put({ challenge: 'latest', purpose: 'login', userId: null });
    expect(challenges.take(latest, 'login', null)).toBe('latest');
    expect(() => challenges.take(first, 'login', null)).toThrow();
    expect(challenges.take(register, 'register', 'u')).toBe('r'); // a separate pool
  });

  it('quota updates change only the fields they name', async () => {
    const { store } = s.ctx;
    await store.setQuota('default', { maxBytes: 5_000 });
    await store.setQuota('default', { maxBlobs: 7 });
    expect(await store.quotaOverrides('default')).toMatchObject({ maxBytes: 5_000, maxBlobs: 7 });
    await store.setQuota('default', { maxBytes: null });
    expect(await store.quotaOverrides('default')).toMatchObject({ maxBytes: null, maxBlobs: 7 });
  });

  it('caps log pages by bytes, always returning at least one blob', async () => {
    const alice = await createUser(s, 'alice');
    await s.ctx.store.setQuota(alice.user.id, { maxBlobBytes: 3 * 1024 * 1024 });
    const scope = s.ctx.store.forUser(alice.user.id);
    const device = (await s.ctx.store.deviceById(alice.deviceId))!;
    const big = Buffer.alloc(Math.floor(PAGE_BYTES * 0.6), 1);
    for (let i = 0; i < 3; i++) await scope.push({ docId: docId(), kind: 'changes', epoch: 1, deviceId: device.id, ciphertext: big });
    const first = await scope.pull(0, 500);
    expect(first.blobs.map((b) => b.seq)).toEqual([1]);
    expect(first.more).toBe(true);
    expect((await scope.pull(1, 500)).blobs.map((b) => b.seq)).toEqual([2]);
    expect(await scope.pull(2, 500)).toMatchObject({ more: false });
  });

  it('accepts a shrinking compaction when already over quota, but no growth', async () => {
    const alice = await createUser(s, 'alice');
    const c = await Client.connect(s, alice.accessToken);
    const doc = docId();
    for (let i = 0; i < 3; i++) await c.push({ docId: doc, ciphertext: fakeCiphertext(1000) });
    for (let i = 0; i < 3; i++) await c.next('ack');
    await s.ctx.store.setQuota(alice.user.id, { maxBytes: 2000 }); // admin lowers it below current usage
    await c.push({ docId: doc, kind: 'snapshot', coversSeq: 3, ciphertext: fakeCiphertext(2500) });
    expect((await c.next('ack')).seq).toBe(4); // 3000 → 2500: still over, but smaller
    await c.push({ docId: docId(), ciphertext: fakeCiphertext(100) });
    expect((await c.next('error')).code).toBe('quota_exceeded');
    c.close();
  });

  it('deleting a user removes their quota override', async () => {
    const { store } = s.ctx;
    const user = await store.createUser({ username: 'temp', passwordHash: null, role: 'user' });
    await store.setQuota(user.id, { maxBytes: 10 });
    await store.deleteUser(user.id);
    expect(await store.db.get('SELECT COUNT(*) AS n FROM quotas WHERE scope = ?', [user.id])).toEqual({ n: 0 });
  });

  it("doesn't register a socket that closed while its token was being checked", async () => {
    const alice = await createUser(s, 'alice');
    const c = await Client.open(s.wsUrl);
    c.send({ type: 'auth', token: alice.accessToken });
    c.ws.terminate();
    await settle(200);
    expect(s.ctx.hub.connectionCount()).toBe(0);
  });

  it('refuses cross-origin requests on percent-encoded paths', async () => {
    const encoded = s.wsUrl.replace('/v1/sync', '/%761/sync');
    await expect(Client.open(encoded, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
    const post = await s.app.inject({
      method: 'POST',
      url: '/%761/auth/login',
      headers: { origin: 'https://evil.example' },
      payload: { username: 'x', password: 'y', device: WEB },
    });
    expect(post.statusCode).toBe(403);
    expect(json(post).error.code).toBe('bad_origin');
  });

  it('sends security headers and the error shape for router-level errors', async () => {
    for (const url of [`/v1/devices/${'a'.repeat(300)}`, '/v1/%E0']) {
      const res = await s.app.inject({ method: 'DELETE', url, headers: bearer('x') });
      expect(res.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(res.headers['content-security-policy'], url).toContain("default-src 'self'");
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(json(res).error.code, url).toMatch(/bad_request|not_found|unauthorized/);
    }
  });
});

describe('blob size ceiling', () => {
  it('lets an admin raise one user above the default, up to the server ceiling', async () => {
    const s = await startServer({ maxBlobBytesCeiling: 2 * 1024 * 1024 });
    try {
      const alice = await createUser(s, 'alice');
      await expect(s.ctx.store.setQuota(alice.user.id, { maxBlobBytes: 3 * 1024 * 1024 })).rejects.toThrow(/server limit/);
      await s.ctx.store.setQuota(alice.user.id, { maxBlobBytes: 1536 * 1024 });
      const c = await Client.connect(s, alice.accessToken);
      await c.push({ docId: docId(), ciphertext: fakeCiphertext(1200 * 1024) }); // above the 1 MiB default
      expect((await c.next('ack')).seq).toBe(1);
      c.close();
    } finally {
      await s.close();
    }
  });
});

describe('backups and the signing key', () => {
  it("leave the signing key out, so a restored server can't honor tokens minted before", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickeez-keys-'));
    const config = loadConfig({}, { publicUrl: ORIGIN, argon2: { memoryCost: 1024, timeCost: 1 }, dataDir: dir });
    try {
      const liveDb = await openSqlite(path.join(dir, 'live.db'));
      const live = await buildApp(config, liveDb, { logger: false });
      const s = { ...live, wsUrl: '', close: () => live.app.close() } as TestServer;
      const alice = await createUser(s, 'alice');
      await backupDb(liveDb, path.join(dir, 'backup.db'));
      await live.app.close();

      const restoredDb = await openSqlite(path.join(dir, 'backup.db'));
      expect(await restoredDb.get('SELECT COUNT(*) AS n FROM server_keys')).toEqual({ n: 0 });
      const restored = await buildApp(config, restoredDb, { logger: false });
      try {
        expect((await restored.app.inject({ url: '/v1/me', headers: bearer(alice.accessToken) })).statusCode).toBe(401);
        const refreshed = await restored.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken: alice.refreshToken } });
        expect(refreshed.statusCode).toBe(200);
      } finally {
        await restored.app.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInvite } from '../src/admin.js';
import { backupDb, openSqlite } from '../src/db/db.js';
import { bearer, Client, createAdmin, createUser, docId, fakeCiphertext, json, MAC, PASSWORD, startServer, type TestServer } from './helpers.js';

describe('admin API', () => {
  let s: TestServer;
  let admin: { accessToken: string; user: { id: string } };
  let h: Record<string, string>;
  beforeEach(async () => {
    s = await startServer();
    await createAdmin(s);
    admin = json(await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'admin', password: PASSWORD, device: MAC } }));
    h = bearer(admin.accessToken);
  });
  afterEach(() => s.close());

  it('creates, lists and revokes invites without ever returning stored codes', async () => {
    const created = await s.app.inject({ method: 'POST', url: '/v1/admin/invites', headers: h, payload: { role: 'user', expiresInDays: 3 } });
    expect(created.statusCode).toBe(201);
    const invite = json(created);
    expect(invite.code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);

    const listed = json(await s.app.inject({ url: '/v1/admin/invites', headers: h })).invites;
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(invite.code);

    expect((await s.app.inject({ method: 'DELETE', url: `/v1/admin/invites/${invite.id}`, headers: h })).statusCode).toBe(204);
    const use = await s.app.inject({ method: 'POST', url: '/v1/accounts', payload: { invite: invite.code, username: 'alice', password: PASSWORD, device: MAC } });
    expect(json(use).error.code).toBe('invalid_invite');
  });

  it('disables, enables and deletes users; deleting wipes their data', async () => {
    const alice = await createUser(s, 'alice');
    const c = await Client.connect(s, alice.accessToken);
    await c.push({ docId: docId() });
    await c.next('ack');

    expect(json(await s.app.inject({ method: 'POST', url: `/v1/admin/users/${alice.user.id}/disable`, headers: h })).disabled).toBe(true);
    await c.closed;
    expect(json(await s.app.inject({ method: 'POST', url: `/v1/admin/users/alice/enable`, headers: h })).disabled).toBe(false);

    const users = json(await s.app.inject({ url: '/v1/admin/users', headers: h })).users;
    expect(users.find((u: { username: string }) => u.username === 'alice')).toMatchObject({ usedBlobs: 1, initialized: true, activeDevices: 1 });

    expect((await s.app.inject({ method: 'DELETE', url: `/v1/admin/users/${alice.user.id}`, headers: h })).statusCode).toBe(204);
    const db = s.ctx.store.db;
    for (const table of ['blobs', 'devices', 'key_envelopes', 'refresh_tokens']) {
      const col = table === 'refresh_tokens' ? 'device_id' : 'user_id';
      const value = table === 'refresh_tokens' ? alice.deviceId : alice.user.id;
      expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`, [value]))!.n, table).toBe(0);
    }
  });

  it('never disables or deletes the last active admin', async () => {
    const self = admin.user.id;
    expect(json(await s.app.inject({ method: 'POST', url: `/v1/admin/users/${self}/disable`, headers: h })).error.code).toBe('last_admin');
    expect(json(await s.app.inject({ method: 'DELETE', url: `/v1/admin/users/${self}`, headers: h })).error.code).toBe('last_admin');
    await createUser(s, 'second', { role: 'admin' });
    expect((await s.app.inject({ method: 'POST', url: `/v1/admin/users/${self}/disable`, headers: h })).statusCode).toBe(200);
  });

  it("revokes a user's device and closes its socket", async () => {
    const alice = await createUser(s, 'alice');
    const c = await Client.connect(s, alice.accessToken);
    const res = await s.app.inject({ method: 'DELETE', url: `/v1/admin/users/${alice.user.id}/devices/${alice.deviceId}`, headers: h });
    expect(res.statusCode).toBe(204);
    expect(await c.next('revoked')).toEqual({ type: 'revoked' });
  });

  it('records an audit trail of admin actions', async () => {
    await s.app.inject({ method: 'POST', url: '/v1/admin/invites', headers: h, payload: {} });
    expect((await s.ctx.store.auditFor(admin.user.id)).map((e) => e.event)).toEqual(expect.arrayContaining(['admin_create_invite', 'login', 'setup_completed']));
  });
});

describe('backups', () => {
  it('snapshots the database, and a restored copy gets new log IDs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickeez-backup-'));
    try {
      const live = await openSqlite(path.join(dir, 'live.db'));
      await live.exec(`INSERT INTO users (id, username, role, created_at, log_id, head_seq) VALUES ('u1', 'alice', 'user', 1, 'LOG-ORIGINAL', 7)`);
      await backupDb(live, path.join(dir, 'backup.db'));
      expect((await live.get<{ log_id: string }>("SELECT log_id FROM users WHERE id = 'u1'"))!.log_id).toBe('LOG-ORIGINAL');
      await live.close();

      const restored = await openSqlite(path.join(dir, 'backup.db'));
      const row = (await restored.get<{ log_id: string; head_seq: number }>("SELECT log_id, head_seq FROM users WHERE id = 'u1'"))!;
      expect(row.head_seq).toBe(7);
      expect(row.log_id).not.toBe('LOG-ORIGINAL');
      await restored.close();
      // Reopening again keeps the new log ID (the reset happens once).
      const again = await openSqlite(path.join(dir, 'backup.db'));
      expect((await again.get<{ log_id: string }>("SELECT log_id FROM users WHERE id = 'u1'"))!.log_id).toBe(row.log_id);
      await again.close();
      expect(fs.statSync(path.join(dir, 'backup.db')).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('logging', () => {
  it('never logs passwords, tokens, invite codes or ciphertext', async () => {
    let logs = '';
    const stream = new Writable({
      write(chunk, _enc, done) {
        logs += chunk.toString();
        done();
      },
    });
    const s = await startServer({}, { level: 'trace', stream });
    try {
      await createAdmin(s);
      const { code: invite } = await createInvite(s.ctx.store, { role: 'user', expiresInDays: 1, createdBy: null });
      await s.app.inject({ method: 'POST', url: '/v1/accounts', payload: { invite, username: 'alice', password: PASSWORD, device: MAC } });
      const alice = json(await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'alice', password: PASSWORD, device: MAC } }));
      await s.app.inject({
        method: 'PUT',
        url: '/v1/keys/envelopes',
        headers: bearer(alice.accessToken),
        payload: { epoch: 1, envelopes: [{ kind: 'recovery', envelope: fakeCiphertext(80) }] },
      });
      const ct = fakeCiphertext(400, 'z');
      const c = await Client.connect(s, alice.accessToken);
      await c.push({ docId: docId(), ciphertext: ct });
      await c.next('ack');
      await c.push({ docId: docId(), ciphertext: ct, epoch: 9 }); // rejected push
      await c.next('error');
      await c.pullAll();
      const refreshed = json(await s.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken: alice.refreshToken } }));
      await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'alice', password: `${PASSWORD}x`, device: MAC } });
      await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'alice', password: PASSWORD } }); // 400
      c.close();

      expect(logs.length).toBeGreaterThan(1000);
      const secrets = [PASSWORD, invite, alice.accessToken, alice.refreshToken, refreshed.accessToken, refreshed.refreshToken, ct.slice(0, 40)];
      for (const secret of secrets) expect(logs).not.toContain(secret);
    } finally {
      await s.close();
    }
  });
});

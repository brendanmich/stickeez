import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CloseCode } from '@stickeez/shared';
import { createInvite, createSetupLink, hashInviteCode } from '../src/admin.js';
import { REFRESH_GRACE_MS } from '../src/auth/tokens.js';
import { bearer, Client, createAdmin, createUser, json, loginWeb, MAC, ORIGIN, PASSWORD, startServer, WEB, type TestServer } from './helpers.js';

describe('first admin setup', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  const setup = (token: string, password = PASSWORD, username = 'admin') =>
    s.app.inject({ method: 'POST', url: '/v1/setup', payload: { token, username, password } });
  const tokenOf = (url: string) => new URL(url).hash.split('=')[1]!;

  it('creates an uninitialized admin once', async () => {
    const token = tokenOf((await createSetupLink(s.ctx.store)).url);
    const res = await setup(token);
    expect(res.statusCode).toBe(200);
    expect(json(res).user).toMatchObject({ username: 'admin', role: 'admin', initialized: false });
    expect((await setup(token)).statusCode).toBe(400);
  });

  it('refuses a second admin even with a fresh link', async () => {
    await createAdmin(s);
    const res = await setup(tokenOf((await createSetupLink(s.ctx.store)).url), PASSWORD, 'admin2');
    expect(res.statusCode).toBe(400);
  });

  it("rejects weak passwords without burning the link", async () => {
    const token = tokenOf((await createSetupLink(s.ctx.store)).url);
    for (const pw of ['short', 'aaaaaaaaaaaaaaaa', 'Password1234', '1qaz2wsx3edc', 'admin-is-me-forever']) {
      const res = await setup(token, pw);
      expect(res.statusCode, pw).toBe(400);
      expect(json(res).error.code).toBe('weak_password');
    }
    expect((await setup(token)).statusCode).toBe(200);
  });
});

describe('accounts', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  const create = (payload: object, headers: Record<string, string> = {}) =>
    s.app.inject({ method: 'POST', url: '/v1/accounts', payload, headers });
  const invite = async () => (await createInvite(s.ctx.store, { role: 'user', expiresInDays: 7, createdBy: null })).code;

  it('creates an account from a Mac with a single-use invite', async () => {
    const code = await invite();
    const res = await create({ invite: code.toLowerCase(), username: 'Alice', password: PASSWORD, device: MAC });
    expect(res.statusCode).toBe(201);
    const body = json(res);
    expect(body.user).toMatchObject({ username: 'alice', initialized: false });
    expect(body.refreshToken).toBeTypeOf('string');
    const again = await create({ invite: code, username: 'bob', password: PASSWORD, device: MAC });
    expect(json(again).error.code).toBe('invalid_invite');
  });

  it('refuses browsers and non-Mac devices', async () => {
    const code = await invite();
    const fromBrowser = await create({ invite: code, username: 'alice', password: PASSWORD, device: MAC }, { origin: ORIGIN });
    expect(json(fromBrowser).error.code).toBe('mac_required');
    const asWeb = await create({ invite: code, username: 'alice', password: PASSWORD, device: WEB });
    expect(json(asWeb).error.code).toBe('mac_required');
    expect(await s.ctx.store.usableInvite(hashInviteCode(code))).toBeDefined(); // refusals don't burn the invite
  });

  it('refuses bad, expired and revoked invites, and taken usernames', async () => {
    expect(json(await create({ invite: 'NOPE-NOPE', username: 'alice', password: PASSWORD, device: MAC })).error.code).toBe('invalid_invite');
    const expired = await createInvite(s.ctx.store, { role: 'user', expiresInDays: 1, createdBy: null }, Date.now() - 2 * 86_400_000);
    expect(json(await create({ invite: expired.code, username: 'alice', password: PASSWORD, device: MAC })).error.code).toBe('invalid_invite');
    const revoked = await createInvite(s.ctx.store, { role: 'user', expiresInDays: 1, createdBy: null });
    await s.ctx.store.revokeInvite(revoked.id);
    expect(json(await create({ invite: revoked.code, username: 'alice', password: PASSWORD, device: MAC })).error.code).toBe('invalid_invite');
    await createUser(s, 'alice');
    expect(json(await create({ invite: await invite(), username: 'alice', password: PASSWORD, device: MAC })).error.code).toBe('username_taken');
  });

  it('only a Mac can initialize keys, and the web is refused until then', async () => {
    const mac = await createUser(s, 'alice', { initialize: false });
    const webLogin = () =>
      s.app.inject({ method: 'POST', url: '/v1/auth/login', headers: { origin: ORIGIN }, payload: { username: 'alice', password: PASSWORD, device: WEB } });
    expect(json(await webLogin()).error.code).toBe('account_uninitialized');

    const put = (token: string, envelopes: object[], epoch = 1) =>
      s.app.inject({ method: 'PUT', url: '/v1/keys/envelopes', headers: bearer(token), payload: { epoch, envelopes } });
    const recovery = { kind: 'recovery', envelope: 'AAAA' };
    expect(json(await put(mac.accessToken, [recovery], 2)).error.code).toBe('wrong_epoch');
    expect((await put(mac.accessToken, [{ kind: 'device', deviceId: mac.deviceId, envelope: 'AAAA' }])).statusCode).toBe(400);
    const ok = await put(mac.accessToken, [recovery]);
    expect(json(ok)).toEqual({ epoch: 1, initialized: true });
    expect((await webLogin()).statusCode).toBe(200);

    // A retry with the same recovery envelope is fine; a different one (a second Mac racing the
    // first) would make the saved recovery key useless, so it's refused.
    expect(json(await put(mac.accessToken, [recovery]))).toEqual({ epoch: 1, initialized: false });
    expect(json(await put(mac.accessToken, [{ kind: 'recovery', envelope: 'BBBB' }])).error.code).toBe('already_initialized');
  });
});

describe('password sign-in', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
    await createUser(s, 'alice');
  });
  afterEach(() => s.close());

  const login = (username: string, password: string) =>
    s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username, password, device: MAC } });

  it('gives the same answer for unknown users and wrong passwords', async () => {
    const unknown = json(await login('nobody', PASSWORD));
    const wrong = json(await login('alice', 'wrong-password-123'));
    expect(unknown).toEqual(wrong);
    expect(wrong.error.code).toBe('invalid_credentials');
  });

  it('locks a username after repeated failures', async () => {
    for (let i = 0; i < 5; i++) expect((await login('alice', 'wrong-password-123')).statusCode).toBe(401);
    const locked = await login('alice', PASSWORD);
    expect(locked.statusCode).toBe(429);
    expect((await login('bob-other', 'x'.repeat(12))).statusCode).toBe(401); // other usernames unaffected
  });

  it('rejects disabled users, including their existing tokens', async () => {
    const session = json(await login('alice', PASSWORD));
    await s.ctx.store.setDisabled(session.user.id, true);
    expect((await login('alice', PASSWORD)).statusCode).toBe(403);
    expect((await s.app.inject({ url: '/v1/me', headers: bearer(session.accessToken) })).statusCode).toBe(401);
  });

  it('enforces the device limit', async () => {
    await s.ctx.store.setQuota('default', { maxDevices: 2 });
    expect((await login('alice', PASSWORD)).statusCode).toBe(200);
    const third = await login('alice', PASSWORD);
    expect(json(third).error.code).toBe('device_limit');
  });
});

describe('refresh tokens', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  const refresh = (refreshToken: string) => s.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken } });

  it('rotates on every use', async () => {
    const mac = await createUser(s, 'alice');
    const r1 = json(await refresh(mac.refreshToken!));
    expect(r1.refreshToken).not.toBe(mac.refreshToken);
    expect(r1.deviceId).toBe(mac.deviceId);
    const r2 = await refresh(r1.refreshToken);
    expect(r2.statusCode).toBe(200);
  });

  it('lets a client whose refresh response was lost retry, and kills the lost token', async () => {
    const mac = await createUser(s, 'alice');
    const lost = json(await refresh(mac.refreshToken!)); // the client never received this
    const retry = await refresh(mac.refreshToken!);
    expect(retry.statusCode).toBe(200);
    const fresh = json(retry);
    expect(fresh.refreshToken).not.toBe(lost.refreshToken);
    expect((await s.ctx.store.deviceById(mac.deviceId))!.state).toBe('active');
    expect((await refresh(fresh.refreshToken)).statusCode).toBe(200);

    // Whoever holds the replaced token (it never reached the real client) is treated as a thief.
    expect((await refresh(lost.refreshToken)).statusCode).toBe(401);
    expect((await s.ctx.store.deviceById(mac.deviceId))!.state).toBe('revoked');
  });

  it('treats a retry as theft once the successor has been used', async () => {
    const mac = await createUser(s, 'alice');
    const next = json(await refresh(mac.refreshToken!));
    expect((await refresh(next.refreshToken)).statusCode).toBe(200);
    expect((await refresh(mac.refreshToken!)).statusCode).toBe(401);
    expect((await s.ctx.store.deviceById(mac.deviceId))!.state).toBe('revoked');
  });

  it('revokes the whole family and the device when an old token is reused', async () => {
    const mac = await createUser(s, 'alice');
    const socket = await Client.connect(s, mac.accessToken);
    const next = json(await refresh(mac.refreshToken!));

    // The stolen original comes back after the grace window.
    const outcome = await s.ctx.tokens.rotate(mac.refreshToken!, Date.now() + REFRESH_GRACE_MS + 1000);
    expect(outcome).toMatchObject({ ok: false, reason: 'reuse' });
    s.ctx.hub.closeDevice(mac.user.id, mac.deviceId);

    expect((await refresh(next.refreshToken)).statusCode).toBe(401); // the legitimate newest token dies too
    expect((await s.ctx.store.deviceById(mac.deviceId))!.state).toBe('revoked');
    expect((await s.app.inject({ url: '/v1/me', headers: bearer(next.accessToken) })).statusCode).toBe(401);
    expect((await socket.closed).code).toBe(CloseCode.Unauthorized);
  });

  it('reuse through the HTTP route also closes sockets and is audited', async () => {
    const mac = await createUser(s, 'alice');
    const socket = await Client.connect(s, mac.accessToken);
    await refresh(mac.refreshToken!);
    const row = (await s.ctx.store.refreshByHash((await import('../src/util.js')).sha256(mac.refreshToken!)))!;
    await s.ctx.store.db.run('UPDATE refresh_tokens SET used_at = ? WHERE id = ?', [Date.now() - REFRESH_GRACE_MS - 1, row.id]);

    expect((await refresh(mac.refreshToken!)).statusCode).toBe(401);
    expect(await socket.next('revoked')).toEqual({ type: 'revoked' });
    expect((await socket.closed).code).toBe(CloseCode.Unauthorized);
    expect((await s.ctx.store.auditFor(mac.user.id)).map((e) => e.event)).toContain('refresh_reuse');
  });

  it('web refresh uses the HttpOnly cookie and needs a same-origin request', async () => {
    await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    expect(web.refreshToken).toBeUndefined();
    const cookies = { stickeez_refresh: web.cookie };

    const noOrigin = await s.app.inject({ method: 'POST', url: '/v1/auth/refresh', cookies });
    expect(json(noOrigin).error.code).toBe('bad_origin');
    const crossOrigin = await s.app.inject({ method: 'POST', url: '/v1/auth/refresh', cookies, headers: { origin: 'https://evil.example' } });
    expect(crossOrigin.statusCode).toBe(403);

    const ok = await s.app.inject({ method: 'POST', url: '/v1/auth/refresh', cookies, headers: { origin: ORIGIN } });
    expect(ok.statusCode).toBe(200);
    const cookie = ok.cookies.find((c) => c.name === 'stickeez_refresh')!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/v1/auth' });
    expect(cookie.value).not.toBe(web.cookie);
  });

  it('logout revokes the device and closes its sockets', async () => {
    const mac = await createUser(s, 'alice');
    const socket = await Client.connect(s, mac.accessToken);
    const res = await s.app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(mac.accessToken) });
    expect(res.statusCode).toBe(204);
    expect((await socket.closed).code).toBe(CloseCode.Unauthorized);
    expect((await refresh(mac.refreshToken!)).statusCode).toBe(401);
  });
});

describe('password reset links', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  it('sets a new password once', async () => {
    await createAdmin(s);
    const admin = json(
      await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'admin', password: PASSWORD, device: MAC } }),
    );
    const alice = await createUser(s, 'alice');
    const link = json(
      await s.app.inject({ method: 'POST', url: `/v1/admin/users/${alice.user.id}/reset-password`, headers: bearer(admin.accessToken) }),
    );
    const token = new URL(link.url).hash.split('=')[1];
    const newPassword = 'teal-Harbor-9-silent-comet';
    const set = (password: string) => s.app.inject({ method: 'POST', url: '/v1/auth/set-password', payload: { token, password } });
    expect(json(await set('alice-in-wonderland')).error.code).toBe('weak_password'); // contains the username
    expect((await set(newPassword)).statusCode).toBe(204);
    expect((await set(newPassword)).statusCode).toBe(400);
    const login = await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'alice', password: newPassword, device: MAC } });
    expect(login.statusCode).toBe(200);
  });
});

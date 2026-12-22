// Pairing a phone (§8.4) through the server, with the real crypto on both ends (spec §5).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  approvePairing,
  b64u,
  fromB64u,
  generateKeyPair,
  openPairing,
  pairingJoinTag,
  randomBytes,
  randomPairingSecret,
  verifyPairingJoin,
} from '@stickeez/crypto';
import { PAIRING_MAX_FAILURES, type SessionRes } from '@stickeez/shared';
import { bearer, createUser, json, loginWeb, ORIGIN, startServer, type TestServer } from './helpers.js';

describe('pairing', () => {
  let s: TestServer;
  let mac: SessionRes;
  beforeEach(async () => {
    s = await startServer();
    mac = await createUser(s, 'alice');
  });
  afterEach(() => s.close());

  const post = (url: string, payload?: object, token?: string) =>
    s.app.inject({ method: 'POST', url, headers: { origin: ORIGIN, ...(token ? bearer(token) : {}) }, ...(payload ? { payload } : {}) });
  const macPost = (url: string, payload?: object, token = mac.accessToken) =>
    s.app.inject({ method: 'POST', url, headers: bearer(token), ...(payload ? { payload } : {}) });
  const status = (id: string, token = mac.accessToken) => s.app.inject({ method: 'GET', url: `/v1/pairing/${id}`, headers: bearer(token) });

  async function start() {
    const res = await macPost('/v1/pairing');
    expect(res.statusCode).toBe(201);
    return json<{ pairingId: string; lookup: number; expiresAt: number }>(res);
  }

  async function phoneJoins(pairingId: string, secret: Uint8Array) {
    const phone = await generateKeyPair();
    const tag = await pairingJoinTag(secret, pairingId, phone.publicKey);
    const res = await post(`/v1/pairing/${pairingId}/join`, { phonePub: b64u(phone.publicKey), tag: b64u(tag), name: 'iPhone' });
    return { phone, res, claimToken: res.statusCode === 200 ? json(res).claimToken as string : '' };
  }

  it('pairs a phone with the typed code: the Mac verifies it, and only then does the phone get a session', async () => {
    const ak = randomBytes(32);
    const userId = mac.user.id;
    const secret = randomPairingSecret('code');
    const { pairingId, lookup } = await start();
    expect(lookup).toBeLessThan(1 << 20);

    // Phone: the typed code's lookup ID → pairingId, then join.
    expect(json(await post('/v1/pairing/resolve', { lookup }))).toEqual({ pairingId });
    const { phone, res, claimToken } = await phoneJoins(pairingId, secret);
    expect(res.statusCode).toBe(200);
    expect(json(await post('/v1/pairing/claim', { claimToken }))).toEqual({ state: 'waiting' });
    // A second phone can't join meanwhile.
    expect((await phoneJoins(pairingId, secret)).res.statusCode).toBe(409);

    // Mac: sees the join, checks the tag, approves.
    const seen = json(await status(pairingId));
    expect(seen).toMatchObject({ state: 'joined', name: 'iPhone' });
    expect(await verifyPairingJoin(secret, pairingId, fromB64u(seen.phonePub), fromB64u(seen.tag))).toBe(true);
    const approval = await approvePairing({ secret, pairingId, phonePub: fromB64u(seen.phonePub), userId, epoch: 1 }, ak);
    const approve = await macPost(`/v1/pairing/${pairingId}/approve`, { ephPub: b64u(approval.ephPub), envelope: b64u(approval.envelope), tag: b64u(approval.tag) });
    expect(approve.statusCode).toBe(200);

    // Phone: collects the approval and a web session (refresh token as a cookie only).
    const claim = await post('/v1/pairing/claim', { claimToken });
    const result = json(claim);
    expect(result.state).toBe('approved');
    expect(result.session.refreshToken).toBeUndefined();
    expect(claim.cookies.some((c) => c.name === 'stickeez_refresh')).toBe(true);
    const opened = await openPairing(
      { secret, pairingId, phone },
      { ephPub: fromB64u(result.ephPub), envelope: fromB64u(result.envelope), tag: fromB64u(result.tag) },
    );
    expect(opened).toEqual({ epoch: 1, userId, ak });

    // The phone is now an active web device that can read the log; the pairing is spent.
    const log = await s.app.inject({ method: 'GET', url: '/v1/log', headers: bearer(result.session.accessToken) });
    expect(log.statusCode).toBe(200);
    const devices = json(await s.app.inject({ method: 'GET', url: '/v1/devices', headers: bearer(mac.accessToken) })).devices;
    expect(devices.find((d: any) => d.id === result.session.deviceId)).toMatchObject({ kind: 'web', name: 'iPhone', state: 'active' });
    expect((await post('/v1/pairing/resolve', { lookup })).statusCode).toBe(404);
    expect(json(await status(pairingId)).state).toBe('done');

    // The answer can get lost (the phone was suspended): claiming again gets the same device, not a
    // second one. Closing the Mac's window now doesn't undo it.
    await s.app.inject({ method: 'DELETE', url: `/v1/pairing/${pairingId}`, headers: bearer(mac.accessToken) });
    const again = json(await post('/v1/pairing/claim', { claimToken }));
    expect(again).toMatchObject({ state: 'approved', envelope: result.envelope, session: { deviceId: result.session.deviceId } });
    const after = json(await s.app.inject({ method: 'GET', url: '/v1/devices', headers: bearer(mac.accessToken) })).devices;
    expect(after.filter((d: any) => d.kind === 'web')).toHaveLength(1);
    // Not once the device is revoked, or the pairing has expired.
    await s.ctx.store.revokeDevice(result.session.deviceId);
    expect(json(await post('/v1/pairing/claim', { claimToken }))).toEqual({ state: 'refused' });
  });

  it('refuses a join up front when the account has no room for another device, or is disabled', async () => {
    await s.ctx.store.setQuota(mac.user.id, { maxDevices: 1 });
    const { pairingId } = await start();
    const full = await phoneJoins(pairingId, randomPairingSecret('code'));
    expect(json(full.res).error.code).toBe('device_limit');
    await s.ctx.store.setQuota(mac.user.id, { maxDevices: null });
    await s.ctx.store.setDisabled(mac.user.id, true);
    expect((await phoneJoins(pairingId, randomPairingSecret('code'))).res.statusCode).toBe(403);
  });

  it(`reopens after a wrong secret, and closes for good after ${PAIRING_MAX_FAILURES}`, async () => {
    const { pairingId, lookup } = await start();
    for (let i = 1; i <= PAIRING_MAX_FAILURES; i++) {
      const { claimToken } = await phoneJoins(pairingId, randomPairingSecret('code')); // a guess
      const res = json(await macPost(`/v1/pairing/${pairingId}/reject`));
      expect(res.state).toBe(i < PAIRING_MAX_FAILURES ? 'open' : 'failed');
      expect(json(await post('/v1/pairing/claim', { claimToken }))).toEqual({ state: 'refused' });
    }
    expect((await post('/v1/pairing/resolve', { lookup })).statusCode).toBe(404);
    expect((await phoneJoins(pairingId, randomPairingSecret('code'))).res.statusCode).toBe(409);
  });

  it('only the Mac that started a pairing sees or approves it, and only a Mac can start one', async () => {
    const { pairingId } = await start();
    const web = await loginWeb(s, 'alice');
    expect((await macPost('/v1/pairing', undefined, web.accessToken)).statusCode).toBe(403);
    expect((await status(pairingId, web.accessToken)).statusCode).toBe(404);
    const bob = await createUser(s, 'bob');
    expect((await status(pairingId, bob.accessToken)).statusCode).toBe(404);
    expect((await macPost(`/v1/pairing/${pairingId}/reject`, undefined, bob.accessToken)).statusCode).toBe(404);
    // Approving before any phone joined is refused.
    const fake = { ephPub: b64u(randomBytes(65)), envelope: b64u(randomBytes(80)), tag: b64u(randomBytes(32)) };
    expect((await macPost(`/v1/pairing/${pairingId}/approve`, fake)).statusCode).toBe(409);
    expect((await post('/v1/pairing')).statusCode).toBe(401); // no session
  });

  it('refuses joins after the pairing expired or was cancelled', async () => {
    const old = await s.ctx.store.startPairing(mac.user.id, mac.deviceId, Date.now() - 11 * 60_000);
    expect((await post('/v1/pairing/resolve', { lookup: old.lookup })).statusCode).toBe(404);
    expect((await phoneJoins(old.id, randomPairingSecret('code'))).res.statusCode).toBe(409);

    const { pairingId } = await start();
    expect((await s.app.inject({ method: 'DELETE', url: `/v1/pairing/${pairingId}`, headers: bearer(mac.accessToken) })).statusCode).toBe(204);
    expect((await phoneJoins(pairingId, randomPairingSecret('qr'))).res.statusCode).toBe(409);
  });
});

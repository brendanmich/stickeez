// Phase 1 exit: user A can't pull, push into, or purge user B's docs, even with guessed IDs.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearer, Client, createUser, docId, fakeCiphertext, json, loginWeb, settle, startServer, type TestServer } from './helpers.js';

describe('cross-user isolation', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  it('keeps each user in their own log, even for the same docId', async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    const a = await Client.connect(s, alice.accessToken);
    const b = await Client.connect(s, bob.accessToken);
    const shared = docId(); // bob's doc ID, "guessed" by alice

    const bobCt = fakeCiphertext(300, 'b');
    b.push({ docId: shared, ciphertext: bobCt });
    expect((await b.next('ack')).seq).toBe(1);

    const aliceCt = fakeCiphertext(300, 'a');
    a.push({ docId: shared, ciphertext: aliceCt });
    expect((await a.next('ack')).seq).toBe(1); // alice's own sequence, not bob's

    const aliceLog = await a.pullAll();
    expect(aliceLog).toHaveLength(1);
    expect(aliceLog[0]!.ciphertext).toBe(aliceCt);

    const bobLog = await b.pullAll();
    expect(bobLog).toHaveLength(1);
    expect(bobLog[0]!.ciphertext).toBe(bobCt);

    // Pulling from any cursor never reaches the other user's blobs.
    for (const after of [0, 1, 1000]) {
      const res = await s.app.inject({ url: `/v1/log?after=${after}`, headers: bearer(alice.accessToken) });
      expect(json(res).blobs.every((x: { ciphertext: string }) => x.ciphertext !== bobCt)).toBe(true);
    }
    a.close();
    b.close();
  });

  it("purging a guessed docId removes only the caller's blobs", async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    const a = await Client.connect(s, alice.accessToken);
    const b = await Client.connect(s, bob.accessToken);
    const shared = docId();
    b.push({ docId: shared });
    b.push({ docId: shared });
    await b.next('ack');
    await b.next('ack');

    a.send({ type: 'purge', docId: shared });
    expect(await a.next('purged')).toMatchObject({ docId: shared, removed: 0 });
    expect(await b.pullAll()).toHaveLength(2);
    expect((await s.ctx.store.userById(bob.user.id))!.used_blobs).toBe(2);
    a.close();
    b.close();
  });

  it("a snapshot naming another user's docId compacts nothing of theirs", async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    const a = await Client.connect(s, alice.accessToken);
    const b = await Client.connect(s, bob.accessToken);
    const shared = docId();
    for (let i = 0; i < 3; i++) await b.push({ docId: shared, ciphertext: fakeCiphertext(500) });
    for (let i = 0; i < 3; i++) await b.next('ack');
    await a.push({ docId: shared });
    await a.next('ack');
    await a.push({ docId: shared, kind: 'snapshot', coversSeq: 1 });
    await a.next('ack');
    expect(await b.pullAll()).toHaveLength(3);
    expect(await s.ctx.store.userById(bob.user.id)).toMatchObject({ used_blobs: 3, used_bytes: 1500 });
    a.close();
    b.close();
  });

  it("can't remove another user's passkey or wrap keys for it", async () => {
    await createUser(s, 'alice');
    const alice = await loginWeb(s, 'alice');
    const bob = await createUser(s, 'bob');
    const bobCred = 'Ym9icy1wYXNza2V5LWlk';
    await s.ctx.store.forUser(bob.user.id).addPasskey({ credentialId: bobCred, publicKey: new Uint8Array(65), counter: 0, backedUp: false, deviceId: bob.deviceId });
    const h = bearer(alice.accessToken);
    expect((await s.app.inject({ method: 'DELETE', url: `/v1/passkeys/${bobCred}`, headers: h })).statusCode).toBe(404);
    const wrap = await s.app.inject({
      method: 'PUT',
      url: '/v1/keys/envelopes',
      headers: h,
      payload: { epoch: 1, envelopes: [{ kind: 'passkey_prf', credentialId: bobCred, envelope: fakeCiphertext(80) }] },
    });
    expect(wrap.statusCode).toBe(400);
    expect(await s.ctx.store.forUser(bob.user.id).passkeys()).toHaveLength(1);
  });

  it("doesn't relay pushes to another user's devices", async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    const aliceWeb = await loginWeb(s, 'alice');
    const bobWeb = await loginWeb(s, 'bob');
    const a = await Client.connect(s, alice.accessToken);
    const aPhone = await Client.connect(s, aliceWeb.accessToken);
    const bPhone = await Client.connect(s, bobWeb.accessToken);
    void bob;

    a.push({ docId: docId() });
    await a.next('ack');
    const live = await aPhone.next('blobs');
    expect(live.live).toBe(true);
    await settle();
    expect(bPhone.messages.filter((m) => m.type === 'blobs')).toHaveLength(0);
    for (const c of [a, aPhone, bPhone]) c.close();
  });

  it("can't revoke, list or wrap keys for another user's devices", async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    const h = bearer(alice.accessToken);

    const revoke = await s.app.inject({ method: 'DELETE', url: `/v1/devices/${bob.deviceId}`, headers: h });
    expect(revoke.statusCode).toBe(404);
    expect((await s.ctx.store.deviceById(bob.deviceId))!.state).toBe('active');

    const devices = json((await s.app.inject({ url: '/v1/devices', headers: h }))).devices;
    expect(devices.map((d: { id: string }) => d.id)).toEqual([alice.deviceId]);

    const wrap = await s.app.inject({
      method: 'PUT',
      url: '/v1/keys/envelopes',
      headers: h,
      payload: { epoch: 1, envelopes: [{ kind: 'device', deviceId: bob.deviceId, envelope: fakeCiphertext(80) }] },
    });
    expect(wrap.statusCode).toBe(400);

    const envs = json(await s.app.inject({ url: '/v1/keys/envelopes', headers: h }));
    expect(envs.envelopes).toHaveLength(1);
    const bobEnvs = await s.ctx.store.forUser(bob.user.id).envelopes(1);
    expect(envs.envelopes[0].envelope).not.toBe(bobEnvs[0]!.envelope);
  });

  it("can't use another user's access token device ID with a forged subject", async () => {
    const alice = await createUser(s, 'alice');
    const bob = await createUser(s, 'bob');
    // A validly signed token for bob's device but alice's user ID must be refused.
    const forged = await s.ctx.tokens.signAccess(alice.user.id, bob.deviceId);
    const res = await s.app.inject({ url: '/v1/me', headers: bearer(forged.token) });
    expect(res.statusCode).toBe(401);
  });

  it('keeps non-admins out of the admin API', async () => {
    const alice = await createUser(s, 'alice');
    for (const [method, url] of [
      ['GET', '/v1/admin/users'],
      ['POST', '/v1/admin/invites'],
      ['GET', '/v1/admin/quota'],
    ] as const) {
      const res = await s.app.inject({ method, url, headers: bearer(alice.accessToken), payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode, url).toBe(403);
    }
  });
});

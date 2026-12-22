import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CloseCode } from '@stickeez/shared';
import { Client, createUser, docId, fakeCiphertext, loginWeb, settle, startServer, type TestServer } from './helpers.js';

describe('sync socket', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  it('pings sockets to keep them open, and drops ones that stop answering', async () => {
    const quick = await startServer({ syncPingIntervalMs: 100 });
    try {
      const mac = await createUser(quick, 'alice');
      const alive = await Client.connect(quick, mac.accessToken); // ws answers pings by itself
      let pings = 0;
      alive.ws.on('ping', () => pings++);
      const silent = await Client.open(quick.wsUrl, {}, { autoPong: false });
      silent.send({ type: 'auth', token: mac.accessToken });
      expect((await silent.closed).code).toBe(1006); // terminated, no close frame
      await settle(350);
      expect(pings).toBeGreaterThanOrEqual(2);
      expect(alive.ws.readyState).toBe(alive.ws.OPEN);
      alive.close();
    } finally {
      await quick.close();
    }
  });

  it('closes sockets that never authenticate', async () => {
    const c = await Client.open(s.wsUrl);
    expect((await c.closed).code).toBe(CloseCode.AuthTimeout);
  });

  it('requires auth first and well-formed messages', async () => {
    const early = await Client.open(s.wsUrl);
    early.send({ type: 'pull', after: 0 });
    expect((await early.closed).code).toBe(CloseCode.Unauthorized);

    const garbage = await Client.open(s.wsUrl);
    garbage.ws.send('not json');
    expect((await garbage.closed).code).toBe(CloseCode.BadMessage);

    const badToken = await Client.open(s.wsUrl);
    badToken.send({ type: 'auth', token: 'nope' });
    expect((await badToken.closed).code).toBe(CloseCode.Unauthorized);
  });

  it('says hello with the log position and key epoch', async () => {
    const mac = await createUser(s, 'alice');
    const c = await Client.open(s.wsUrl);
    c.send({ type: 'auth', token: mac.accessToken });
    const hello = await c.next('hello');
    expect(hello).toMatchObject({ headSeq: 0, keyEpoch: 1, deviceId: mac.deviceId });
    expect(hello.logId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    c.close();
  });

  it('acks pushes, relays them live to other devices, and pages the log', async () => {
    const mac = await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    const m = await Client.connect(s, mac.accessToken);
    const phone = await Client.connect(s, web.accessToken);
    const doc = docId();
    const ct = fakeCiphertext(500);

    const clientId = await m.push({ docId: doc, ciphertext: ct });
    expect(await m.next('ack')).toEqual({ type: 'ack', clientId, seq: 1 });
    const live = await phone.next('blobs');
    expect(live).toEqual({ type: 'blobs', live: true, blobs: [{ seq: 1, docId: doc, kind: 'changes', epoch: 1, deviceId: mac.deviceId, ciphertext: ct }] });
    await settle();
    expect(m.messages.filter((x) => x.type === 'blobs')).toHaveLength(0); // the sender doesn't get its own push

    for (let i = 0; i < 4; i++) await m.push({ docId: doc });
    for (let i = 0; i < 4; i++) await m.next('ack');
    for (let i = 0; i < 4; i++) expect((await phone.next('blobs')).live).toBe(true);

    phone.send({ type: 'pull', after: 0, limit: 2 });
    expect((await phone.next('blobs')).blobs.map((b) => b.seq)).toEqual([1, 2]);
    await settle();
    expect(phone.messages.some((x) => x.type === 'caughtUp')).toBe(false); // more pages remain
    phone.send({ type: 'pull', after: 2, limit: 10 });
    expect((await phone.next('blobs')).blobs.map((b) => b.seq)).toEqual([3, 4, 5]);
    expect(await phone.next('caughtUp')).toEqual({ type: 'caughtUp', seq: 5 });
    m.close();
    phone.close();
  });

  it('sends live blobs only to connections that have pulled to the head', async () => {
    const mac = await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    const m = await Client.connect(s, mac.accessToken);
    const doc = docId();
    for (let i = 0; i < 3; i++) await m.push({ docId: doc });
    for (let i = 0; i < 3; i++) await m.next('ack');

    // The phone pulls one page of three; a push arriving meanwhile must not overtake the rest.
    const phone = await Client.connect(s, web.accessToken, { live: false });
    phone.send({ type: 'pull', after: 0, limit: 1 });
    expect((await phone.next('blobs')).blobs.map((b) => b.seq)).toEqual([1]);
    await m.push({ docId: doc });
    await m.next('ack');
    await settle();
    expect(phone.messages.filter((x) => x.type === 'blobs')).toHaveLength(0);

    phone.send({ type: 'pull', after: 1 });
    expect((await phone.next('blobs')).blobs.map((b) => b.seq)).toEqual([2, 3, 4]);
    expect(await phone.next('caughtUp')).toEqual({ type: 'caughtUp', seq: 4 });

    // Now live.
    await m.push({ docId: doc });
    expect((await phone.next('blobs')).blobs.map((b) => b.seq)).toEqual([5]);
    m.close();
    phone.close();
  });

  it('compacts a doc when a snapshot covers its earlier blobs', async () => {
    const mac = await createUser(s, 'alice');
    const c = await Client.connect(s, mac.accessToken);
    const doc = docId();
    const other = docId();
    for (const d of [doc, doc, other, doc]) await c.push({ docId: d, ciphertext: fakeCiphertext(1000) });
    for (let i = 0; i < 4; i++) await c.next('ack');
    expect(await s.ctx.store.userById(mac.user.id)).toMatchObject({ used_blobs: 4, used_bytes: 4000 });

    await c.push({ docId: doc, kind: 'snapshot', coversSeq: 4, ciphertext: fakeCiphertext(1500) });
    expect((await c.next('ack')).seq).toBe(5);
    const log = await c.pullAll();
    expect(log.map((b) => [b.seq, b.docId === doc ? 'doc' : 'other', b.kind])).toEqual([
      [3, 'other', 'changes'],
      [5, 'doc', 'snapshot'],
    ]);
    expect(await s.ctx.store.userById(mac.user.id)).toMatchObject({ used_blobs: 2, used_bytes: 2500, head_seq: 5 });

    // A later snapshot replaces the earlier one.
    await c.push({ docId: doc, kind: 'snapshot', coversSeq: 5, ciphertext: fakeCiphertext(1200) });
    await c.next('ack');
    expect((await c.pullAll()).map((b) => b.seq)).toEqual([3, 6]);

    c.send({ type: 'purge', docId: doc });
    expect(await c.next('purged')).toEqual({ type: 'purged', docId: doc, removed: 1 });
    expect(await s.ctx.store.userById(mac.user.id)).toMatchObject({ used_blobs: 1, used_bytes: 1000 });
    c.close();
  });

  it('rejects coversSeq on changes, and coversSeq ahead of the log', async () => {
    const mac = await createUser(s, 'alice');
    const c = await Client.connect(s, mac.accessToken);
    const a = await c.push({ docId: docId(), coversSeq: 0 });
    expect(await c.next('error')).toMatchObject({ clientId: a, code: 'bad_request' });
    const b = await c.push({ docId: docId(), kind: 'snapshot', coversSeq: 99 });
    expect(await c.next('error')).toMatchObject({ clientId: b, code: 'bad_request' });
    c.close();
  });

  it('refuses pushes before keys exist and with a stale epoch', async () => {
    const fresh = await createUser(s, 'bob', { initialize: false });
    const c1 = await Client.connect(s, fresh.accessToken);
    await c1.push({ docId: docId() });
    expect((await c1.next('error')).code).toBe('account_uninitialized');

    const mac = await createUser(s, 'alice');
    const c2 = await Client.connect(s, mac.accessToken);
    await c2.push({ docId: docId(), epoch: 2 });
    expect((await c2.next('error')).code).toBe('wrong_epoch');
    c1.close();
    c2.close();
  });

  it('lets a device re-authenticate in place, but not as another device', async () => {
    const mac = await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    // Start with a token that expires in ~1 s, then extend it before it runs out.
    const ttl = s.ctx.config.accessTokenTtlSec * 1000;
    const short = await s.ctx.tokens.signAccess(mac.user.id, mac.deviceId, Date.now() - ttl + 1000);
    const c = await Client.connect(s, short.token);
    const fresh = await s.ctx.tokens.signAccess(mac.user.id, mac.deviceId);
    c.send({ type: 'auth', token: fresh.token });
    await settle(1500); // past the original expiry
    await c.push({ docId: docId() });
    expect((await c.next('ack')).seq).toBe(1);

    c.send({ type: 'auth', token: web.accessToken });
    expect((await c.closed).code).toBe(CloseCode.Unauthorized);
  });

  it('closes when the access token expires', async () => {
    const mac = await createUser(s, 'alice');
    const short = await s.ctx.tokens.signAccess(mac.user.id, mac.deviceId, Date.now() - s.ctx.config.accessTokenTtlSec * 1000 + 1500);
    const c = await Client.connect(s, short.token);
    expect((await c.closed).code).toBe(CloseCode.Unauthorized);
  });

  it('notices revocations and disables made outside the socket (e.g. by the CLI)', async () => {
    const mac = await createUser(s, 'alice');
    const c = await Client.connect(s, mac.accessToken);
    await s.ctx.store.setDisabled(mac.user.id, true); // no hub call, like the CLI
    c.send({ type: 'pull', after: 0 });
    expect((await c.closed).code).toBe(CloseCode.Unauthorized);
  });

  it('closes a device revoked through the API with a revoked message', async () => {
    const mac = await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    const phone = await Client.connect(s, web.accessToken);
    const res = await s.app.inject({ method: 'DELETE', url: `/v1/devices/${web.deviceId}`, headers: { authorization: `Bearer ${mac.accessToken}` } });
    expect(res.statusCode).toBe(204);
    expect(await phone.next('revoked')).toEqual({ type: 'revoked' });
    expect((await phone.closed).code).toBe(CloseCode.Unauthorized);
  });
});

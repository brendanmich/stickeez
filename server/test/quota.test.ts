// Phase 1 exit: quotas are enforced.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdmin, bearer, Client, createUser, docId, fakeCiphertext, json, MAC, PASSWORD, startServer, type TestServer } from './helpers.js';

describe('quotas', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  it('rejects blobs over the size limit', async () => {
    const mac = await createUser(s, 'alice');
    await s.ctx.store.setQuota(mac.user.id, { maxBlobBytes: 1000 });
    const c = await Client.connect(s, mac.accessToken);
    await c.push({ docId: docId(), ciphertext: fakeCiphertext(1001) });
    expect((await c.next('error')).code).toBe('blob_too_large');
    await c.push({ docId: docId(), ciphertext: fakeCiphertext(1000) });
    expect((await c.next('ack')).seq).toBe(1);
    c.close();
  });

  it('rejects pushes past the byte quota, reports usage, and stores nothing', async () => {
    const mac = await createUser(s, 'alice');
    await s.ctx.store.setQuota(mac.user.id, { maxBytes: 2500 });
    const c = await Client.connect(s, mac.accessToken);
    for (let i = 0; i < 2; i++) await c.push({ docId: docId(), ciphertext: fakeCiphertext(1000) });
    await c.next('ack');
    await c.next('ack');
    const id = await c.push({ docId: docId(), ciphertext: fakeCiphertext(1000) });
    expect(await c.next('error')).toMatchObject({ clientId: id, code: 'quota_exceeded' });
    expect(await c.next('quota')).toMatchObject({ usedBytes: 2000, maxBytes: 2500 });
    expect(await s.ctx.store.userById(mac.user.id)).toMatchObject({ used_bytes: 2000, used_blobs: 2, head_seq: 2 });
    c.close();
  });

  it('rejects pushes past the blob-count quota', async () => {
    const mac = await createUser(s, 'alice');
    await s.ctx.store.setQuota(mac.user.id, { maxBlobs: 2 });
    const c = await Client.connect(s, mac.accessToken);
    for (let i = 0; i < 3; i++) await c.push({ docId: docId() });
    await c.next('ack');
    await c.next('ack');
    expect((await c.next('error')).code).toBe('quota_exceeded');
    c.close();
  });

  it('still allows a compacting snapshot when full, and rolls back one that would not fit', async () => {
    const mac = await createUser(s, 'alice');
    await s.ctx.store.setQuota(mac.user.id, { maxBytes: 3000 });
    const c = await Client.connect(s, mac.accessToken);
    const doc = docId();
    for (let i = 0; i < 3; i++) await c.push({ docId: doc, ciphertext: fakeCiphertext(1000) });
    for (let i = 0; i < 3; i++) await c.next('ack');

    // Too big even after compaction: nothing may be deleted.
    await c.push({ docId: doc, kind: 'snapshot', coversSeq: 3, ciphertext: fakeCiphertext(3001) });
    expect((await c.next('error')).code).toBe('quota_exceeded');
    expect(await c.pullAll()).toHaveLength(3);

    await c.push({ docId: doc, kind: 'snapshot', coversSeq: 3, ciphertext: fakeCiphertext(1500) });
    expect((await c.next('ack')).seq).toBe(4);
    expect(await s.ctx.store.userById(mac.user.id)).toMatchObject({ used_bytes: 1500, used_blobs: 1 });
    c.close();
  });

  it('limits pushes per device per minute', async () => {
    const mac = await createUser(s, 'alice');
    await s.ctx.store.setQuota(mac.user.id, { pushPerMinute: 3 });
    const c = await Client.connect(s, mac.accessToken);
    for (let i = 0; i < 4; i++) await c.push({ docId: docId() });
    for (let i = 0; i < 3; i++) await c.next('ack');
    expect((await c.next('error')).code).toBe('rate_limited');
    c.close();
  });

  it('per-user overrides beat the admin default, which beats the built-in default', async () => {
    await createAdmin(s);
    const admin = json(await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'admin', password: PASSWORD, device: MAC } }));
    const alice = await createUser(s, 'alice');
    const h = bearer(admin.accessToken);

    await s.app.inject({ method: 'PUT', url: '/v1/admin/quota', headers: h, payload: { maxDevices: 4, maxBytes: 5_000_000 } });
    const set = await s.app.inject({ method: 'PUT', url: `/v1/admin/users/${alice.user.id}/quota`, headers: h, payload: { maxBytes: 1_000_000 } });
    expect(json(set).effective).toMatchObject({ maxBytes: 1_000_000, maxDevices: 4, maxBlobs: 100_000 });

    const cleared = await s.app.inject({ method: 'PUT', url: `/v1/admin/users/${alice.user.id}/quota`, headers: h, payload: { maxBytes: null } });
    expect(json(cleared).effective.maxBytes).toBe(5_000_000);

    const me = json(await s.app.inject({ url: '/v1/me', headers: bearer(alice.accessToken) }));
    expect(me.quota.maxDevices).toBe(4);
  });
});

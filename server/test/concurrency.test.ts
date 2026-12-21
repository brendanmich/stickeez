// Requests that race each other. The store is async, so these interleave for real (and in Postgres
// they run on separate connections).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/util.js';
import { Client, createUser, docId, fakeCiphertext, loginWeb, MAC, startServer, type TestServer } from './helpers.js';

describe('concurrent requests', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  /** Opens all of Postgres' pooled connections first; otherwise they open one by one and the racing
   * transactions barely overlap. */
  const warmPool = async () => {
    if (s.ctx.store.db.dialect !== 'postgres') return;
    await Promise.all(Array.from({ length: 10 }, () => s.ctx.store.db.tx(() => s.ctx.store.db.get('SELECT pg_sleep(0.05)'))));
  };

  it('gives simultaneous pushes from two devices consecutive seqs, broadcast in order', async () => {
    const mac = await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const watcher = await loginWeb(s, 'alice');
    const [a, b, w] = await Promise.all([Client.connect(s, mac.accessToken), Client.connect(s, phone.accessToken), Client.connect(s, watcher.accessToken)]);
    const n = 20;
    for (let i = 0; i < n; i++) {
      await a.push({ docId: docId(), ciphertext: fakeCiphertext(200) });
      await b.push({ docId: docId(), ciphertext: fakeCiphertext(200) });
    }
    const acks = [];
    for (let i = 0; i < n; i++) acks.push((await a.next('ack')).seq, (await b.next('ack')).seq);
    expect(acks.sort((x, y) => x - y)).toEqual(Array.from({ length: 2 * n }, (_, i) => i + 1));
    const live = [];
    for (let i = 0; i < 2 * n; i++) live.push(...(await w.next('blobs')).blobs.map((blob) => blob.seq));
    expect(live).toEqual(Array.from({ length: 2 * n }, (_, i) => i + 1)); // never out of order
    for (const c of [a, b, w]) c.close();
  });

  it('handles a refresh racing its own retry as a retry, leaving one live successor', async () => {
    const mac = await createUser(s, 'alice');
    await warmPool();
    const refresh = () => s.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken: mac.refreshToken } });
    const results = await Promise.all(Array.from({ length: 10 }, refresh));
    expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    expect((await s.ctx.store.deviceById(mac.deviceId))!.state).toBe('active');
    const original = (await s.ctx.store.refreshByHash(sha256(mac.refreshToken!)))!;
    const live = await s.ctx.store.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM refresh_tokens WHERE parent_id = ? AND replaced_at IS NULL AND revoked_at IS NULL',
      [original.id],
    );
    expect(live).toEqual({ n: 1 });
  });

  it('lets only one of several simultaneous sign-ins take the last device slot', async () => {
    const mac = await createUser(s, 'alice'); // device 1 of 2
    await s.ctx.store.setQuota(mac.user.id, { maxDevices: 2 });
    await warmPool();
    // The device step of sign-in, without the password hash that would spread the requests out.
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => s.ctx.store.createDevice(mac.user.id, MAC)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as { code: string }).code] : []));
    expect(new Set(errors)).toEqual(new Set(['device_limit']));
    expect(await s.ctx.store.forUser(mac.user.id).activeDeviceCount()).toBe(2);
  });
});

import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { ServerMsg, SessionRes } from '@stickeez/shared';
import { buildApp } from '../src/app.js';
import { createInvite, createSetupLink } from '../src/admin.js';
import { loadConfig, type Config } from '../src/config.js';
import type { Ctx } from '../src/context.js';
import { openDb } from '../src/db/db.js';

export const ORIGIN = 'http://localhost:3999';
export const PASSWORD = 'plum-Orbit-7-quiet-lantern';
export const MAC = { kind: 'mac', name: 'Test MacBook' } as const;
export const WEB = { kind: 'web', name: 'Test iPhone' } as const;

export type TestServer = { app: FastifyInstance; ctx: Ctx; wsUrl: string; close: () => Promise<void> };

export async function startServer(overrides: Partial<Config> = {}, logger: boolean | object = false): Promise<TestServer> {
  const config = loadConfig(
    {},
    {
      publicUrl: ORIGIN,
      argon2: { memoryCost: 1024, timeCost: 1 },
      limits: { globalPerMinute: 100_000, authPerMinute: 100_000, failuresPerUsername: 5 },
      syncAuthDeadlineMs: 300,
      ...overrides,
    },
  );
  const { app, ctx } = await buildApp(config, openDb(':memory:'), { logger });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return { app, ctx, wsUrl: `ws://127.0.0.1:${port}/v1/sync`, close: () => app.close() };
}

export function json<T = any>(res: { body: string }): T {
  return JSON.parse(res.body) as T;
}

export const docId = () => randomBytes(16).toString('base64url');
export const fakeCiphertext = (bytes = 300, fill?: string) =>
  (fill ? Buffer.alloc(bytes, fill) : randomBytes(bytes)).toString('base64url');

export async function createAdmin(s: TestServer, username = 'admin'): Promise<void> {
  const token = new URL(createSetupLink(s.ctx.store).url).hash.split('=')[1]!;
  const res = await s.app.inject({ method: 'POST', url: '/v1/setup', payload: { token, username, password: PASSWORD } });
  if (res.statusCode !== 200) throw new Error(`setup failed: ${res.body}`);
}

/** Creates an account from a "Mac" with an invite, initializes its keys, and returns the Mac session. */
export async function createUser(s: TestServer, username: string, opts: { initialize?: boolean; role?: 'admin' | 'user' } = {}): Promise<SessionRes> {
  const { code } = createInvite(s.ctx.store, { role: opts.role ?? 'user', expiresInDays: 7, createdBy: null });
  const res = await s.app.inject({
    method: 'POST',
    url: '/v1/accounts',
    payload: { invite: code, username, password: PASSWORD, device: MAC },
  });
  if (res.statusCode !== 201) throw new Error(`account failed: ${res.body}`);
  const session = json<SessionRes>(res);
  if (opts.initialize !== false) {
    const init = await s.app.inject({
      method: 'PUT',
      url: '/v1/keys/envelopes',
      headers: bearer(session.accessToken),
      payload: { epoch: 1, envelopes: [{ kind: 'recovery', envelope: fakeCiphertext(80) }] },
    });
    if (init.statusCode !== 200) throw new Error(`init failed: ${init.body}`);
  }
  return session;
}

export async function loginWeb(s: TestServer, username: string): Promise<SessionRes & { cookie: string }> {
  const res = await s.app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD, device: WEB },
  });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.body}`);
  const cookie = res.cookies.find((c) => c.name === 'stickeez_refresh');
  return { ...json<SessionRes>(res), cookie: cookie!.value };
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** A sync socket with a message queue, so tests can `await next('ack')`. */
export class Client {
  readonly messages: ServerMsg[] = [];
  private waiters: { type: string; resolve: (m: ServerMsg) => void }[] = [];
  closed: Promise<{ code: number; reason: string }>;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as ServerMsg;
      const i = this.waiters.findIndex((w) => w.type === msg.type);
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(msg);
      else this.messages.push(msg);
    });
    this.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  static async open(url: string, headers: Record<string, string> = {}): Promise<Client> {
    const ws = new WebSocket(url, { headers });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('unexpected-response', (req, res) => {
        req.destroy();
        reject(new Error(`HTTP ${res.statusCode}`));
      });
    });
    return new Client(ws);
  }

  /** Opens, authenticates and waits for `hello`. */
  static async connect(s: TestServer, token: string): Promise<Client> {
    const c = await Client.open(s.wsUrl);
    c.send({ type: 'auth', token });
    await c.next('hello');
    return c;
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  next<T extends ServerMsg['type']>(type: T, timeoutMs = 3_000): Promise<Extract<ServerMsg, { type: T }>> {
    const i = this.messages.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(this.messages.splice(i, 1)[0] as Extract<ServerMsg, { type: T }>);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}; got ${JSON.stringify(this.messages)}`)), timeoutMs);
      this.waiters.push({
        type,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m as Extract<ServerMsg, { type: T }>);
        },
      });
    });
  }

  async push(msg: { docId: string; ciphertext?: string; kind?: 'changes' | 'snapshot'; coversSeq?: number; epoch?: number; clientId?: string }) {
    const clientId = msg.clientId ?? randomBytes(6).toString('hex');
    this.send({ type: 'push', clientId, kind: 'changes', epoch: 1, ciphertext: fakeCiphertext(), ...msg });
    return clientId;
  }

  /** Pulls the whole log from `after`. */
  async pullAll(after = 0) {
    this.send({ type: 'pull', after });
    const page = await this.next('blobs');
    await this.next('caughtUp');
    return page.blobs;
  }

  close(): void {
    this.ws.close();
  }
}

/** Lets in-flight socket messages arrive before asserting that nothing did. */
export const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

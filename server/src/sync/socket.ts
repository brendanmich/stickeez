// WebSocket /v1/sync (§7.3). The first message must be `auth`. After that the client pulls pages of
// its log, pushes encrypted blobs, and receives other devices' pushes live.
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  ClientMsg,
  CloseCode,
  ErrorCode,
  MAX_PULL_LIMIT,
  SYNC_PATH,
  type PushMsg,
} from '@stickeez/shared';
import type { Ctx } from '../context.js';
import { sessionFromToken, type Session } from '../http/plumbing.js';
import { ApiError } from '../util.js';
import { send, type Conn } from './hub.js';

export function syncRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get(SYNC_PATH, { websocket: true }, (socket, req) => {
    new SyncConnection(ctx, socket, req.log).start();
  });
}

class SyncConnection {
  private conn: Conn | undefined;
  private closed = false;
  private authTimer: NodeJS.Timeout | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private ponged = true;
  /** Messages are handled strictly in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: Ctx,
    private readonly socket: WebSocket,
    private readonly log: FastifyInstance['log'],
  ) {}

  start(): void {
    this.authTimer = setTimeout(() => this.socket.close(CloseCode.AuthTimeout, 'auth timeout'), this.ctx.config.syncAuthDeadlineMs);
    this.socket.on('pong', () => (this.ponged = true));
    this.pingTimer = setInterval(() => {
      if (!this.ponged) return this.socket.terminate(); // no answer since the last ping: gone
      this.ponged = false;
      this.socket.ping();
    }, this.ctx.config.syncPingIntervalMs);
    this.socket.on('message', (data, isBinary) => {
      this.queue = this.queue.then(() => this.onMessage(data.toString(), isBinary)).catch((err) => {
        this.log.error({ err }, 'sync handler failed');
        this.socket.close(1011, 'internal error');
      });
    });
    this.socket.on('close', () => {
      this.closed = true;
      clearTimeout(this.authTimer);
      clearTimeout(this.expiryTimer);
      clearInterval(this.pingTimer);
      if (this.conn) {
        this.ctx.hub.remove(this.conn);
        // last_seen_at is otherwise from when the socket opened, possibly hours ago; the phone's
        // "Mac is offline" banner counts from here.
        void this.ctx.store.touchDevice(this.conn.deviceId).catch(() => {});
      }
    });
  }

  private async onMessage(raw: string, isBinary: boolean): Promise<void> {
    if (this.socket.readyState !== this.socket.OPEN) return;
    let msg: ClientMsg;
    try {
      if (isBinary) throw new Error('binary frames are not supported');
      msg = ClientMsg.parse(JSON.parse(raw));
    } catch {
      send(this.socket, { type: 'error', code: ErrorCode.BadRequest, message: 'Malformed message' });
      this.socket.close(CloseCode.BadMessage, 'bad message');
      return;
    }
    if (msg.type === 'auth') return this.authenticate(msg.token);
    if (!this.conn) {
      this.socket.close(CloseCode.Unauthorized, 'auth must come first');
      return;
    }
    // Revocations and disables made elsewhere (e.g. by the CLI) take effect on the next message.
    const session = await this.currentSession();
    if (!session) {
      this.socket.close(CloseCode.Unauthorized, 'session ended');
      return;
    }
    if (msg.type === 'pull') return this.pull(session, msg.after, msg.limit ?? MAX_PULL_LIMIT);
    if (msg.type === 'push') return this.push(session, msg);
    return this.purge(session, msg.docId);
  }

  /** First `auth` opens the session; later ones (same device) extend it before the token expires. */
  private async authenticate(token: string): Promise<void> {
    const session = await sessionFromToken(this.ctx, token);
    // The socket may have closed while the token was being checked; don't register a dead one.
    if (this.closed) return;
    if (!session || (this.conn && session.device.id !== this.conn.deviceId)) {
      this.socket.close(CloseCode.Unauthorized, 'invalid token');
      return;
    }
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(
      () => this.socket.close(CloseCode.Unauthorized, 'token expired'),
      Math.max(0, session.expiresAt - Date.now()),
    );
    if (this.conn) return;
    clearTimeout(this.authTimer);
    this.conn = { socket: this.socket, userId: session.user.id, deviceId: session.device.id, live: false };
    this.ctx.hub.add(this.conn);
    await this.ctx.store.touchDevice(session.device.id);
    send(this.socket, {
      type: 'hello',
      logId: session.user.log_id,
      headSeq: session.user.head_seq,
      keyEpoch: session.user.key_epoch,
      deviceId: session.device.id,
    });
  }

  private async currentSession(): Promise<Session | undefined> {
    const device = await this.ctx.store.deviceById(this.conn!.deviceId);
    const user = await this.ctx.store.userById(this.conn!.userId);
    if (!device || device.state !== 'active' || !user || user.disabled_at !== null) return undefined;
    return { user, device };
  }

  /**
   * Serialized with the user's pushes, so no push lands between the last page and going live: it
   * is either in the page or broadcast to this connection afterwards.
   */
  private pull(session: Session, after: number, limit: number): Promise<void> {
    return this.ctx.hub.serialize(session.user.id, async () => {
      const page = await this.ctx.store.forUser(session.user.id).pull(after, limit);
      send(this.socket, { type: 'blobs', blobs: page.blobs, live: false });
      if (!page.more) {
        this.conn!.live = true;
        send(this.socket, { type: 'caughtUp', seq: page.headSeq });
      }
    });
  }

  private push(session: Session, msg: PushMsg): Promise<void> {
    return this.ctx.hub.serialize(session.user.id, () => this.pushNow(session, msg));
  }

  private async pushNow(session: Session, msg: PushMsg): Promise<void> {
    const { store, hub } = this.ctx;
    const quota = await store.effectiveQuota(session.user.id);
    try {
      if (!this.withinPushRate(session.device.id, quota.pushPerMinute)) {
        throw new ApiError(429, ErrorCode.RateLimited, `More than ${quota.pushPerMinute} changes a minute. Slow down and try again.`);
      }
      const ciphertext = Buffer.from(msg.ciphertext, 'base64url');
      const { seq, usedBytes, usedBlobs } = await store.forUser(session.user.id).push({
        docId: msg.docId,
        kind: msg.kind,
        epoch: msg.epoch,
        coversSeq: msg.coversSeq,
        deviceId: session.device.id,
        ciphertext,
      });
      send(this.socket, { type: 'ack', clientId: msg.clientId, seq });
      hub.broadcast(
        session.user.id,
        {
          type: 'blobs',
          live: true,
          blobs: [{ seq, docId: msg.docId, kind: msg.kind, epoch: msg.epoch, deviceId: session.device.id, ciphertext: msg.ciphertext }],
        },
        this.conn,
      );
      // Warn the user's devices as they approach the limit.
      if (usedBytes > quota.maxBytes * 0.9 || usedBlobs > quota.maxBlobs * 0.9) {
        hub.broadcast(session.user.id, { type: 'quota', usedBytes, maxBytes: quota.maxBytes, usedBlobs, maxBlobs: quota.maxBlobs });
      }
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      send(this.socket, { type: 'error', clientId: msg.clientId, code: err.code, message: err.message });
      if (err.code === ErrorCode.QuotaExceeded) {
        const user = (await store.userById(session.user.id))!;
        send(this.socket, { type: 'quota', usedBytes: user.used_bytes, maxBytes: quota.maxBytes, usedBlobs: user.used_blobs, maxBlobs: quota.maxBlobs });
      }
    }
  }

  private async purge(session: Session, docId: string): Promise<void> {
    const removed = await this.ctx.store.forUser(session.user.id).purge(docId);
    send(this.socket, { type: 'purged', docId, removed });
  }

  private withinPushRate(deviceId: string, perMinute: number, now = Date.now()): boolean {
    const counts = this.ctx.pushCounts;
    const entry = counts.get(deviceId);
    if (!entry || entry.resetAt <= now) {
      counts.set(deviceId, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    entry.count++;
    return entry.count <= perMinute;
  }
}

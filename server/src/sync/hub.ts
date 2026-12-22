// Live sync connections, grouped by user, so pushes fan out to a user's other devices and
// revocations close the right sockets.
import { CloseCode, type ServerMsg } from '@stickeez/shared';
import type { WebSocket } from 'ws';

/** `live` turns true once the connection has pulled to the head; only then does it get live blobs. */
export type Conn = { socket: WebSocket; userId: string; deviceId: string; live: boolean };

/** A client this far behind on reading isn't keeping up; it reconnects and pulls instead. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

/**
 * `shed`: drop the connection instead if it is too far behind. Only for live broadcasts: a reply
 * to the client's own pull can legitimately be one large page, and dropping it would only repeat.
 */
export function send(socket: WebSocket, msg: ServerMsg, opts: { shed?: boolean } = {}): void {
  if (socket.readyState !== socket.OPEN) return;
  if (opts.shed && socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(msg));
}

export class Hub {
  private readonly byUser = new Map<string, Set<Conn>>();
  private readonly userQueues = new Map<string, Promise<unknown>>();

  /**
   * Runs `fn` after any earlier call for the same user has finished. Pushes use it so a user's blobs
   * are stored and broadcast in sequence order: other devices never see seq 6 before seq 5. (One
   * server process; see the deploy notes.)
   */
  serialize<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.userQueues.get(userId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.userQueues.set(userId, tail);
    void tail.then(() => {
      if (this.userQueues.get(userId) === tail) this.userQueues.delete(userId);
    });
    return run;
  }

  add(conn: Conn): void {
    let set = this.byUser.get(conn.userId);
    if (!set) this.byUser.set(conn.userId, (set = new Set()));
    set.add(conn);
  }

  remove(conn: Conn): void {
    const set = this.byUser.get(conn.userId);
    set?.delete(conn);
    if (set?.size === 0) this.byUser.delete(conn.userId);
  }

  /**
   * Sends to every connection of the user except `except` (the sender). Blobs go only to live
   * connections: one still catching up gets them from its pull instead. A live blob in the middle
   * of a paged pull would make the client skip the pages in between.
   */
  broadcast(userId: string, msg: ServerMsg, except?: Conn): void {
    for (const conn of this.byUser.get(userId) ?? []) {
      if (conn !== except && (conn.live || msg.type !== 'blobs')) send(conn.socket, msg, { shed: true });
    }
  }

  /** Tells a revoked device's sockets why, then closes them. */
  closeDevice(userId: string, deviceId: string): void {
    for (const conn of [...(this.byUser.get(userId) ?? [])]) {
      if (conn.deviceId !== deviceId) continue;
      send(conn.socket, { type: 'revoked' });
      conn.socket.close(CloseCode.Unauthorized, 'device revoked');
      this.remove(conn);
    }
  }

  closeUser(userId: string): void {
    for (const conn of [...(this.byUser.get(userId) ?? [])]) {
      conn.socket.close(CloseCode.Unauthorized, 'account unavailable');
      this.remove(conn);
    }
  }

  /** Whether a device has a sync connection open right now (the PWA's "Mac offline" banner). */
  isConnected(userId: string, deviceId: string): boolean {
    for (const conn of this.byUser.get(userId) ?? []) if (conn.deviceId === deviceId) return true;
    return false;
  }

  connectionCount(userId?: string): number {
    if (userId) return this.byUser.get(userId)?.size ?? 0;
    let n = 0;
    for (const set of this.byUser.values()) n += set.size;
    return n;
  }
}

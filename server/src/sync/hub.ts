// Live sync connections, grouped by user, so pushes fan out to a user's other devices and
// revocations close the right sockets.
import { CloseCode, type ServerMsg } from '@stickeez/shared';
import type { WebSocket } from 'ws';

export type Conn = { socket: WebSocket; userId: string; deviceId: string };

export function send(socket: WebSocket, msg: ServerMsg): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
}

export class Hub {
  private readonly byUser = new Map<string, Set<Conn>>();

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

  /** Sends to every connection of the user except `except` (the sender). */
  broadcast(userId: string, msg: ServerMsg, except?: Conn): void {
    for (const conn of this.byUser.get(userId) ?? []) if (conn !== except) send(conn.socket, msg);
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

  connectionCount(userId?: string): number {
    if (userId) return this.byUser.get(userId)?.size ?? 0;
    let n = 0;
    for (const set of this.byUser.values()) n += set.size;
    return n;
  }
}

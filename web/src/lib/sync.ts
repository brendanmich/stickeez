// The phone's side of the encrypted sync protocol (plan §5.3, §7.3): pull the log, decrypt each
// blob with the account key, merge it into local Automerge docs, keep them in IndexedDB, and stay
// live. Same cursor rules as the Mac: pulled pages move the cursor; a live blob only when it is
// the next one; live blobs before `caughtUp` are left to the pull.
import { b64u, decryptBlob, encryptBlob, fromB64u, indexDocId } from '@stickeez/crypto';
import type { Blob, ServerMsg } from '@stickeez/shared';
import { A } from './automerge.js';
import { token, tokenExpiresAt } from './api.js';
import * as idb from './idb.js';

export type Account = {
  userId: string;
  username: string;
  deviceId: string;
  deviceName: string;
  epoch: number;
  /** Non-extractable HKDF key (plan §8.3). */
  ak: CryptoKey;
  /** This device's non-extractable P-256 key, and its public key. */
  deviceKey: CryptoKey;
  devicePub: Uint8Array;
};

export type Status = 'connecting' | 'catchingUp' | 'live' | 'offline' | 'signedOut';

type OutboxItem = { clientId: string; docId: string; kind: 'changes'; epoch: number; ciphertext: string };
type SyncState = { logId?: string; cursor: number };

export class Sync {
  readonly docs = new Map<string, A.Doc<any>>();
  indexId = '';
  status: Status = 'connecting';
  error: string | undefined;
  /** The server revoked this device (not just an expired session): its data should go. */
  revoked = false;
  /** Bumped on every change, for useSyncExternalStore. */
  version = 0;

  private state: SyncState = { cursor: 0 };
  private outbox: OutboxItem[] = [];
  private dirty = new Set<string>();
  private ws: WebSocket | undefined;
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private stopped = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reauthTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly account: Account) {}

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  };

  private changed() {
    this.version++;
    for (const f of this.listeners) f();
  }

  /** Loads what this phone already has, so notes show before (or without) a connection. */
  async load(): Promise<void> {
    this.indexId = await indexDocId(this.account.ak, this.account.userId);
    for (const [docId, bytes] of await idb.getAll<Uint8Array>('docs')) {
      try {
        this.docs.set(docId, A.load(bytes));
      } catch {
        // A damaged doc is pulled again on the next reset; skip it for now.
      }
    }
    this.state = (await idb.get<SyncState>('kv', 'sync')) ?? { cursor: 0 };
    this.outbox = (await idb.get<OutboxItem[]>('kv', 'outbox')) ?? [];
    this.changed();
  }

  start(): void {
    this.stopped = false;
    this.connect();
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onVisible);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.reauthTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onVisible);
    this.ws?.close();
  }

  /** Back in the foreground (iOS suspends sockets) or back online: reconnect now. */
  private onVisible = () => {
    if (document.visibilityState !== 'visible' || this.stopped) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      clearTimeout(this.reconnectTimer);
      this.attempt = 0;
      this.connect();
    }
  };

  private setStatus(s: Status, error?: string) {
    this.status = s;
    this.error = error;
    this.changed();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setStatus('connecting');
    let t: string;
    try {
      t = await token();
    } catch (err) {
      if ((err as { status?: number }).status === 401) return this.setStatus('signedOut', 'Signed out');
      return this.retryLater();
    }
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/sync`);
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: t }));
      this.scheduleReauth();
      this.setStatus('catchingUp');
    };
    ws.onmessage = (ev) => {
      // Strictly in order: each message may depend on the previous one's state.
      this.queue = this.queue.then(() => this.onMessage(JSON.parse(String(ev.data)) as ServerMsg)).catch((err) => {
        this.error = String(err);
        ws.close();
      });
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      clearTimeout(this.reauthTimer);
      if (ev.code === 4001 && this.status === 'signedOut') return;
      if (this.stopped) return;
      if (this.status === 'live') this.attempt = 0; // a working connection dropped: retry quickly
      this.setStatus('offline', this.error);
      this.retryLater();
    };
  }

  private retryLater() {
    if (this.stopped) return;
    this.setStatus('offline', this.error);
    const base = Math.min(30, 2 ** Math.min(this.attempt++, 5));
    this.reconnectTimer = setTimeout(() => this.connect(), base * (0.5 + Math.random() / 2) * 1000);
  }

  private scheduleReauth() {
    clearTimeout(this.reauthTimer);
    const wait = Math.max(30_000, tokenExpiresAt() - Date.now() - 90_000);
    this.reauthTimer = setTimeout(async () => {
      try {
        const t = await token();
        this.ws?.send(JSON.stringify({ type: 'auth', token: t }));
        this.scheduleReauth();
      } catch {
        this.ws?.close();
      }
    }, wait);
  }

  private send(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async onMessage(msg: ServerMsg): Promise<void> {
    switch (msg.type) {
      case 'hello':
        // A different log, or one that ends before our cursor: the server lost or restored data.
        // This phone keeps nothing the Mac doesn't have, so it simply reads everything again.
        if (this.state.logId && (this.state.logId !== msg.logId || msg.headSeq < this.state.cursor)) await this.reset();
        this.state.logId = msg.logId;
        await this.persist();
        this.send({ type: 'pull', after: this.state.cursor });
        return;
      case 'blobs': {
        if (msg.live && this.status !== 'live') return;
        for (const b of msg.blobs) await this.apply(b, msg.live);
        await this.persist();
        this.changed();
        if (!msg.live && this.status === 'catchingUp') this.send({ type: 'pull', after: this.state.cursor });
        return;
      }
      case 'caughtUp':
        if (this.status !== 'catchingUp') return;
        this.state.cursor = Math.max(this.state.cursor, msg.seq);
        await this.persist();
        this.attempt = 0;
        this.setStatus('live');
        await this.registerDevice();
        this.flush();
        return;
      case 'ack':
        this.outbox = this.outbox.filter((o) => o.clientId !== msg.clientId);
        await idb.put('kv', 'outbox', this.outbox);
        return;
      case 'error':
        this.error = msg.message;
        this.changed();
        return;
      case 'revoked':
        this.revoked = true;
        this.setStatus('signedOut', 'This phone was signed out from another device.');
        return;
      default:
        return;
    }
  }

  private async apply(b: Blob, live: boolean): Promise<void> {
    const advance = !live || b.seq === this.state.cursor + 1;
    try {
      if (b.epoch !== this.account.epoch) return;
      const plain = await decryptBlob({ ak: this.account.ak, userId: this.account.userId, docId: b.docId, epoch: b.epoch, kind: b.kind }, fromB64u(b.ciphertext));
      // Both change sets and saved snapshots load incrementally; duplicates are harmless.
      this.docs.set(b.docId, A.loadIncremental(this.docs.get(b.docId) ?? A.init<any>(), plain));
      this.dirty.add(b.docId);
    } catch {
      // Skipped (undecryptable, or not Automerge): one bad blob can't stall the log.
    } finally {
      if (advance) this.state.cursor = Math.max(this.state.cursor, b.seq);
    }
  }

  /** Docs first, then the cursor: after a crash the cursor can only lag, which re-pulls harmlessly. */
  private async persist(): Promise<void> {
    const docs: [string, unknown][] = [...this.dirty].map((id) => [id, A.save(this.docs.get(id)!)]);
    this.dirty.clear();
    await idb.putMany('docs', docs);
    await idb.put('kv', 'sync', this.state);
  }

  private async reset(): Promise<void> {
    this.docs.clear();
    this.dirty.clear();
    this.outbox = [];
    this.state = { cursor: 0 };
    await idb.clear('docs');
    await idb.put('kv', 'outbox', []);
    this.changed();
  }

  /** Adds this phone to the index doc's trusted devices (plan §8.4 step 5), once. */
  private async registerDevice(): Promise<void> {
    const index = this.docs.get(this.indexId);
    const { deviceId, deviceName, devicePub } = this.account;
    if (!index || index.devices?.[deviceId] || this.outbox.some((o) => o.docId === this.indexId)) return;
    const next = A.change(index, (d: any) => {
      d.devices ??= {};
      d.devices[deviceId] = {
        name: new A.ImmutableString(deviceName),
        kind: new A.ImmutableString('web'),
        agreementPub: new A.ImmutableString(b64u(devicePub)),
        addedAt: new Date(),
      };
    });
    await this.enqueue(this.indexId, A.saveSince(next, A.getHeads(index)));
    this.docs.set(this.indexId, next);
    this.dirty.add(this.indexId);
    await this.persist();
  }

  private async enqueue(docId: string, changes: Uint8Array): Promise<void> {
    const { ak, userId, epoch } = this.account;
    const ct = await encryptBlob({ ak, userId, docId, epoch, kind: 'changes' }, changes);
    this.outbox.push({ clientId: b64u(crypto.getRandomValues(new Uint8Array(9))), docId, kind: 'changes', epoch, ciphertext: b64u(ct) });
    await idb.put('kv', 'outbox', this.outbox);
  }

  private flush() {
    for (const o of this.outbox) this.send({ type: 'push', ...o });
  }
}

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

type OutboxItem = { clientId: string; docId: string; kind: 'changes' | 'snapshot'; epoch: number; ciphertext: string };
type SyncState = {
  logId?: string;
  cursor: number;
  /** Docs edited here and not yet queued to send: the heads before the first unsent edit. */
  unsent?: Record<string, string[]>;
};

/** Local edits are sent this long after the last one, so typing goes out in a few blobs, not one per key. */
const SEND_DELAY = 500;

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
  /** Bumped by every connect(): events from an older socket are ignored. */
  private generation = 0;
  private hiddenAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reauthTimer: ReturnType<typeof setTimeout> | undefined;
  private sendTimer: ReturnType<typeof setTimeout> | undefined;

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
    let damaged = false;
    for (const [docId, bytes] of await idb.getAll<Uint8Array>('docs')) {
      try {
        this.docs.set(docId, A.load(bytes));
      } catch {
        damaged = true;
      }
    }
    this.state = (await idb.get<SyncState>('kv', 'sync')) ?? { cursor: 0 };
    // A doc that won't load: read the whole log again (what's already here dedups).
    if (damaged) this.state.cursor = 0;
    this.outbox = (await idb.get<OutboxItem[]>('kv', 'outbox')) ?? [];
    this.changed();
    // Edits made before the app was closed, saved but not yet queued.
    if (Object.keys(this.state.unsent ?? {}).length) this.scheduleSend(0);
  }

  /**
   * A local edit (plan §5.3): applies `fn` to doc `docId`, saves it on this phone at once, and
   * sends the change shortly. With `at`, the change is made on the doc as it was at those heads
   * (what the editor shows), so it merges with changes from elsewhere that arrived since instead of
   * overwriting them. Returns the heads of the doc as `fn` left it (`at` plus the change).
   */
  edit(docId: string, fn: (d: any) => void, at?: A.Heads): A.Heads | undefined {
    const doc = this.docs.get(docId);
    if (!doc || this.stopped) return undefined;
    const before = A.getHeads(doc);
    let next: A.Doc<any>, heads: A.Heads;
    if (at) {
      const r = A.changeAt(doc, at, fn);
      next = r.newDoc;
      heads = r.newHeads ?? at;
    } else {
      next = A.change(doc, fn);
      heads = A.getHeads(next);
    }
    if (A.getHeads(next).join() === before.join()) return heads;
    this.state.unsent ??= {};
    this.state.unsent[docId] ??= before;
    this.docs.set(docId, next);
    this.dirty.add(docId);
    this.changed();
    this.queue = this.queue.then(() => this.persist()).catch(() => {});
    this.scheduleSend(SEND_DELAY);
    return heads;
  }

  private scheduleSend(delay: number) {
    clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => {
      this.queue = this.queue.then(() => this.sendEdits()).catch(() => {});
    }, delay);
  }

  /** Queues every doc's unsent edits as encrypted blobs, and sends them if connected. */
  private async sendEdits(): Promise<void> {
    if (this.stopped) return;
    if (!Object.keys(this.state.unsent ?? {}).length) return;
    // The docs (and `unsent`) are stored before any blob is: the outbox never holds a change this
    // phone's own copy lacks. A crash in between only sends a change twice, which merges away.
    await this.persist();
    // Taken before the first await below: an edit made meanwhile starts a new entry.
    const batches = Object.entries(this.state.unsent ?? {}).flatMap(([docId, heads]) => {
      const doc = this.docs.get(docId);
      return doc ? [[docId, A.saveSince(doc, heads)] as const] : [];
    });
    this.state.unsent = {};
    const first = this.outbox.length;
    for (const [docId, changes] of batches) await this.enqueue(docId, changes);
    await this.persist();
    if (this.status === 'live') for (const o of this.outbox.slice(first)) this.send({ type: 'push', ...o });
  }

  /** Sends what's waiting right away (the app is going to the background). */
  sendNow(): void {
    if (Object.keys(this.state.unsent ?? {}).length) this.scheduleSend(0);
  }

  /**
   * Pull to refresh: send what's waiting and start a fresh connection, which pulls anything this
   * phone missed. Resolves once that's done, or failed, or after 10 s.
   */
  async refresh(): Promise<void> {
    if (this.stopped || this.status === 'signedOut') return;
    this.sendNow();
    clearTimeout(this.reconnectTimer);
    this.attempt = 0;
    void this.connect();
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const timer = setTimeout(done, 10_000);
      const unsubscribe = this.subscribe(() => {
        if (this.status === 'live' || this.status === 'offline' || this.status === 'signedOut') done();
      });
    });
  }

  start(): void {
    this.stopped = false;
    this.connect();
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onVisible);
  }

  /** Stops syncing; resolves once nothing more will be written (sign-out wipes right after). */
  async stop(): Promise<void> {
    // Edits not yet stored are kept (and sent after the next sign-in), not dropped.
    if (!this.stopped && this.dirty.size) this.queue = this.queue.then(() => this.persist()).catch(() => {});
    this.stopped = true;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.reauthTimer);
    clearTimeout(this.sendTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onVisible);
    this.ws?.close();
    await this.queue.catch(() => {});
  }

  /**
   * Back in the foreground or back online: reconnect now if the socket is gone. iOS can leave a
   * suspended socket looking open, so after a while in the background, start a fresh one anyway.
   */
  private onVisible = () => {
    if (this.stopped) return;
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = Date.now();
      this.sendNow();
      return;
    }
    const stale = this.hiddenAt && Date.now() - this.hiddenAt > 20_000;
    this.hiddenAt = 0;
    const state = this.ws?.readyState;
    if (this.status === 'connecting') return; // already on its way
    if (stale || state === undefined || state === WebSocket.CLOSED || state === WebSocket.CLOSING) {
      clearTimeout(this.reconnectTimer);
      this.attempt = 0;
      void this.connect();
    }
  };

  private setStatus(s: Status, error?: string) {
    this.status = s;
    this.error = error;
    this.changed();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.generation;
    const old = this.ws;
    this.ws = undefined;
    old?.close();
    this.setStatus('connecting');
    let t: string;
    try {
      t = await token();
    } catch (err) {
      if (gen !== this.generation) return;
      if ((err as { status?: number }).status === 401) return this.setStatus('signedOut', 'Signed out');
      return this.retryLater();
    }
    if (gen !== this.generation) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/sync`);
    this.ws = ws;
    const current = () => gen === this.generation && this.ws === ws;
    ws.onopen = () => {
      if (!current()) return ws.close();
      ws.send(JSON.stringify({ type: 'auth', token: t }));
      this.scheduleReauth();
      this.setStatus('catchingUp');
    };
    ws.onmessage = (ev) => {
      if (!current()) return;
      // Strictly in order: each message may depend on the previous one's state.
      this.queue = this.queue.then(() => (current() ? this.onMessage(JSON.parse(String(ev.data)) as ServerMsg, current) : undefined)).catch((err) => {
        this.error = String(err);
        ws.close();
      });
    };
    ws.onclose = (ev) => {
      if (!current()) return;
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

  /** `current`: whether the socket this came from is still the one in use. A newer one may have
   *  replaced it while this awaited (pull to sync): then this saves what it has and stops there. */
  private async onMessage(msg: ServerMsg, current: () => boolean = () => true): Promise<void> {
    if (this.stopped) return;
    switch (msg.type) {
      case 'hello':
        // The session must be this phone's own: never run another account's log over this data.
        if (msg.deviceId !== this.account.deviceId) {
          this.ws?.close();
          return this.setStatus('signedOut', 'Signed in as a different device');
        }
        // A different log, or one that ends before our cursor: the server lost or restored data.
        // Read everything again, and send everything here (plan §7.3), as the Mac does: changes
        // the restored log lost, and later ones that depend on them, still reach every device.
        if (this.state.logId && (this.state.logId !== msg.logId || msg.headSeq < this.state.cursor)) {
          this.state.cursor = 0;
          this.outbox = this.outbox.filter((o) => !this.docs.has(o.docId));
          for (const [docId, doc] of this.docs) await this.enqueue(docId, A.save(doc), 'snapshot');
          this.state.unsent = {}; // the snapshots carry them
        }
        this.state.logId = msg.logId;
        await this.persist();
        if (!current()) return;
        this.send({ type: 'pull', after: this.state.cursor });
        return;
      case 'blobs': {
        if (msg.live && this.status !== 'live') return;
        for (const b of msg.blobs) await this.apply(b, msg.live);
        await this.persist();
        this.changed();
        if (!current()) return;
        if (!msg.live && this.status === 'catchingUp') this.send({ type: 'pull', after: this.state.cursor });
        return;
      }
      case 'caughtUp':
        if (this.status !== 'catchingUp') return;
        this.state.cursor = Math.max(this.state.cursor, msg.seq);
        await this.persist();
        if (!current()) return;
        this.attempt = 0;
        this.setStatus('live');
        await this.registerDevice();
        if (!current()) return;
        this.flush();
        return;
      case 'ack':
        this.outbox = this.outbox.filter((o) => o.clientId !== msg.clientId);
        // Our own pushes aren't echoed back; acks and broadcasts arrive in order.
        if (msg.seq === this.state.cursor + 1) this.state.cursor = msg.seq;
        await idb.put('kv', 'outbox', this.outbox);
        await idb.put('kv', 'sync', this.state);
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
    if (this.stopped) return;
    const saved = [...this.dirty].map((id) => [id, this.docs.get(id)!] as const);
    await idb.putMany('docs', saved.map(([id, d]) => [id, A.save(d)]));
    // Only once they're written, and only if not edited meanwhile (edit() doesn't wait for the queue).
    for (const [id, d] of saved) if (this.docs.get(id) === d) this.dirty.delete(id);
    await idb.put('kv', 'sync', this.state);
  }

  /** Adds this phone to the index doc's trusted devices (plan §8.4 step 5), once. */
  private async registerDevice(): Promise<void> {
    const index = this.docs.get(this.indexId);
    const { deviceId, deviceName, devicePub } = this.account;
    if (!index || index.devices?.[deviceId] || this.outbox.some((o) => o.docId === this.indexId)) return;
    const heads = A.getHeads(index);
    const next = A.change(index, (d: any) => {
      d.devices ??= {};
      d.devices[deviceId] = {
        name: new A.ImmutableString(deviceName),
        kind: new A.ImmutableString('web'),
        agreementPub: new A.ImmutableString(b64u(devicePub)),
        addedAt: new Date(),
      };
    });
    // `index` is outdated once changed: keep only `next` from here on, before anything can throw.
    this.docs.set(this.indexId, next);
    this.dirty.add(this.indexId);
    await this.enqueue(this.indexId, A.saveSince(next, heads));
    await this.persist();
  }

  private async enqueue(docId: string, bytes: Uint8Array, kind: OutboxItem['kind'] = 'changes'): Promise<void> {
    if (this.stopped) return;
    const { ak, userId, epoch } = this.account;
    const ct = await encryptBlob({ ak, userId, docId, epoch, kind }, bytes);
    this.outbox.push({ clientId: b64u(crypto.getRandomValues(new Uint8Array(9))), docId, kind, epoch, ciphertext: b64u(ct) });
    await idb.put('kv', 'outbox', this.outbox);
  }

  private flush() {
    for (const o of this.outbox) this.send({ type: 'push', ...o });
  }
}

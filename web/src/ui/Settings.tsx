// Settings (plan §5.2 screen 5), the Phase 3 part: account, devices, sign out.
import { useState } from 'react';
import { endSession, wipeLocal } from '../lib/account.js';
import type { Sync } from '../lib/sync.js';
import { ago, statusLabel } from '../lib/words.js';

export type DeviceSummary = {
  id: string;
  kind: 'mac' | 'web';
  name: string;
  state: 'pending' | 'active' | 'revoked';
  lastSeenAt: number | null;
  current: boolean;
  connected?: boolean;
};

export function Settings({ sync, devices, onClose, onSignedOut }: { sync: Sync; devices: DeviceSummary[]; onClose: () => void; onSignedOut: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { account } = sync;
  const active = devices.filter((d) => d.state === 'active');
  return (
    <main className="page narrow">
      <header className="bar plain">
        <button className="link" onClick={onClose}>
          ‹ Notes
        </button>
      </header>
      <h1>Settings</h1>
      <dl className="facts">
        <dt>Account</dt>
        <dd>{account.username}</dd>
        <dt>Server</dt>
        <dd>{location.host}</dd>
        <dt>Sync</dt>
        <dd>{statusLabel[sync.status]}</dd>
      </dl>
      <h2>Devices</h2>
      <ul className="devices">
        {active.map((d) => (
          <li key={d.id}>
            <b>{d.name}</b> {d.current && <span className="muted">(this phone)</span>}
            <div className="muted small">
              {d.kind === 'mac' ? 'Mac app' : 'Phone app'} · {d.connected ? 'Online now' : d.lastSeenAt ? `Last seen ${ago(d.lastSeenAt)}` : 'Not seen yet'}
            </div>
          </li>
        ))}
      </ul>
      <h2>Sign out</h2>
      <p className="muted small">Signing out removes this phone from your account and deletes your notes and keys from it. Your Mac keeps everything.</p>
      {confirming ? (
        <>
          <button
            className="danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(undefined);
              try {
                await endSession(); // first: if the server can't be told, nothing is deleted
                await sync.stop();
                await wipeLocal();
                onSignedOut();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
                setBusy(false);
              }
            }}
          >
            Sign out and delete from this phone
          </button>
          <button onClick={() => setConfirming(false)}>Cancel</button>
          {error && <p className="error">{error}</p>}
        </>
      ) : (
        <button onClick={() => setConfirming(true)}>Sign out…</button>
      )}
    </main>
  );
}

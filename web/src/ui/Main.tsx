// The notes (plan §5.2): a pager with one page per note in the Mac's order, an overview grid, and
// settings. Read-only in Phase 3.
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { signOut } from '../lib/account.js';
import { authed } from '../lib/api.js';
import { notesFrom, title, type Note } from '../lib/notes.js';
import type { Sync } from '../lib/sync.js';
import { NoteBody, noteBackground } from './NoteView.js';
import { Pager } from './Pager.js';
import { Settings, type DeviceSummary } from './Settings.js';

type View = 'pager' | 'grid' | 'settings';

type Props = {
  sync: Sync;
  /** Signed out and wiped (here, or because another device revoked this one). */
  onSignedOut: () => void;
  /** The session ended but the data stays: sign in again. */
  onSessionEnded: () => void;
};

export function Main({ sync, onSignedOut, onSessionEnded }: Props) {
  const version = useSyncExternalStore(sync.subscribe, () => sync.version);
  const notes = useMemo(() => notesFrom(sync.docs.get(sync.indexId), sync.docs), [sync, version]);
  const [view, setView] = useState<View>('pager');
  const [current, setCurrent] = useState(0);
  const devices = useDevices(sync.status);

  useEffect(() => {
    if (current >= notes.length && notes.length) setCurrent(notes.length - 1);
  }, [notes.length, current]);

  useEffect(() => {
    if (sync.status !== 'signedOut') return;
    // A revoked phone deletes what it has (a stolen phone shouldn't keep the notes).
    if (sync.revoked) void sync.stop().then(() => signOut({ force: true })).then(onSignedOut);
    else onSessionEnded();
  }, [sync, sync.status, onSignedOut, onSessionEnded]);

  if (view === 'settings') {
    return <Settings sync={sync} devices={devices} onClose={() => setView('pager')} onSignedOut={onSignedOut} />;
  }

  return (
    <div className="app">
      <header className="bar">
        <button className="icon" aria-label={view === 'grid' ? 'Show pages' : 'Show all notes'} onClick={() => setView(view === 'grid' ? 'pager' : 'grid')}>
          {view === 'grid' ? '▭' : '▦'}
        </button>
        <div className="bar-title">
          {view === 'grid' ? `${notes.length} notes` : notes[current] ? title(notes[current]!) : 'Stickeez'}
          <StatusDot status={sync.status} />
        </div>
        <button className="icon" aria-label="Settings" onClick={() => setView('settings')}>
          ⚙︎
        </button>
      </header>
      <MacBanner devices={devices} />
      {!notes.length ? (
        <div className="center muted">{sync.status === 'live' ? 'No notes yet. Notes in Stickies on your Mac show up here.' : 'Getting your notes…'}</div>
      ) : view === 'grid' ? (
        <Grid
          notes={notes}
          onOpen={(i) => {
            setCurrent(i);
            setView('pager');
          }}
        />
      ) : (
        <Pager notes={notes} current={current} onChange={setCurrent} />
      )}
    </div>
  );
}

function StatusDot({ status }: { status: Sync['status'] }) {
  const label = { live: 'Up to date', catchingUp: 'Syncing', connecting: 'Connecting', offline: 'Offline', signedOut: 'Signed out' }[status];
  return <span className={`dot ${status}`} title={label} aria-label={label} />;
}

function Grid({ notes, onOpen }: { notes: Note[]; onOpen: (i: number) => void }) {
  return (
    <div className="grid">
      {notes.map((n, i) => (
        <button key={n.noteId} className="tile" style={{ background: noteBackground(n) }} onClick={() => onOpen(i)}>
          <NoteBody note={n} preview />
        </button>
      ))}
    </div>
  );
}

/** The user's devices, refreshed every minute while the app is open and on each reconnect. */
function useDevices(status: Sync['status']): DeviceSummary[] {
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      authed<{ devices: DeviceSummary[] }>('GET', '/v1/devices')
        .then((r) => alive && setDevices(r.devices))
        .catch(() => {});
    void load();
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [status]);
  return devices;
}

/** Plan §5.3: say so when the Mac has been away for over two minutes. */
function MacBanner({ devices }: { devices: DeviceSummary[] }) {
  const macs = devices.filter((d) => d.kind === 'mac' && d.state === 'active');
  if (!macs.length || macs.some((m) => m.connected)) return null;
  const lastSeen = Math.max(...macs.map((m) => m.lastSeenAt ?? 0));
  if (Date.now() - lastSeen < 2 * 60_000) return null;
  return <div className="banner">Your Mac is offline. Notes here are as of when it was last online.</div>;
}

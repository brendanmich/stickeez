// The notes (plan §5.2): a pager with one page per note in the Mac's order, an overview grid, and
// settings. The open note is edited in place (Phase 4). Pulling down on either syncs now.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { signOut } from '../lib/account.js';
import { authed } from '../lib/api.js';
import { notesFrom, title, type Note } from '../lib/notes.js';
import type { Sync } from '../lib/sync.js';
import { count, statusLabel } from '../lib/words.js';
import { NoteBody, noteBackground } from './NoteView.js';
import { Pager } from './Pager.js';
import { PullToRefresh } from './PullToRefresh.js';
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
  // The open note, by id: when the Mac adds, removes or reorders notes, the same note stays open
  // (and keeps its editor). If it's gone, the one now in its place opens.
  const [currentId, setCurrentId] = useState<string | undefined>();
  const lastIndex = useRef(0);
  let current = notes.findIndex((n) => n.noteId === currentId);
  if (current < 0) current = Math.max(0, Math.min(lastIndex.current, notes.length - 1));
  lastIndex.current = current;
  const setCurrent = (i: number) => setCurrentId(notes[i]?.noteId);
  const devices = useDevices(sync.status);
  const refresh = useCallback(() => sync.refresh(), [sync]);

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
          {view === 'grid' ? count(notes.length, 'note') : notes[current] ? title(notes[current]!) : 'Stickeez'}
          <StatusDot status={sync.status} />
        </div>
        <button className="icon" aria-label="Settings" onClick={() => setView('settings')}>
          ⚙︎
        </button>
      </header>
      <MacBanner devices={devices} />
      <PullToRefresh onRefresh={refresh}>
        {!notes.length ? (
          <div className="center muted">{sync.status === 'live' ? 'No notes yet. Notes you write in Stickies on your Mac show up here.' : 'Getting your notes…'}</div>
        ) : view === 'grid' ? (
          <Grid
            notes={notes}
            onOpen={(i) => {
              setCurrent(i);
              setView('pager');
            }}
          />
        ) : (
          <Pager sync={sync} notes={notes} current={current} onChange={setCurrent} />
        )}
      </PullToRefresh>
    </div>
  );
}

function StatusDot({ status }: { status: Sync['status'] }) {
  const label = statusLabel[status];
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
  return <div className="banner">Your Mac is offline. You're seeing your notes as of when it was last online.</div>;
}

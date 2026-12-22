// Which screen to show: install guide → welcome → pairing or sign-in (+ unlock) → the notes.
import { useEffect, useRef, useState } from 'react';
import { ApiError, clearSession, onSessionLost, refresh } from './lib/api.js';
import { loadAutomerge } from './lib/automerge.js';
import { loadAccount, type Onboarded } from './lib/account.js';
import { Sync, type Account } from './lib/sync.js';
import { InstallGuide, isInstalled, needsInstall } from './ui/InstallGuide.js';
import { Main } from './ui/Main.js';
import { Onboarding } from './ui/Onboarding.js';

type Screen =
  | { kind: 'loading' }
  | { kind: 'install' }
  | { kind: 'onboarding'; signedOut?: boolean; account?: Account }
  | { kind: 'main'; sync: Sync }
  | { kind: 'failed'; message: string };

export function App() {
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  // Exactly one Sync runs at a time, and only while the notes are on screen.
  const active = useRef<Sync | undefined>(undefined);
  const opening = useRef(false);

  async function leave(next: Screen) {
    const sync = active.current;
    active.current = undefined;
    await sync?.stop();
    setScreen(next);
  }

  async function open(account: Account) {
    if (opening.current) return;
    opening.current = true;
    try {
      await active.current?.stop();
      onSessionLost(() => void leave({ kind: 'onboarding', signedOut: true, account }));
      const sync = new Sync(account);
      active.current = sync;
      await sync.load();
      if (active.current !== sync) return;
      sync.start();
      setScreen({ kind: 'main', sync });
    } finally {
      opening.current = false;
    }
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await loadAutomerge();
      const account = await loadAccount();
      if (cancelled) return;
      if (!account) return setScreen(needsInstall() && !isInstalled() ? { kind: 'install' } : { kind: 'onboarding' });
      // Show the notes right away; the session is checked in the background (offline is fine).
      await open(account);
      refresh()
        .then((s) => {
          // The cookie must be this phone's own session (not one from a sign-in that was abandoned).
          if (s.user.id !== account.userId || s.deviceId !== account.deviceId) {
            clearSession();
            void leave({ kind: 'onboarding', signedOut: true, account });
          }
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) void leave({ kind: 'onboarding', signedOut: true, account });
        });
    })().catch((err) => setScreen({ kind: 'failed', message: String(err) }));
    return () => {
      cancelled = true;
      void active.current?.stop();
      active.current = undefined;
    };
  }, []);

  switch (screen.kind) {
    case 'loading':
      return <div className="center muted">Loading…</div>;
    case 'install':
      return <InstallGuide onContinue={() => setScreen({ kind: 'onboarding' })} />;
    case 'onboarding':
      return (
        <Onboarding
          signedOut={!!screen.signedOut}
          existing={screen.account}
          onDone={(o: Onboarded | Account) => void open('account' in o ? o.account : o)}
          onStartOver={() => setScreen({ kind: 'onboarding' })}
        />
      );
    case 'main':
      return (
        <Main
          sync={screen.sync}
          onSignedOut={() => void leave({ kind: 'onboarding' })}
          onSessionEnded={() => void leave({ kind: 'onboarding', signedOut: true, account: screen.sync.account })}
        />
      );
    case 'failed':
      return <div className="center error">Stickeez couldn't start: {screen.message}</div>;
  }
}

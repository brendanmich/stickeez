// Which screen to show: install guide → welcome → pairing or sign-in (+ unlock) → the notes.
import { useEffect, useState } from 'react';
import { refresh, onSessionLost, ApiError } from './lib/api.js';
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

  async function open(account: Account) {
    onSessionLost(() => setScreen({ kind: 'onboarding', signedOut: true, account }));
    const sync = new Sync(account);
    await sync.load();
    sync.start();
    setScreen({ kind: 'main', sync });
  }

  useEffect(() => {
    (async () => {
      await loadAutomerge();
      const account = await loadAccount();
      if (!account) return setScreen(needsInstall() && !isInstalled() ? { kind: 'install' } : { kind: 'onboarding' });
      // Show the notes right away; the session is checked in the background (offline is fine).
      await open(account);
      refresh().catch((err) => {
        if (err instanceof ApiError && err.status === 401) setScreen({ kind: 'onboarding', signedOut: true, account });
      });
    })().catch((err) => setScreen({ kind: 'failed', message: String(err) }));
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
        />
      );
    case 'main':
      return (
        <Main
          sync={screen.sync}
          onSignedOut={() => {
            screen.sync.stop();
            setScreen({ kind: 'onboarding' });
          }}
          onSessionEnded={() => setScreen({ kind: 'onboarding', signedOut: true, account: screen.sync.account })}
        />
      );
    case 'failed':
      return <div className="center error">Stickeez couldn't start: {screen.message}</div>;
  }
}

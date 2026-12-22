// Setting up this phone (plan §5.2 screen 1): pair with the Mac, or sign in and unlock.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  addPasskey,
  endSession,
  pair,
  rebind,
  signInWithPasskey,
  signInWithPassword,
  unlockWithPasskey,
  unlockWithRecoveryKey,
  wipeLocal,
  type Onboarded,
  type PairInput,
  type SignedIn,
} from '../lib/account.js';
import type { Account } from '../lib/sync.js';
import * as webauthn from '../lib/webauthn.js';
import { Scanner } from './Scanner.js';

type Step =
  | { kind: 'welcome' }
  | { kind: 'pair' }
  | { kind: 'signin' }
  | { kind: 'unlock'; signedIn: SignedIn }
  | { kind: 'passkey'; onboarded: Onboarded };

type Props = {
  signedOut: boolean;
  existing: Account | undefined;
  onDone: (o: Onboarded | Account) => void;
  /** Back to a fresh welcome screen (the phone keeps no account). */
  onStartOver: () => void;
};

export function Onboarding({ signedOut, existing, onDone, onStartOver }: Props) {
  const [step, setStep] = useState<Step>(signedOut ? { kind: 'signin' } : { kind: 'welcome' });
  const back = () => setStep({ kind: 'welcome' });

  async function signedIn(s: SignedIn) {
    const same = existing && (await rebind(existing, s));
    if (same) return onDone(same);
    const unlocked = await unlockWithPasskey(s);
    if (unlocked) return onDone(unlocked);
    setStep({ kind: 'unlock', signedIn: s });
  }

  return (
    <main className="page narrow">
      <img src="/icon-192.png" alt="" className="hero-icon small" />
      {step.kind === 'welcome' && (
        <>
          <h1>Stickeez</h1>
          <p>Your Mac's Stickies on this phone, end-to-end encrypted.</p>
          <button className="primary" onClick={() => setStep({ kind: 'pair' })}>
            Pair with your Mac
          </button>
          <button onClick={() => setStep({ kind: 'signin' })}>Sign in</button>
          <p className="muted small">
            Pairing needs your Mac nearby: in the Stickeez menu bar, choose <b>Pair a Phone…</b> Sign in if you already set up
            a passkey, or have your recovery key.
          </p>
        </>
      )}
      {step.kind === 'pair' && <Pair onBack={back} onPaired={(o) => setStep({ kind: 'passkey', onboarded: o })} />}
      {step.kind === 'signin' && (
        <SignIn
          signedOut={signedOut}
          onBack={signedOut ? undefined : back}
          onSignedIn={signedIn}
          onPairInstead={
            signedOut
              ? async () => {
                  // Pairing sets the phone up from scratch: the old copy goes first.
                  await wipeLocal();
                  onStartOver();
                }
              : undefined
          }
        />
      )}
      {step.kind === 'unlock' && (
        <Unlock
          signedIn={step.signedIn}
          onUnlocked={(o) => setStep({ kind: 'passkey', onboarded: o })}
          onOtherWay={async () => {
            // Don't leave a signed-in device behind that can never unlock.
            await endSession().catch(() => {});
            setStep({ kind: 'welcome' });
          }}
        />
      )}
      {step.kind === 'passkey' && <PasskeyOffer onboarded={step.onboarded} onDone={() => onDone(step.onboarded)} />}
    </main>
  );
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(f: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await f();
    } catch (err) {
      if (!webauthn.cancelled(err) && !(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

function Pair({ onBack, onPaired }: { onBack: () => void; onPaired: (o: Onboarded) => void }) {
  const [mode, setMode] = useState<'scan' | 'type'>('scan');
  const [code, setCode] = useState('');
  const [waiting, setWaiting] = useState(false);
  const { busy, error, run } = useBusy();
  // After a failed scan, wait for "Scan again": the Mac still shows the same code, and scanning it
  // straight away would just fail again, over and over.
  const [scanPaused, setScanPaused] = useState(false);
  const abort = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => abort.current?.abort(), []);

  const start = (input: PairInput) =>
    run(async () => {
      abort.current = new AbortController();
      try {
        onPaired(await pair(input, () => setWaiting(true), abort.current.signal));
      } finally {
        setWaiting(false);
      }
    });

  if (busy) {
    return (
      <>
        <h1>Pairing…</h1>
        <p>{waiting ? 'Waiting for your Mac to confirm. Keep the Pair a Phone window open.' : 'Connecting…'}</p>
        <button onClick={() => abort.current?.abort()}>Cancel</button>
      </>
    );
  }
  return (
    <>
      <h1>Pair with your Mac</h1>
      <p>
        On your Mac, choose <b>Pair a Phone…</b> in the Stickeez menu bar.
      </p>
      <div className="tabs">
        <button className={mode === 'scan' ? 'on' : ''} onClick={() => setMode('scan')}>
          Scan code
        </button>
        <button className={mode === 'type' ? 'on' : ''} onClick={() => setMode('type')}>
          Type code
        </button>
      </div>
      {mode === 'scan' ? (
        scanPaused ? (
          <button onClick={() => setScanPaused(false)}>Scan again</button>
        ) : (
          <Scanner
            onCode={(qr) => {
              setScanPaused(true);
              void start({ qr });
            }}
          />
        )
      ) : (
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void start({ code });
          }}
        >
          <input
            className="code"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="text"
          />
          <button className="primary" type="submit" disabled={code.replace(/[^0-9A-Za-z]/g, '').length !== 16}>
            Pair
          </button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      <button className="link" onClick={onBack}>
        Back
      </button>
    </>
  );
}

type SignInProps = {
  signedOut: boolean;
  onBack?: () => void;
  onSignedIn: (s: SignedIn) => Promise<void>;
  onPairInstead?: () => Promise<void>;
};

function SignIn({ signedOut, onBack, onSignedIn, onPairInstead }: SignInProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useBusy();
  return (
    <>
      <h1>{signedOut ? 'Sign in again' : 'Sign in'}</h1>
      {signedOut && <p>This phone was signed out. Your notes are still here; sign in to keep them in sync.</p>}
      {webauthn.supported() && (
        <button className="primary" disabled={busy} onClick={() => run(async () => onSignedIn(await signInWithPasskey()))}>
          Sign in with a passkey
        </button>
      )}
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(async () => onSignedIn(await signInWithPassword(username.trim(), password)));
        }}
      >
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username" autoComplete="username" autoCapitalize="none" />
        <input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" type="password" autoComplete="current-password" />
        <button type="submit" disabled={busy || !username || !password}>
          Sign in with password
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      {onPairInstead && (
        <p className="muted small">
          No password or passkey at hand?{' '}
          <button className="link" disabled={busy} onClick={() => run(onPairInstead)}>
            Pair with your Mac instead
          </button>{' '}
          (this phone's copy of your notes is deleted first).
        </p>
      )}
      {onBack && (
        <button className="link" onClick={onBack}>
          Back
        </button>
      )}
    </>
  );
}

function Unlock({ signedIn, onUnlocked, onOtherWay }: { signedIn: SignedIn; onUnlocked: (o: Onboarded) => void; onOtherWay: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const { busy, error, run } = useBusy();
  return (
    <>
      <h1>Unlock your notes</h1>
      <p>
        You're signed in as <b>{signedIn.session.user.username}</b>. Your notes are encrypted with a key only your devices have.
        Enter your recovery key to get it on this phone.
      </p>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(async () => onUnlocked(await unlockWithRecoveryKey(signedIn, key)));
        }}
      >
        <textarea
          className="code"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="XXXX-XXXX-…"
          rows={3}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <button className="primary" type="submit" disabled={busy || key.trim().length < 52}>
          Unlock
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      <p className="muted small">
        No recovery key?{' '}
        <button className="link" disabled={busy} onClick={() => run(onOtherWay)}>
          Pair with your Mac instead
        </button>
      </p>
    </>
  );
}

function PasskeyOffer({ onboarded, onDone }: { onboarded: Onboarded; onDone: () => void }) {
  const { busy, error, run } = useBusy();
  const [result, setResult] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const finish = () => {
    if (leaving) return;
    setLeaving(true);
    onDone();
  };
  useEffect(() => {
    if (!webauthn.supported()) finish();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!webauthn.supported()) return null;
  return (
    <>
      <h1>Add a passkey?</h1>
      <p>
        With a passkey you can sign in again without your Mac, for example if this phone's storage is ever cleared. Where the
        passkey supports it, it also unlocks your notes.
      </p>
      {result ? (
        <>
          <p>{result}</p>
          <button className="primary" disabled={leaving} onClick={finish}>
            Continue
          </button>
        </>
      ) : (
        <>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const { unlocks } = await addPasskey(onboarded);
                setResult(
                  unlocks
                    ? 'Passkey added. It signs you in and unlocks your notes.'
                    : "Passkey added. It signs you in, but this passkey can't unlock your notes: keep your recovery key too.",
                );
              })
            }
          >
            Create a passkey
          </button>
          <button disabled={busy || leaving} onClick={finish}>
            Not now
          </button>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </>
  );
}

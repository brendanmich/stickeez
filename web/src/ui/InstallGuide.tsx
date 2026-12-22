// Plan §5.1: install first, then pair. On iOS a Home Screen app has its own storage, separate from
// Safari, so pairing in a Safari tab would set up the wrong copy.
export function isInstalled(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function isIOS(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function needsInstall(): boolean {
  return isIOS();
}

export function InstallGuide({ onContinue }: { onContinue: () => void }) {
  return (
    <main className="page narrow">
      <img src="/icon-192.png" alt="" className="hero-icon" />
      <h1>Add Stickeez to your Home Screen</h1>
      <p>Stickeez runs as an app on your Home Screen. Set it up from there, not from this Safari tab.</p>
      <ol className="steps">
        <li>
          Tap <b>Share</b> <span aria-hidden>⎋</span> at the bottom of Safari.
        </li>
        <li>
          Choose <b>Add to Home Screen</b>, then <b>Add</b>.
        </li>
        <li>
          Open <b>Stickeez</b> from your Home Screen.
        </li>
      </ol>
      <p className="muted small">
        Your notes are encrypted on your devices. This server never sees them.{' '}
        <button className="link" onClick={onContinue}>
          Set up in Safari anyway
        </button>
      </p>
    </main>
  );
}

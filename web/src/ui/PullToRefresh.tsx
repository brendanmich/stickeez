// Pull down at the top of the notes grid or of a note to sync now. Not while a note is being
// edited (the keyboard is up and the note scrolls under it), and not on sideways swipes, which
// move between notes.
import { useEffect, useRef, useState, type ReactNode } from 'react';

/** How far to pull (in px, after damping) before letting go refreshes. */
const THRESHOLD = 56;
const MAX = 90;

export function PullToRefresh({ onRefresh, children }: { onRefresh: () => Promise<void>; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let start: { x: number; y: number } | undefined;
    let pulling = false;
    let distance = 0;

    const down = (e: TouchEvent) => {
      start = undefined;
      pulling = false;
      if (busy.current || e.touches.length !== 1) return;
      // Anywhere on screen while a note is being edited (the toolbar, the margins).
      if (el.querySelector('.strip.editing, .ProseMirror-focused')) return;
      const scroller = (e.target as Element).closest('.page-note, .grid');
      if (scroller && scroller.scrollTop !== 0) return; // scrolled, or bouncing back
      start = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
    };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const dx = e.touches[0]!.clientX - start.x;
      const dy = e.touches[0]!.clientY - start.y;
      if (!pulling) {
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) return void (start = undefined); // a swipe
        if (dy < -4) return void (start = undefined); // scrolling down the note
        if (dy < 8) return;
        if (!e.cancelable) return void (start = undefined); // the browser is already scrolling
        pulling = true;
      }
      e.preventDefault();
      distance = Math.max(0, Math.min(MAX, (dy - 8) * 0.5));
      setPull(distance);
    };
    const up = async () => {
      if (busy.current) return; // a tap while syncing
      const go = pulling && distance >= THRESHOLD;
      start = undefined;
      pulling = false;
      distance = 0;
      if (!go) return setPull(0);
      busy.current = true;
      setRefreshing(true);
      setPull(THRESHOLD);
      // Long enough to see that it happened, even when it's instant.
      await Promise.all([onRefresh().catch(() => {}), new Promise((r) => setTimeout(r, 600))]);
      busy.current = false;
      setRefreshing(false);
      setPull(0);
    };
    // The system took the touch (a call, Notification Center): not a deliberate release.
    const cancel = () => {
      start = undefined;
      pulling = false;
      distance = 0;
      if (!busy.current) setPull(0);
    };

    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', up);
    el.addEventListener('touchcancel', cancel);
    return () => {
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', up);
      el.removeEventListener('touchcancel', cancel);
    };
  }, [onRefresh]);

  const label = refreshing ? 'Syncing…' : pull >= THRESHOLD ? 'Release to sync' : 'Pull to sync';
  return (
    <div className={pull && !refreshing ? 'ptr pulling' : 'ptr'} ref={host}>
      <div className="ptr-label" style={{ height: pull, opacity: Math.min(1, pull / THRESHOLD) }} aria-live="polite">
        {pull > 0 && (
          <span>
            {refreshing && <span className="spinner" aria-hidden />}
            {label}
          </span>
        )}
      </div>
      <div className="ptr-body">{children}</div>
    </div>
  );
}

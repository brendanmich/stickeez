// One full-width page per note, swiped horizontally with scroll-snap (plan §5.2). Only the current
// page and its neighbours render their text.
import { useLayoutEffect, useRef } from 'react';
import type { Note } from '../lib/notes.js';
import { NoteBody, noteBackground } from './NoteView.js';

export function Pager({ notes, current, onChange }: { notes: Note[]; current: number; onChange: (i: number) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  const settling = useRef(false);
  /** The page the user scrolled to: `current` changing to it must not move the strip again. None
   * yet, so the first render (opening a note from the grid) scrolls to `current`. */
  const scrolledTo = useRef(-1);

  // Jump to `current` when it's set from outside (the grid), without animating through pages, and
  // before the first paint so the first note never flashes.
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || current === scrolledTo.current) return;
    scrolledTo.current = current;
    const target = current * el.clientWidth;
    if (Math.abs(el.scrollLeft - target) > 2) {
      settling.current = true;
      el.scrollTo({ left: target, behavior: 'instant' as ScrollBehavior });
      requestAnimationFrame(() => (settling.current = false));
    }
  }, [current]);

  function onScroll() {
    const el = strip.current;
    if (!el || settling.current) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    if (i !== current && i >= 0 && i < notes.length) {
      scrolledTo.current = i;
      onChange(i);
    }
  }

  const go = (i: number) => strip.current?.scrollTo({ left: i * strip.current.clientWidth, behavior: 'smooth' });

  return (
    <div className="pager">
      <div className="strip" ref={strip} onScroll={onScroll}>
        {notes.map((n, i) => (
          <section key={n.noteId} className="page-note" style={{ background: noteBackground(n) }} aria-label={`Note ${i + 1} of ${notes.length}`}>
            {Math.abs(i - current) <= 1 ? <NoteBody note={n} /> : null}
          </section>
        ))}
      </div>
      <nav className="pager-nav">
        <button className="icon" aria-label="Previous note" disabled={current === 0} onClick={() => go(current - 1)}>
          ‹
        </button>
        <div className="dots" aria-hidden>
          {notes.length <= 15
            ? notes.map((n, i) => <span key={n.noteId} className={i === current ? 'on' : ''} style={{ background: noteBackground(n) }} />)
            : `${current + 1} / ${notes.length}`}
        </div>
        <button className="icon" aria-label="Next note" disabled={current >= notes.length - 1} onClick={() => go(current + 1)}>
          ›
        </button>
      </nav>
    </div>
  );
}

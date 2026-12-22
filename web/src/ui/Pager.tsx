// One full-width page per note, swiped horizontally with scroll-snap (plan §5.2). The current page
// is an editor; its neighbours render their text. While editing, swiping is off (plan §5.2
// gesture rule): ‹ › still move between notes.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Note } from '../lib/notes.js';
import type { Sync } from '../lib/sync.js';
import { NoteEditor } from './NoteEditor.js';
import { NoteBody, noteBackground } from './NoteView.js';

type Props = { sync: Sync; notes: Note[]; current: number; onChange: (i: number) => void };

export function Pager({ sync, notes, current, onChange }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const onEditing = useCallback((e: boolean) => setEditing(e), []);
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
      <div className={editing ? 'strip editing' : 'strip'} ref={strip} onScroll={onScroll}>
        {notes.map((n, i) => (
          <section key={n.noteId} className="page-note" style={{ background: noteBackground(n) }} aria-label={`Note ${i + 1} of ${notes.length}`}>
            {i === current ? (
              <NoteEditor
                key={n.docId}
                sync={sync}
                note={n}
                onEditing={onEditing}
                onPrev={current > 0 ? () => go(current - 1) : undefined}
                onNext={current < notes.length - 1 ? () => go(current + 1) : undefined}
              />
            ) : Math.abs(i - current) <= 1 ? (
              <NoteBody note={n} />
            ) : null}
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

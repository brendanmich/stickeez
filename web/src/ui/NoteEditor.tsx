// Editing a note on the phone (plan §5.2): ProseMirror bound to the note's Automerge doc. Local
// edits go into the doc as they're typed; edits from the Mac replace only what changed, so the
// cursor stays put. The toolbar sits above the keyboard while the note is being edited.
import { baseKeymap, toggleMark } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import type { MarkType } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { A } from '../lib/automerge.js';
import { applyContent, contentOf, diffRange, fromDoc, sameContent, schema, toDoc } from '../lib/editor.js';
import type { Note } from '../lib/notes.js';
import type { Sync } from '../lib/sync.js';

const { bold, italic, underline, strikethrough } = schema.marks as Record<string, MarkType>;
const BUTTONS: { type: MarkType; label: string; name: string; style: React.CSSProperties }[] = [
  { type: bold!, label: 'B', name: 'Bold', style: { fontWeight: 700 } },
  { type: italic!, label: 'I', name: 'Italic', style: { fontStyle: 'italic' } },
  { type: underline!, label: 'U', name: 'Underline', style: { textDecoration: 'underline' } },
  { type: strikethrough!, label: 'S', name: 'Strikethrough', style: { textDecoration: 'line-through' } },
];

type Props = {
  sync: Sync;
  note: Note;
  onEditing: (editing: boolean) => void;
  /** Move to the previous or next note (undefined at either end). */
  onPrev: (() => void) | undefined;
  onNext: (() => void) | undefined;
};

export function NoteEditor({ sync, note, onEditing, onPrev, onNext }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  /** The doc version the editor shows: local edits are made on it, so they merge with newer ones. */
  const seen = useRef<A.Heads>([]);
  const [focused, setFocused] = useState(false);
  const [, setTick] = useState(0); // re-render the toolbar's active marks
  const version = useSyncExternalStore(sync.subscribe, () => sync.version);
  const { docId } = note;

  useEffect(() => {
    const doc = sync.docs.get(docId);
    if (!host.current || !doc) return;
    seen.current = A.getHeads(doc);
    const v = new EditorView(host.current, {
      state: EditorState.create({
        doc: toDoc(contentOf(doc)),
        plugins: [
          history(),
          keymap({ 'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo, 'Mod-b': toggleMark(bold!), 'Mod-i': toggleMark(italic!), 'Mod-u': toggleMark(underline!) }),
          keymap(baseKeymap),
        ],
      }),
      attributes: { autocapitalize: 'sentences', spellcheck: 'true' },
      dispatchTransaction(tr: Transaction) {
        const next = v.state.apply(tr);
        v.updateState(next);
        if (tr.docChanged && !tr.getMeta('remote')) {
          const want = fromDoc(next.doc);
          const heads = sync.edit(docId, (d) => applyContent(d, want), seen.current);
          if (heads) seen.current = heads;
        }
        setTick((t) => t + 1);
        if (tr.docChanged || tr.selectionSet) requestAnimationFrame(() => reveal(v));
      },
      handleDOMEvents: {
        focus: () => {
          setFocused(true);
          return false;
        },
        blur: () => {
          setFocused(false);
          return false;
        },
      },
    });
    view.current = v;
    return () => {
      v.destroy();
      view.current = undefined;
    };
  }, [sync, docId]);

  useEffect(() => onEditing(focused), [focused, onEditing]);
  useEffect(() => () => onEditing(false), [onEditing]);

  // Edits from elsewhere: replace only the part that differs.
  useEffect(() => {
    const v = view.current;
    const doc = sync.docs.get(docId);
    if (!v || !doc) return;
    const content = contentOf(doc);
    const range = sameContent(content, fromDoc(v.state.doc)) ? undefined : diffRange(v.state.doc, toDoc(content));
    seen.current = A.getHeads(doc);
    if (!range) return;
    const [start, endA, endB] = range;
    v.dispatch(v.state.tr.replace(start, endA, toDoc(content).slice(start, endB)).setMeta('remote', true).setMeta('addToHistory', false));
  }, [sync, docId, version]);

  return (
    <>
      <div
        ref={host}
        className="note-text note-editor"
        style={{ fontSize: `${(note.baseFontSize / 12) * 100}%`, ['--base-pt' as string]: note.baseFontSize }}
      />
      {focused && view.current && <Toolbar view={view.current} onPrev={onPrev} onNext={onNext} />}
    </>
  );
}

/**
 * Keeps the cursor above the toolbar. iOS scrolls it to just above the keyboard, which the toolbar
 * covers, and ProseMirror's own scrolling doesn't know about the keyboard at all.
 */
function reveal(view: EditorView) {
  if (!view.hasFocus()) return;
  const page = view.dom.closest('.page-note');
  const vv = window.visualViewport;
  if (!page) return;
  const caret = view.coordsAtPos(view.state.selection.head);
  const toolbar = document.querySelector('.toolbar')?.getBoundingClientRect().top;
  const limit = (toolbar ?? (vv ? vv.offsetTop + vv.height : window.innerHeight)) - 12;
  if (caret.bottom > limit) page.scrollTop += caret.bottom - limit;
}

function isActive(state: EditorState, type: MarkType): boolean {
  const { from, to, empty, $from } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks ?? $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

/**
 * Kept above the keyboard with visualViewport (plan §5.1): formatting, plus ‹ › and Done, since
 * the keyboard covers the pager's own buttons while a note is being edited.
 */
function Toolbar({ view, onPrev, onNext }: { view: EditorView; onPrev: (() => void) | undefined; onNext: (() => void) | undefined }) {
  const [bottom, setBottom] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const place = () => {
      setBottom(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
      // The keyboard just came up (or moved): it may cover the cursor.
      requestAnimationFrame(() => reveal(view));
    };
    place();
    vv.addEventListener('resize', place);
    vv.addEventListener('scroll', place);
    return () => {
      vv.removeEventListener('resize', place);
      vv.removeEventListener('scroll', place);
    };
  }, []);
  const keep = { onPointerDown: (e: React.PointerEvent) => e.preventDefault(), onMouseDown: (e: React.MouseEvent) => e.preventDefault() };
  return (
    <div className="toolbar" style={{ bottom }} role="toolbar" aria-label="Formatting">
      <button className="nav" aria-label="Previous note" disabled={!onPrev} {...keep} onClick={onPrev}>
        ‹
      </button>
      {BUTTONS.map((b) => (
        <button
          key={b.name}
          className={isActive(view.state, b.type) ? 'on' : ''}
          aria-label={b.name}
          aria-pressed={isActive(view.state, b.type)}
          style={b.style}
          // Keep the keyboard up: don't let the button take focus from the note.
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            toggleMark(b.type)(view.state, view.dispatch);
            view.focus();
          }}
        >
          {b.label}
        </button>
      ))}
      <button className="nav" aria-label="Next note" disabled={!onNext} {...keep} onClick={onNext}>
        ›
      </button>
      <button className="done" onClick={() => (view.dom as HTMLElement).blur()}>
        Done
      </button>
    </div>
  );
}

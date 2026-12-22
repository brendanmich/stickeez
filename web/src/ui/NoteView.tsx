// A note's formatted text (plan §6.2), read-only. Rendered as React text nodes, never as HTML.
import type { CSSProperties } from 'react';
import { spans, type Note } from '../lib/notes.js';

const PRESETS: Record<Note['color'], string> = {
  yellow: '#fef49c',
  blue: '#adf4ff',
  green: '#b2ffa1',
  pink: '#ffc7c7',
  purple: '#b6caff',
  gray: '#eeeeee',
};

export function noteBackground(n: Note): string {
  return n.background ?? PRESETS[n.color];
}

export function NoteBody({ note, preview }: { note: Note; preview?: boolean }) {
  const text = preview ? note.text.slice(0, 400) : note.text;
  const runs = spans({ ...note, text, marks: note.marks.filter((m) => m.start < text.length) });
  return (
    <div className={preview ? 'note-text preview' : 'note-text'} style={{ fontSize: `${(note.baseFontSize / 12) * 100}%` }}>
      {runs.map((s, i) => {
        const style: CSSProperties = {};
        if (s.bold) style.fontWeight = 700;
        if (s.italic) style.fontStyle = 'italic';
        const deco = [s.underline && 'underline', s.strikethrough && 'line-through'].filter(Boolean).join(' ');
        if (deco) style.textDecoration = deco;
        if (s.color) style.color = s.color;
        if (s.scale && Math.abs(s.scale - 1) > 0.01) style.fontSize = `${Math.min(4, Math.max(0.5, s.scale))}em`;
        if (s.font) style.fontFamily = `"${s.font.replace(/"/g, '')}", var(--note-font)`;
        return (
          <span key={i} style={style}>
            {s.text}
          </span>
        );
      })}
      {!note.text && <span className="muted">Empty note</span>}
    </div>
  );
}

// Reading the Mac's documents (plan §6.1, §6.2) into what the screens show. Automerge returns
// scalar strings as ImmutableString objects, so every string read goes through `str`.
import { A } from './automerge.js';

export type StickyColor = 'yellow' | 'blue' | 'green' | 'pink' | 'purple' | 'gray';
const COLORS: StickyColor[] = ['yellow', 'blue', 'green', 'pink', 'purple', 'gray'];

export type Note = {
  noteId: string;
  docId: string;
  order: number;
  color: StickyColor;
  /** The Mac's exact color as CSS, when it has one. */
  background?: string;
  text: string;
  marks: TextMark[];
  baseFont: string;
  baseFontSize: number;
  updatedAt?: number;
};

export type TextMark = { start: number; end: number; name: string; value: unknown };

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/** The live notes in the index, in the Mac's window order. Notes whose doc hasn't arrived are left out. */
export function notesFrom(index: A.Doc<any> | undefined, docs: Map<string, A.Doc<any>>): Note[] {
  const entries = index?.notes ?? {};
  const out: Note[] = [];
  for (const noteId of Object.keys(entries)) {
    const e = entries[noteId];
    if (!e || e.deletedAt != null) continue;
    const docId = str(e.docId);
    const doc = docId ? docs.get(docId) : undefined;
    if (!docId || !doc) continue;
    out.push(noteFrom(noteId, docId, num(e.order) ?? 0, doc));
  }
  return out.sort((a, b) => a.order - b.order || a.noteId.localeCompare(b.noteId));
}

export function noteFrom(noteId: string, docId: string, order: number, doc: A.Doc<any>): Note {
  const text = typeof doc.text === 'string' ? doc.text : str(doc.text) ?? '';
  const color = COLORS.find((c) => c === str(doc.color)) ?? 'yellow';
  const rgba = Array.isArray(doc.colorRGBA) ? (doc.colorRGBA as unknown[]).map(Number) : [];
  const updatedAt = doc.updatedAt instanceof Date ? doc.updatedAt.getTime() : undefined;
  let marks: TextMark[] = [];
  try {
    marks = A.marks(doc, ['text']).map((m) => ({ start: m.start, end: m.end, name: m.name, value: m.value }));
  } catch {
    // No text object (a doc from a newer schema): show the text without formatting.
  }
  return {
    noteId,
    docId,
    order,
    color,
    ...(rgba.length >= 3 ? { background: `rgb(${rgba.slice(0, 3).map((c) => Math.round(c * 255)).join(' ')})` } : {}),
    text,
    marks,
    baseFont: str(doc.baseFont) ?? 'Helvetica',
    baseFontSize: num(doc.baseFontSize) ?? 12,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export type Span = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
  /** Relative to the note's base size (1 = base). */
  scale?: number;
  font?: string;
};

const HEX = /^#[0-9a-fA-F]{6}$/;

/** Cuts the text at every mark boundary into runs of uniform formatting (plan §6.2). */
export function spans(note: Note): Span[] {
  const { text, marks } = note;
  const cuts = new Set([0, text.length]);
  for (const m of marks) {
    cuts.add(Math.max(0, Math.min(text.length, m.start)));
    cuts.add(Math.max(0, Math.min(text.length, m.end)));
  }
  const points = [...cuts].sort((a, b) => a - b);
  const out: Span[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [from, to] = [points[i]!, points[i + 1]!];
    if (from === to) continue;
    const span: Span = { text: text.slice(from, to) };
    for (const m of marks) {
      if (m.start > from || m.end < to || m.value === null || m.value === false) continue;
      if (m.name === 'bold') span.bold = true;
      else if (m.name === 'italic') span.italic = true;
      else if (m.name === 'underline') span.underline = true;
      else if (m.name === 'strikethrough') span.strikethrough = true;
      else if (m.name === 'color' && HEX.test(String(m.value))) span.color = String(m.value);
      else if (m.name === 'fontSize' && typeof m.value === 'number' && m.value > 0) span.scale = m.value / note.baseFontSize;
      else if (m.name === 'font') span.font = String(m.value);
    }
    const prev = out[out.length - 1];
    if (prev && sameFormat(prev, span)) prev.text += span.text;
    else out.push(span);
  }
  return out;
}

function sameFormat(a: Span, b: Span): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    !!a.strikethrough === !!b.strikethrough &&
    a.color === b.color &&
    a.scale === b.scale &&
    a.font === b.font
  );
}

/** A note's title for lists: its first non-empty line. */
export function title(note: Note): string {
  return note.text.split('\n').find((l) => l.trim())?.trim().slice(0, 80) ?? 'Empty note';
}

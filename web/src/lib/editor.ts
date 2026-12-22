// The note editor's model (plan §5.2, §6.2): a ProseMirror schema with one paragraph per line of
// the note, the marks Stickeez models, and conversion both ways with the Automerge doc. The
// Mac keeps a note as plain text with "\n" between lines, so that's what the doc holds too.
import { Fragment, Schema, type Mark, type MarkSpec, type Node } from 'prosemirror-model';
import { A } from './automerge.js';
import type { TextMark } from './notes.js';

const HEX = /^#[0-9a-fA-F]{6}$/;
const css = (s: string) => s.replace(/["\\;{}<>]/g, '');

const flag = (tag: string, parse: MarkSpec['parseDOM']): MarkSpec => ({ toDOM: () => [tag, 0], parseDOM: parse });
// Styled through the DOM's style object, not a style attribute: the CSP has no 'unsafe-inline'.
const valued = (style: (s: CSSStyleDeclaration, v: unknown) => void): MarkSpec => ({
  attrs: { value: {} },
  toDOM: (m) => {
    const span = document.createElement('span');
    style(span.style, m.attrs.value);
    return span;
  },
});

export const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0], parseDOM: [{ tag: 'p' }, { tag: 'div' }, { tag: 'li' }] },
    text: {},
  },
  marks: {
    bold: flag('strong', [{ tag: 'strong' }, { tag: 'b' }]),
    italic: flag('em', [{ tag: 'em' }, { tag: 'i' }]),
    underline: flag('u', [{ tag: 'u' }]),
    strikethrough: flag('s', [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }]),
    color: valued((s, v) => {
      if (typeof v === 'string' && HEX.test(v)) s.color = v;
    }),
    // Sizes are absolute points; the editor sets --base-pt to the note's base size.
    fontSize: valued((s, v) => {
      if (typeof v === 'number' && v > 0) s.fontSize = `calc(${Math.min(96, v)} / var(--base-pt) * 1em)`;
    }),
    font: valued((s, v) => {
      if (typeof v === 'string') s.fontFamily = `"${css(v)}", var(--note-font)`;
    }),
  },
});

export const MARKS = ['bold', 'italic', 'underline', 'strikethrough', 'color', 'fontSize', 'font'] as const;
type MarkName = (typeof MARKS)[number];

export type Content = { text: string; marks: TextMark[] };

const valueOf = (m: Mark): unknown => (m.type.spec.attrs ? m.attrs.value : true);

/** A ProseMirror doc for the note's text and marks (offsets in UTF-16, as Automerge's JS API). */
export function toDoc({ text, marks }: Content): Node {
  const lines = text.split('\n');
  let offset = 0;
  const paragraphs = lines.map((line) => {
    const from = offset;
    offset += line.length + 1;
    const cuts = new Set([0, line.length]);
    for (const m of marks) {
      for (const p of [m.start - from, m.end - from]) if (p > 0 && p < line.length) cuts.add(p);
    }
    const points = [...cuts].sort((a, b) => a - b);
    const nodes: Node[] = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i]!, points[i + 1]!];
      if (a === b) continue;
      const pmMarks: Mark[] = [];
      for (const m of marks) {
        if (m.start > from + a || m.end < from + b || m.value === null || m.value === false) continue;
        const type = schema.marks[m.name];
        if (!type) continue;
        pmMarks.push(type.spec.attrs ? type.create({ value: m.value }) : type.create());
      }
      nodes.push(schema.text(line.slice(a, b), pmMarks));
    }
    return schema.node('paragraph', null, nodes);
  });
  return schema.node('doc', null, paragraphs);
}

/** The note's text and marks from a ProseMirror doc: paragraphs joined by "\n". */
export function fromDoc(doc: Node): Content {
  const parts: string[] = [];
  const marks: TextMark[] = [];
  let offset = 0;
  doc.forEach((para, _, i) => {
    if (i > 0) offset += 1;
    para.forEach((child) => {
      const text = child.text ?? '';
      for (const m of child.marks) {
        const name = m.type.name, value = valueOf(m);
        // Continue the same mark from the previous text node, if it ends right here.
        const prev = marks.find((x) => x.name === name && x.end === offset && x.value === value);
        if (prev) prev.end = offset + text.length;
        else marks.push({ start: offset, end: offset + text.length, name, value });
      }
      offset += text.length;
    });
    parts.push(para.textContent);
  });
  return { text: parts.join('\n'), marks };
}

/** The value of each mark on every character (null where it isn't set). */
function values(c: Content, name: string): unknown[] {
  const out: unknown[] = new Array(c.text.length).fill(null);
  for (const m of c.marks) {
    if (m.name !== name || m.value === null || m.value === false) continue;
    for (let i = Math.max(0, m.start); i < Math.min(m.end, out.length); i++) out[i] = m.value;
  }
  return out;
}

/** The doc's text and modeled marks now. */
export function contentOf(doc: A.Doc<any>): Content {
  const text = typeof doc.text === 'string' ? doc.text : String(doc.text ?? '');
  let marks: TextMark[] = [];
  try {
    marks = A.marks(doc, ['text']).filter((m) => (MARKS as readonly string[]).includes(m.name)) as TextMark[];
  } catch {
    // No text object: nothing to format.
  }
  return { text, marks };
}

/** Same text and formatting. Line breaks don't count: the editor can't format them (they're
 *  paragraph boundaries), so whatever the doc has there stays. */
export function sameContent(a: Content, b: Content): boolean {
  if (a.text !== b.text) return false;
  return MARKS.every((n) => {
    const vb = values(b, n);
    return values(a, n).every((v, i) => a.text[i] === '\n' || v === vb[i]);
  });
}

/**
 * Inside `A.change`: brings the doc's text and marks to `want`, with one splice for the text
 * (common prefix and suffix kept) and marks only where they differ, so concurrent edits elsewhere
 * merge cleanly.
 */
export function applyContent(d: any, want: Content): void {
  const have = contentOf(d);
  if (have.text !== want.text) {
    const a = have.text, b = want.text;
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    A.splice(d, ['text'], p, a.length - p - s, b.slice(p, b.length - s));
  }
  const now = contentOf(d);
  for (const name of MARKS as readonly MarkName[]) {
    const cur = values(now, name), tgt = values(want, name);
    for (let k = 0; k < tgt.length; k++) if (want.text[k] === '\n') tgt[k] = cur[k];
    let i = 0;
    while (i < tgt.length) {
      if (cur[i] === tgt[i]) {
        i++;
        continue;
      }
      const v = tgt[i];
      let j = i + 1;
      while (j < tgt.length && cur[j] !== tgt[j] && tgt[j] === v) j++;
      if (v === null) A.unmark(d, ['text'], { start: i, end: j, expand: 'none' }, name);
      else A.mark(d, ['text'], { start: i, end: j, expand: 'after' }, name, v as A.MarkValue);
      i = j;
    }
  }
}

/** The smallest replacement that turns `from` into `to`, as [start, endInFrom, endInTo]. */
export function diffRange(from: Node, to: Node): [number, number, number] | undefined {
  const start = from.content.findDiffStart(to.content);
  if (start == null) return undefined;
  let { a, b } = from.content.findDiffEnd(to.content as Fragment)!;
  const overlap = start - Math.min(a, b);
  if (overlap > 0) {
    a += overlap;
    b += overlap;
  }
  return [start, a, b];
}

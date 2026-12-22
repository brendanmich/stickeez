import { beforeAll, describe, expect, it } from 'vitest';
import { A } from './automerge.js';
import { notesFrom, spans, title, type Note } from './notes.js';

const note = (text: string, marks: Note['marks'] = [], baseFontSize = 12): Note => ({
  noteId: 'n',
  docId: 'd',
  order: 0,
  color: 'yellow',
  text,
  marks,
  baseFont: 'Helvetica',
  baseFontSize,
});

describe('spans', () => {
  it('cuts text at mark boundaries and merges equal runs', () => {
    const s = spans(
      note('Hello bold world', [
        { start: 6, end: 10, name: 'bold', value: true },
        { start: 6, end: 16, name: 'color', value: '#ff0000' },
        { start: 11, end: 16, name: 'fontSize', value: 24 },
      ]),
    );
    expect(s).toEqual([
      { text: 'Hello ' },
      { text: 'bold', bold: true, color: '#ff0000' },
      { text: ' ', color: '#ff0000' },
      { text: 'world', color: '#ff0000', scale: 2 },
    ]);
  });

  it('ignores cleared marks, bad colors and out-of-range marks', () => {
    const s = spans(
      note('abc', [
        { start: 0, end: 3, name: 'bold', value: null },
        { start: 0, end: 3, name: 'color', value: 'red; background: url(x)' },
        { start: 2, end: 99, name: 'italic', value: true },
      ]),
    );
    expect(s).toEqual([{ text: 'ab' }, { text: 'c', italic: true }]);
  });
});

describe('notesFrom', () => {
  beforeAll(async () => {
    // Node: the slim build needs its WASM handed over as bytes.
    const fs = await import('node:fs');
    const { createRequire } = await import('node:module');
    const wasm = createRequire(import.meta.url).resolve('@automerge/automerge/automerge.wasm');
    await A.initializeWasm(fs.readFileSync(wasm));
  });

  it("lists live notes in the Mac's order, skipping deleted ones and docs not yet pulled", () => {
    const index = A.from<any>({
      notes: {
        A: { docId: new A.ImmutableString('dA'), order: 2 },
        B: { docId: new A.ImmutableString('dB'), order: 1 },
        C: { docId: new A.ImmutableString('dC'), order: 0, deletedAt: new Date() },
        D: { docId: new A.ImmutableString('dD'), order: 3 },
      },
    });
    const doc = (text: string, color: string) => A.from<any>({ text, color: new A.ImmutableString(color), baseFontSize: 14 });
    const docs = new Map([
      ['dA', doc('Alpha\nmore', 'blue')],
      ['dB', doc('\n  Beta', 'nonsense')],
      ['dC', doc('Gone', 'pink')],
    ]);
    const notes = notesFrom(index, docs);
    expect(notes.map((n) => [n.noteId, n.color, n.baseFontSize])).toEqual([
      ['B', 'yellow', 14],
      ['A', 'blue', 14],
    ]);
    expect(notes.map(title)).toEqual(['Beta', 'Alpha']);
  });
});

import { beforeAll, describe, expect, it } from 'vitest';
import { A } from './automerge.js';
import { loadAutomergeInNode } from './test-wasm.js';
import { applyContent, contentOf, fromDoc, sameContent, toDoc, type Content } from './editor.js';

const note = (text: string, marks: Content['marks'] = []) => ({ text, marks });

describe('the editor model', () => {
  beforeAll(loadAutomergeInNode);

  it('round-trips text and marks through ProseMirror, one paragraph per line', () => {
    const c = note('Buy milk\nCall mom\n\nPay rent', [
      { start: 4, end: 8, name: 'bold', value: true },
      { start: 9, end: 13, name: 'color', value: '#FF0000' },
      { start: 14, end: 17, name: 'fontSize', value: 18 },
    ]);
    const doc = toDoc(c);
    expect(doc.childCount).toBe(4);
    expect(sameContent(fromDoc(doc), c)).toBe(true);
  });

  it('keeps a mark that runs across a line break as one', () => {
    const c = note('ab\ncd', [{ start: 1, end: 4, name: 'italic', value: true }]);
    expect(sameContent(fromDoc(toDoc(c)), c)).toBe(true);
  });

  it('writes only what changed into the Automerge doc, so concurrent edits merge', () => {
    let base = A.change(A.init<any>(), (d: any) => {
      d.text = 'Buy milk\nCall mom';
    });
    const phone = A.change(A.clone(base), (d: any) => applyContent(d, note('Buy milk\nBuy eggs\nCall mom', [{ start: 0, end: 3, name: 'bold', value: true }])));
    const mac = A.change(A.clone(base), (d: any) => A.splice(d, ['text'], 17, 0, ' today'));
    base = A.merge(A.merge(base, phone), mac);
    const merged = contentOf(base);
    expect(merged.text).toBe('Buy milk\nBuy eggs\nCall mom today');
    expect(merged.marks).toContainEqual({ start: 0, end: 3, name: 'bold', value: true });
  });

  it('removes a mark the editor removed', () => {
    let doc = A.change(A.init<any>(), (d: any) => {
      d.text = 'hello';
    });
    doc = A.change(doc, (d: any) => applyContent(d, note('hello', [{ start: 0, end: 5, name: 'underline', value: true }])));
    doc = A.change(doc, (d: any) => applyContent(d, note('hello')));
    expect(contentOf(doc).marks).toEqual([]);
  });

  it("keeps edits from elsewhere the editor hasn't shown yet", () => {
    const doc = A.change(A.init<any>(), (d: any) => {
      d.text = 'Buy milk';
    });
    const shown = A.getHeads(doc);
    const mac = A.change(doc, (d: any) => A.splice(d, ['text'], 8, 0, ' and eggs'));
    // The editor still shows 'Buy milk' when the user types '!' at the start.
    const { newDoc } = A.changeAt(mac, shown, (d: any) => applyContent(d, note('!Buy milk')));
    expect(contentOf(newDoc).text).toBe('!Buy milk and eggs');
  });
});

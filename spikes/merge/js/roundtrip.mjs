// Loads the Swift-written doc, checks it, edits it the way the PWA would, and saves js.automerge.
import fs from 'node:fs';
import * as A from '@automerge/automerge';

const dir = process.argv[2];
let doc = A.load(fs.readFileSync(`${dir}/swift.automerge`));
const ok = (name, cond, detail = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` — ${detail}`}`); if (!cond) process.exitCode = 1; };
ok('JS reads Swift text', doc.text === 'from swift: café 👩‍👩‍👧', JSON.stringify(doc.text));
const marks = A.marks(doc, ['text']);
ok('JS reads Swift bold mark', marks.length === 1 && marks[0].name === 'bold' && marks[0].start === 0 && marks[0].end === 4, JSON.stringify(marks));
doc = A.change(doc, (d) => {
  A.splice(d, ['text'], d.text.length, 0, ' + js ✨');
  const at = d.text.indexOf('js');
  A.mark(d, ['text'], { start: at, end: at + 2, expand: 'none' }, 'bold', true);
});
fs.writeFileSync(`${dir}/js.automerge`, A.save(doc));
console.log(`JS @automerge/automerge ${JSON.parse(fs.readFileSync(new URL('./node_modules/@automerge/automerge/package.json', import.meta.url))).version}: wrote js.automerge`);

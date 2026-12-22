// Tests only. Node: the slim Automerge build needs its WASM handed over as bytes.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { A } from './automerge.js';

export async function loadAutomergeInNode(): Promise<void> {
  await A.initializeWasm(fs.readFileSync(createRequire(import.meta.url).resolve('@automerge/automerge/automerge.wasm')));
}

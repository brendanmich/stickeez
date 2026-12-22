// Automerge's WASM build, loaded from our own origin (no inline base64, no CDN). The server's CSP
// allows WebAssembly with 'wasm-unsafe-eval' (plan §8.6).
import * as A from '@automerge/automerge/slim';
import wasmUrl from '@automerge/automerge/automerge.wasm?url';

let ready: Promise<void> | undefined;

export function loadAutomerge(): Promise<void> {
  return (ready ??= A.initializeWasm(wasmUrl).then(() => undefined));
}

export { A };

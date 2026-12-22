// The PWA build. Output goes to web/dist, which the server serves from its own origin.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import react from '@vitejs/plugin-react';
import { defineConfig, defaultClientConditions, type Plugin } from 'vite';

/**
 * Writes dist/sw.js from src/sw.js with the list of built files to precache and a version that
 * changes with them, so the app shell opens offline and a new build replaces the old one.
 */
function serviceWorker(): Plugin {
  return {
    name: 'stickeez-service-worker',
    apply: 'build',
    writeBundle(options) {
      const dir = options.dir!;
      const files = fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile() && f.name !== 'sw.js')
        .map((f) => '/' + path.relative(dir, path.join(f.parentPath, f.name)).split(path.sep).join('/'))
        .map((f) => (f === '/index.html' ? '/' : f))
        .sort();
      // Contents, not just names: an icon or the manifest can change without being renamed.
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update(fs.readFileSync(path.join(dir, f === '/' ? 'index.html' : f.slice(1))));
      const version = hash.digest('hex').slice(0, 12);
      const source = fs.readFileSync(path.resolve(import.meta.dirname, 'src/sw.js'), 'utf8');
      fs.writeFileSync(path.join(dir, 'sw.js'), source.replace("'__VERSION__'", JSON.stringify(version)).replace('__FILES__', JSON.stringify(files)));
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorker()],
  resolve: { conditions: ['source', ...defaultClientConditions] },
  build: { target: 'es2022', assetsInlineLimit: 0, sourcemap: false },
  server: {
    // `pnpm dev`: the API and sync socket come from a local server on 8787.
    proxy: { '/v1': { target: 'http://localhost:8787', ws: true } },
  },
});

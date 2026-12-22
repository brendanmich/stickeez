// Health check, the one-time setup / reset page, and the PWA (web/dist).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { isLocalUrl } from '../config.js';
import { needsSetup } from '../admin.js';
import type { Ctx } from '../context.js';
import { VERSION } from '../version.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
const FILES: Record<string, string> = {
  '/setup': 'setup.html',
  '/setup.js': 'setup.js',
  '/setup.css': 'setup.css',
};
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  wasm: 'application/wasm',
  png: 'image/png',
  svg: 'image/svg+xml',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
};

export async function healthWarnings(ctx: Ctx): Promise<string[]> {
  const warnings: string[] = [];
  if (!isLocalUrl(new URL(ctx.config.publicUrl)) && !ctx.config.secureCookies) warnings.push('public URL is not https');
  if (await needsSetup(ctx.store)) warnings.push('no admin yet: open the setup link from the server log');
  return warnings;
}

export function pageRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true, version: VERSION, warnings: await healthWarnings(ctx) }));

  for (const [route, file] of Object.entries(FILES)) {
    const body = fs.readFileSync(new URL(file, STATIC_DIR));
    const type = TYPES[file.split('.').pop()!]!;
    app.get(route, async (_req, reply) => reply.type(type).header('Cache-Control', 'no-cache').send(body));
  }

  servePwa(app, ctx.config.webDir);
}

/**
 * Every file of the built PWA, read once at startup, each at its own route (no wildcard, so
 * unknown paths still get the JSON 404). Vite's hashed files under /assets never change; the page,
 * the service worker and the manifest are revalidated every time, so updates show up. Text and
 * WebAssembly are compressed once here (Heroku's router doesn't): Automerge's WASM is 4.7 MB raw,
 * about 1.3 MB with Brotli.
 */
function servePwa(app: FastifyInstance, dir: string): void {
  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    app.get('/', async (_req, reply) =>
      reply.type('text/plain; charset=utf-8').send(`Stickeez server ${VERSION}. This build has no phone app (web/dist is missing).\n`),
    );
    return;
  }
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  for (const f of files) {
    const file = path.join(f.parentPath, f.name);
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const type = TYPES[rel.split('.').pop()!];
    if (!type) continue;
    const body = fs.readFileSync(file);
    const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const route = rel === 'index.html' ? '/' : `/${rel}`;
    const br = type.startsWith('image/png') ? undefined : zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } });
    const gzip = br && zlib.gzipSync(body, { level: 9 });
    app.get(route, async (req, reply) => {
      reply.type(type).header('Cache-Control', cache).header('Vary', 'Accept-Encoding');
      const accepts = String(req.headers['accept-encoding'] ?? '');
      if (br && /\bbr\b/.test(accepts)) return reply.header('Content-Encoding', 'br').send(br);
      if (gzip && /\bgzip\b/.test(accepts)) return reply.header('Content-Encoding', 'gzip').send(gzip);
      return reply.send(body);
    });
  }
}

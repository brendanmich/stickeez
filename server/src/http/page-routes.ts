// Health check and the small pages served before the PWA exists: the one-time setup / reset page.
import fs from 'node:fs';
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

  // Placeholder until the PWA is served from here (Phase 3).
  app.get('/', async (_req, reply) =>
    reply.type('text/plain; charset=utf-8').send(`stickeez server ${VERSION}. The phone app is not part of this build yet.\n`),
  );
}

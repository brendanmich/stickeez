import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import type { Config } from './config.js';
import { createContext, type Ctx } from './context.js';
import type { Database } from './db/db.js';
import { adminRoutes } from './http/admin-routes.js';
import { authRoutes } from './http/auth-routes.js';
import { pageRoutes } from './http/page-routes.js';
import { installPlumbing, setSecurityHeaders } from './http/plumbing.js';
import { ErrorCode } from '@stickeez/shared';
import { pairingRoutes } from './http/pairing-routes.js';
import { userRoutes } from './http/user-routes.js';
import { syncRoutes } from './sync/socket.js';

/** Request bodies are small JSON; blobs travel over the socket. */
const BODY_LIMIT = 256 * 1024;

export async function buildApp(
  config: Config,
  db: Database,
  opts: { logger?: boolean | object } = {},
): Promise<{ app: FastifyInstance; ctx: Ctx }> {
  const ctx = await createContext(config, db);
  const app = Fastify({
    logger: opts.logger ?? {
      level: config.logLevel,
      // Never log credentials or note data (§13 "no plaintext ever logged").
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
    // A number means "trust that many proxy hops".
    trustProxy: typeof config.trustProxy === 'number' ? hops(config.trustProxy) : config.trustProxy,
    bodyLimit: BODY_LIMIT,
    routerOptions: { maxParamLength: 200 },
    // Errors raised while routing (malformed URL, oversized path parameter) skip the route hooks,
    // so give them the same headers and error shape here, without echoing the URL.
    frameworkErrors: (err, _req, res) => {
      const reply = res as unknown as FastifyReply; // the option's generic reply type is too narrow
      setSecurityHeaders(reply, config.publicUrl.startsWith('https:'), true);
      const status = err.statusCode ?? 400;
      void reply.code(status).send({ error: { code: ErrorCode.BadRequest, message: status === 414 ? 'URL too long' : "The request wasn't valid." } });
    },
  });

  // Registered before our hooks: its onRequest marks upgrade requests, and its onResponse then
  // destroys the socket of any upgrade we refuse (e.g. a cross-origin one). Otherwise a refused
  // upgrade would hold its socket open.
  // Sized from the server-wide blob ceiling, which no quota can exceed. Base64url inflates blobs
  // by 4/3; leave headroom for the JSON around them.
  await app.register(websocket, { options: { maxPayload: Math.ceil((config.maxBlobBytesCeiling * 4) / 3) + 64 * 1024 } });
  installPlumbing(app, ctx);
  await app.register(cookie);
  await app.register(rateLimit, { max: config.limits.globalPerMinute, timeWindow: '1 minute' });

  pageRoutes(app, ctx);
  authRoutes(app, ctx);
  await app.register(async (scoped) => pairingRoutes(scoped, ctx));
  await app.register(async (scoped) => userRoutes(scoped, ctx));
  await app.register(async (scoped) => adminRoutes(scoped, ctx));
  await app.register(async (scoped) => syncRoutes(scoped, ctx));

  app.addHook('onClose', async () => {
    await db.close();
  });
  return { app, ctx };
}

function hops(n: number) {
  return (_address: string, hop: number) => hop < n;
}

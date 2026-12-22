// Cross-cutting HTTP behavior: security headers, Origin checks, errors, and session lookup.
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@stickeez/shared';
import type { SessionRes } from '@stickeez/shared';
import type { Ctx } from '../context.js';
import type { IssuedSession } from '../auth/tokens.js';
import { unauthorized } from '../auth/tokens.js';
import type { DeviceRow, UserRow } from '../store.js';
import { ApiError } from '../util.js';

export const REFRESH_COOKIE = 'stickeez_refresh';
export const REFRESH_COOKIE_PATH = '/v1/auth';

export type Session = { user: UserRow; device: DeviceRow };

declare module 'fastify' {
  interface FastifyRequest {
    auth?: Session;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Security headers for every response, including router-level errors (see `frameworkErrors`). */
export function setSecurityHeaders(reply: FastifyReply, https: boolean, api: boolean): void {
  reply.header('Content-Security-Policy', CSP);
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), interest-cohort=()');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  if (https) reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  if (api) reply.header('Cache-Control', 'no-store');
}

export function installPlumbing(app: FastifyInstance, ctx: Ctx): void {
  const https = ctx.config.publicUrl.startsWith('https:');

  app.addHook('onSend', async (req, reply) => {
    // The matched route, not the raw URL, so percent-encoded paths are classified correctly.
    setSecurityHeaders(reply, https, (req.routeOptions.url ?? req.url).startsWith('/v1/'));
  });

  // CSRF and cross-site WebSocket hijacking (§8.6), for every path: a prefix test on the raw URL
  // would miss percent-encoded spellings of the same route. Browsers always send Origin on these
  // requests; the Mac agent sends none and authenticates with a bearer token, not a cookie.
  app.addHook('onRequest', async (req) => {
    const isUpgrade = req.headers.upgrade?.toLowerCase() === 'websocket';
    if (SAFE_METHODS.has(req.method) && !isUpgrade) return;
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== ctx.config.origin) {
      throw new ApiError(403, ErrorCode.BadOrigin, 'Cross-origin request refused.');
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw new ApiError(403, ErrorCode.BadOrigin, 'Cross-site request refused.');
    }
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.code(404).send({ error: { code: ErrorCode.NotFound, message: `No route for ${req.method} ${req.url.split('?')[0]}.` } });
  });

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const status = err.statusCode ?? 500;
    if (status === 429) return reply.code(429).send({ error: { code: ErrorCode.RateLimited, message: 'Too many requests. Wait a minute and try again.' } });
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: ErrorCode.BadRequest, message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal', message: 'Something went wrong on the server. Try again.' } });
  });
}

export function clientInfo(req: FastifyRequest): { ip: string; userAgent?: string } {
  const ua = req.headers['user-agent'];
  return ua ? { ip: req.ip, userAgent: ua } : { ip: req.ip };
}

/** Resolves the bearer access token to an active device of an enabled user. */
export async function sessionFromToken(ctx: Ctx, token: string): Promise<(Session & { expiresAt: number }) | null> {
  const claims = await ctx.tokens.verifyAccess(token);
  if (!claims) return null;
  const device = await ctx.store.deviceById(claims.deviceId);
  if (!device || device.user_id !== claims.userId || device.state !== 'active') return null;
  const user = await ctx.store.userById(claims.userId);
  if (!user || user.disabled_at !== null) return null;
  return { user, device, expiresAt: claims.expiresAt };
}

function bearer(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}

export function requireSession(ctx: Ctx) {
  return async (req: FastifyRequest): Promise<void> => {
    const token = bearer(req);
    const session = token ? await sessionFromToken(ctx, token) : null;
    if (!session) throw unauthorized();
    await ctx.store.touchDevice(session.device.id);
    await ctx.store.touchUser(session.user.id);
    req.auth = { user: session.user, device: session.device };
  };
}

export function requireAdmin(ctx: Ctx) {
  const session = requireSession(ctx);
  return async (req: FastifyRequest): Promise<void> => {
    await session(req);
    if (req.auth!.user.role !== 'admin') throw new ApiError(403, ErrorCode.Forbidden, 'Only an admin can do that.');
  };
}

export function auth(req: FastifyRequest): Session {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export function userInfo(user: UserRow): SessionRes['user'] {
  return { id: user.id, username: user.username, role: user.role, initialized: user.key_epoch !== null, keyEpoch: user.key_epoch };
}

/** Web devices get the refresh token as an HttpOnly cookie; Macs get it in the body. */
export function sendSession(ctx: Ctx, reply: FastifyReply, user: UserRow, device: DeviceRow, issued: IssuedSession): SessionRes {
  const body: SessionRes = {
    accessToken: issued.accessToken,
    accessTokenExpiresAt: issued.accessTokenExpiresAt,
    deviceId: device.id,
    user: userInfo(user),
  };
  if (device.kind === 'mac') {
    body.refreshToken = issued.refreshToken;
  } else {
    void reply.setCookie(REFRESH_COOKIE, issued.refreshToken, {
      httpOnly: true,
      secure: ctx.config.secureCookies,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      maxAge: ctx.config.refreshTokenTtlDays * 86_400,
    });
  }
  return body;
}

export function clearRefreshCookie(ctx: Ctx, reply: FastifyReply): void {
  void reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH, secure: ctx.config.secureCookies, sameSite: 'strict', httpOnly: true });
}

/**
 * The refresh token from the body (Mac) or the cookie (web). Cookie use requires a matching
 * Origin header, since a cookie is sent automatically and could be ridden by another site.
 */
export function refreshTokenFrom(ctx: Ctx, req: FastifyRequest, bodyToken: string | undefined): string | undefined {
  if (bodyToken) return bodyToken;
  const cookie = req.cookies[REFRESH_COOKIE];
  if (cookie && req.headers.origin !== ctx.config.origin) {
    throw new ApiError(403, ErrorCode.BadOrigin, 'Cookie sessions need a same-origin request.');
  }
  return cookie;
}

// Accounts, password and passkey sign-in, refresh rotation and sign-out (§7.4, §8.2).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CreateAccountReq,
  ErrorCode,
  LoginReq,
  PasskeyLoginReq,
  PasskeyRegisterReq,
  RefreshReq,
  SetPasswordReq,
  SetupReq,
  type DeviceInfo,
} from '@stickeez/shared';
import { hashInviteCode, needsSetup } from '../admin.js';
import { checkPasswordStrength } from '../auth/passwords.js';
import { unauthorized } from '../auth/tokens.js';
import { loginOptions, registrationOptions, verifyLogin, verifyRegistration } from '../auth/webauthn.js';
import type { Ctx } from '../context.js';
import { ApiError, parse, sha256 } from '../util.js';
import {
  auth,
  clearRefreshCookie,
  clientInfo,
  refreshTokenFrom,
  requireSession,
  sendSession,
  sessionFromToken,
  userInfo,
} from './plumbing.js';

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { store, tokens, hasher, config } = ctx;
  const strict = { config: { rateLimit: { max: config.limits.authPerMinute, timeWindow: '1 minute' } } };
  const session = requireSession(ctx);

  // First admin, from the one-time setup link printed on first boot.
  app.post('/v1/setup', strict, async (req) => {
    const body = parse(SetupReq, req.body);
    checkPasswordStrength(body.password, body.username);
    const passwordHash = await hasher.hash(body.password);
    const user = await store.tx(async () => {
      if (!(await store.consumePasswordToken(sha256(body.token), 'setup'))) throw await linkError(ctx, body.token, 'setup');
      if (!(await needsSetup(store))) throw new ApiError(400, ErrorCode.BadRequest, 'This server already has an admin. Sign in instead.');
      return store.createUser({ username: body.username, passwordHash, role: 'admin' });
    });
    await store.audit({ event: 'setup_completed', userId: user.id, ...clientInfo(req) });
    return { user: userInfo(user) };
  });

  // Set a password from a reset link (admin reset, or a user created with the CLI).
  app.post('/v1/auth/set-password', strict, async (req, reply) => {
    const body = parse(SetPasswordReq, req.body);
    const passwordHash = await hasher.hash(body.password);
    const user = await store.tx(async () => {
      const row = await store.consumePasswordToken(sha256(body.token), 'reset');
      const user = row?.user_id ? await store.userById(row.user_id) : undefined;
      if (!user) throw await linkError(ctx, body.token, 'reset');
      checkPasswordStrength(body.password, user.username);
      await store.setPasswordHash(user.id, passwordHash);
      return user;
    });
    ctx.loginFailures.reset(user.username);
    await store.audit({ event: 'password_set', userId: user.id, ...clientInfo(req) });
    return reply.code(204).send();
  });

  // Accounts are created only by the Mac agent (§7.1): browsers always send Origin, Macs don't.
  app.post('/v1/accounts', strict, async (req, reply) => {
    const body = parse(CreateAccountReq, req.body);
    if (req.headers.origin !== undefined || body.device.kind !== 'mac') {
      throw new ApiError(403, ErrorCode.MacRequired, 'Create your account in the Stickeez Mac app.');
    }
    const inviteHash = hashInviteCode(body.invite);
    const invalidInvite = new ApiError(400, ErrorCode.InvalidInvite, 'That invite code is wrong, expired or already used. Ask your server admin for a new one.');
    if (!(await store.usableInvite(inviteHash))) throw invalidInvite;
    if (await store.userByUsername(body.username)) throw new ApiError(409, ErrorCode.UsernameTaken, 'That username is taken. Choose another.');
    checkPasswordStrength(body.password, body.username);
    const passwordHash = await hasher.hash(body.password);
    const { user, device } = await store.tx(async () => {
      const invite = await store.usableInvite(inviteHash);
      if (!invite) throw invalidInvite;
      const user = await store.createUser({ username: body.username, passwordHash, role: invite.role });
      if (!(await store.markInviteUsed(invite.id, user.id))) throw invalidInvite;
      return { user, device: await store.createDevice(user.id, body.device) };
    });
    await store.audit({ event: 'account_created', userId: user.id, deviceId: device.id, ...clientInfo(req) });
    return reply.code(201).send(sendSession(ctx, reply, user, device, await tokens.issue(user.id, device.id)));
  });

  app.post('/v1/auth/login', strict, async (req, reply) => {
    const body = parse(LoginReq, req.body);
    refuseBrowserMac(req, body.device.kind);
    // Count the attempt before the slow hash, so concurrent guesses can't all slip past the limit.
    if (!ctx.loginFailures.hit(body.username)) {
      throw new ApiError(429, ErrorCode.RateLimited, 'Too many failed attempts. Try again in 15 minutes.');
    }
    const user = await store.userByUsername(body.username);
    if (!(await hasher.verify(user?.password_hash, body.password))) {
      await store.audit({ event: 'login_failed', userId: user?.id ?? null, ...clientInfo(req) });
      throw new ApiError(401, ErrorCode.InvalidCredentials, 'Wrong username or password.');
    }
    const u = user!;
    if (u.disabled_at !== null) throw new ApiError(403, ErrorCode.Forbidden, 'This account is disabled. Ask your server admin.');
    if (u.key_epoch === null && body.device.kind !== 'mac') {
      throw new ApiError(403, ErrorCode.AccountUninitialized, 'Finish setting up Stickeez on your Mac first.');
    }
    const device = await store.createDevice(u.id, body.device);
    ctx.loginFailures.reset(body.username);
    await store.audit({ event: 'login', userId: u.id, deviceId: device.id, ...clientInfo(req) });
    return sendSession(ctx, reply, u, device, await tokens.issue(u.id, device.id));
  });

  app.post('/v1/auth/refresh', strict, async (req, reply) => {
    const body = parse(RefreshReq, req.body ?? {});
    const token = refreshTokenFrom(ctx, req, body.refreshToken);
    if (!token) throw unauthorized();
    const outcome = await tokens.rotate(token);
    if (outcome.ok) return sendSession(ctx, reply, outcome.user, outcome.device, outcome.session);
    if (outcome.reason === 'reuse') {
      ctx.hub.closeDevice(outcome.userId!, outcome.deviceId!);
      await store.audit({ event: 'refresh_reuse', userId: outcome.userId ?? null, deviceId: outcome.deviceId ?? null, ...clientInfo(req) });
    }
    clearRefreshCookie(ctx, reply);
    throw unauthorized();
  });

  // Signing out revokes this device. Works with the access token or the refresh token.
  app.post('/v1/auth/logout', async (req, reply) => {
    const header = req.headers.authorization;
    let device = header?.startsWith('Bearer ') ? (await sessionFromToken(ctx, header.slice(7)))?.device : undefined;
    if (!device) {
      const body = parse(RefreshReq, req.body ?? {});
      const token = refreshTokenFrom(ctx, req, body.refreshToken);
      device = token ? await tokens.deviceForRefresh(token) : undefined;
    }
    if (device) {
      await store.revokeDevice(device.id);
      ctx.hub.closeDevice(device.user_id, device.id);
      await store.audit({ event: 'logout', userId: device.user_id, deviceId: device.id, ...clientInfo(req) });
    }
    clearRefreshCookie(ctx, reply);
    return reply.code(204).send();
  });

  // ---- passkeys ----

  app.post('/v1/auth/passkey/register/options', { preHandler: session }, async (req) => {
    return registrationOptions(config, ctx.challenges, store.forUser(auth(req).user.id));
  });

  app.post('/v1/auth/passkey/register/verify', { preHandler: session }, async (req) => {
    const body = parse(PasskeyRegisterReq, req.body);
    const { user, device } = auth(req);
    const result = await verifyRegistration(config, ctx.challenges, store.forUser(user.id), device.id, body.challengeId, body.response);
    await store.audit({ event: 'passkey_added', userId: user.id, deviceId: device.id, ...clientInfo(req) });
    return result;
  });

  app.post('/v1/auth/passkey/login/options', strict, async () => loginOptions(config, ctx.challenges));

  app.post('/v1/auth/passkey/login/verify', strict, async (req, reply) => {
    const body = parse(PasskeyLoginReq, req.body);
    refuseBrowserMac(req, body.device.kind);
    const credentialId = typeof body.response.id === 'string' ? body.response.id : '';
    const { passkey, newCounter } = await verifyLogin(
      config,
      ctx.challenges,
      await store.passkeyByCredentialId(credentialId),
      body.challengeId,
      body.response,
    );
    const user = (await store.userById(passkey.user_id))!;
    if (user.disabled_at !== null) throw new ApiError(403, ErrorCode.Forbidden, 'This account is disabled. Ask your server admin.');
    if (user.key_epoch === null && body.device.kind !== 'mac') {
      throw new ApiError(403, ErrorCode.AccountUninitialized, 'Finish setting up Stickeez on your Mac first.');
    }
    const device = await store.tx(async () => {
      await store.updatePasskeyCounter(passkey.id, newCounter);
      return store.createDevice(user.id, body.device);
    });
    await store.audit({ event: 'passkey_login', userId: user.id, deviceId: device.id, ...clientInfo(req) });
    return sendSession(ctx, reply, user, device, await tokens.issue(user.id, device.id));
  });
}

/** Says why a one-time link didn't work, and what to do instead. */
async function linkError(ctx: Ctx, token: string, purpose: 'setup' | 'reset'): Promise<ApiError> {
  const state = await ctx.store.passwordTokenState(sha256(token), purpose);
  const message =
    purpose === 'setup'
      ? {
          expired: 'This setup link has expired (links last an hour). Restart the server to get a new link in its log.',
          used: 'This setup link was already used.',
          unknown: 'This setup link is no longer valid. Use the newest link in the server log, or restart the server to get a new one.',
        }[state]
      : {
          expired: 'This link has expired. Ask your server admin for a new one.',
          used: 'This link was already used. Ask your server admin for a new one if you need it.',
          unknown: "This link isn't valid. Ask your server admin for a new one.",
        }[state];
  return new ApiError(400, ErrorCode.BadRequest, message);
}

/**
 * Browsers always send Origin; the Mac agent never does. A browser claiming to be a Mac would get
 * its refresh token in a readable body and could initialize keys (§7.1), so refuse it.
 */
function refuseBrowserMac(req: FastifyRequest, kind: DeviceInfo['kind']): void {
  if (kind === 'mac' && req.headers.origin !== undefined) {
    throw new ApiError(403, ErrorCode.MacRequired, 'A Mac signs in from the Stickeez Mac app.');
  }
}

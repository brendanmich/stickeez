// A signed-in user's own profile, devices, passkeys, key envelopes and log (§7.4).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ErrorCode, MAX_PULL_LIMIT, PutEnvelopesReq, Seq } from '@stickeez/shared';
import type { Ctx } from '../context.js';
import type { DeviceRow } from '../store.js';
import { ApiError, parse } from '../util.js';
import { auth, clientInfo, requireSession, userInfo } from './plumbing.js';

const LogQuery = z.object({
  after: z.coerce.number().pipe(Seq).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_PULL_LIMIT).default(MAX_PULL_LIMIT),
});

export function deviceSummary(d: DeviceRow, currentId?: string, connected?: boolean) {
  return {
    id: d.id,
    kind: d.kind,
    name: d.name,
    state: d.state,
    agreementPub: d.agreement_pub,
    createdAt: d.created_at,
    lastSeenAt: d.last_seen_at,
    revokedAt: d.revoked_at,
    current: d.id === currentId,
    ...(connected === undefined ? {} : { connected }),
  };
}

export function userRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { store } = ctx;
  app.addHook('preHandler', requireSession(ctx));

  app.get('/v1/me', async (req) => {
    const { user, device } = auth(req);
    return {
      user: userInfo(user),
      deviceId: device.id,
      logId: user.log_id,
      headSeq: user.head_seq,
      usage: { usedBytes: user.used_bytes, usedBlobs: user.used_blobs },
      quota: await store.effectiveQuota(user.id),
    };
  });

  app.get('/v1/devices', async (req) => {
    const { user, device } = auth(req);
    return {
      devices: (await store.forUser(user.id).devices()).map((d) => deviceSummary(d, device.id, ctx.hub.isConnected(user.id, d.id))),
    };
  });

  app.delete('/v1/devices/:id', async (req, reply) => {
    const { user, device } = auth(req);
    const { id } = req.params as { id: string };
    if (!(await store.forUser(user.id).revokeDevice(id))) throw new ApiError(404, ErrorCode.NotFound, "That device isn't on this account.");
    ctx.hub.closeDevice(user.id, id);
    await store.audit({ event: 'device_revoked', userId: user.id, deviceId: device.id, detail: { revoked: id }, ...clientInfo(req) });
    return reply.code(204).send();
  });

  app.get('/v1/passkeys', async (req) => {
    const passkeys = await store.forUser(auth(req).user.id).passkeys();
    return {
      passkeys: passkeys.map((p) => ({
        credentialId: p.credential_id,
        deviceId: p.device_id,
        backedUp: p.backed_up === 1,
        createdAt: p.created_at,
        lastUsedAt: p.last_used_at,
      })),
    };
  });

  app.delete('/v1/passkeys/:credentialId', async (req, reply) => {
    const { user, device } = auth(req);
    const { credentialId } = req.params as { credentialId: string };
    if (!(await store.forUser(user.id).deletePasskey(credentialId))) throw new ApiError(404, ErrorCode.NotFound, "That passkey isn't on this account.");
    await store.audit({ event: 'passkey_removed', userId: user.id, deviceId: device.id, ...clientInfo(req) });
    return reply.code(204).send();
  });

  // Wrapped account keys. The server stores them but can't open them (§8.3).
  app.get('/v1/keys/envelopes', async (req) => {
    const { user } = auth(req);
    return { epoch: user.key_epoch, envelopes: user.key_epoch === null ? [] : await store.forUser(user.id).envelopes(user.key_epoch) };
  });

  app.put('/v1/keys/envelopes', async (req) => {
    const { user, device } = auth(req);
    const body = parse(PutEnvelopesReq, req.body);
    const { initialized } = await store.forUser(user.id).putEnvelopes(body.epoch, body.envelopes, device);
    if (initialized) await store.audit({ event: 'keys_initialized', userId: user.id, deviceId: device.id, ...clientInfo(req) });
    return { epoch: body.epoch, initialized };
  });

  // The same pages as the socket's `pull`, for clients that only need a catch-up.
  app.get('/v1/log', async (req) => {
    const { user } = auth(req);
    const q = parse(LogQuery, req.query);
    const page = await store.forUser(user.id).pull(q.after, q.limit);
    return { logId: user.log_id, ...page };
  });
}

// /v1/admin/*: users, invites, devices and quotas. Nothing here can read or decrypt notes.
import type { FastifyInstance } from 'fastify';
import { CreateInviteReq, ErrorCode, QuotaPatch } from '@stickeez/shared';
import { createInvite, createResetLink, deleteUser, requireUser, setUserDisabled, userSummary } from '../admin.js';
import type { Ctx } from '../context.js';
import { ApiError, parse } from '../util.js';
import { auth, clientInfo, requireAdmin } from './plumbing.js';
import { deviceSummary } from './user-routes.js';

export function adminRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { store } = ctx;
  app.addHook('preHandler', requireAdmin(ctx));

  const target = (params: unknown) => requireUser(store, (params as { id: string }).id);
  const audit = async (req: Parameters<typeof auth>[0], event: string, detail: Record<string, unknown>) => {
    const { user, device } = auth(req);
    await store.audit({ event, userId: user.id, deviceId: device.id, detail, ...clientInfo(req) });
  };
  const quotas = async (userId: string | null) => ({
    overrides: await store.quotaOverrides(userId ?? 'default'),
    effective: await store.effectiveQuota(userId),
  });

  app.get('/v1/admin/users', async () => ({
    users: await Promise.all((await store.listUsers()).map((u) => userSummary(store, u))),
  }));

  app.post('/v1/admin/users/:id/disable', async (req) => {
    const user = await target(req.params);
    await setUserDisabled(store, user, true, ctx);
    await audit(req, 'admin_disable_user', { target: user.id });
    return userSummary(store, (await store.userById(user.id))!);
  });

  app.post('/v1/admin/users/:id/enable', async (req) => {
    const user = await target(req.params);
    await setUserDisabled(store, user, false, ctx);
    await audit(req, 'admin_enable_user', { target: user.id });
    return userSummary(store, (await store.userById(user.id))!);
  });

  app.delete('/v1/admin/users/:id', async (req, reply) => {
    const user = await target(req.params);
    await deleteUser(store, user, ctx);
    await audit(req, 'admin_delete_user', { target: user.id, username: user.username });
    return reply.code(204).send();
  });

  app.post('/v1/admin/users/:id/reset-password', async (req) => {
    const user = await target(req.params);
    await audit(req, 'admin_reset_password', { target: user.id });
    return createResetLink(store, user.id);
  });

  app.get('/v1/admin/users/:id/devices', async (req) => {
    const user = await target(req.params);
    return { devices: (await store.forUser(user.id).devices()).map((d) => deviceSummary(d)) };
  });

  app.delete('/v1/admin/users/:id/devices/:deviceId', async (req, reply) => {
    const user = await target(req.params);
    const { deviceId } = req.params as { deviceId: string };
    if (!(await store.forUser(user.id).revokeDevice(deviceId))) throw new ApiError(404, ErrorCode.NotFound, "That device isn't on this account.");
    ctx.hub.closeDevice(user.id, deviceId);
    await audit(req, 'admin_revoke_device', { target: user.id, revoked: deviceId });
    return reply.code(204).send();
  });

  app.get('/v1/admin/users/:id/quota', async (req) => quotas((await target(req.params)).id));

  app.put('/v1/admin/users/:id/quota', async (req) => {
    const user = await target(req.params);
    await store.setQuota(user.id, parse(QuotaPatch, req.body));
    await audit(req, 'admin_set_quota', { target: user.id });
    return quotas(user.id);
  });

  app.get('/v1/admin/quota', async () => quotas(null));

  app.put('/v1/admin/quota', async (req) => {
    await store.setQuota('default', parse(QuotaPatch, req.body));
    await audit(req, 'admin_set_default_quota', {});
    return quotas(null);
  });

  app.post('/v1/admin/invites', async (req, reply) => {
    const body = parse(CreateInviteReq, req.body ?? {});
    const invite = await createInvite(store, { ...body, createdBy: auth(req).user.id });
    await audit(req, 'admin_create_invite', { invite: invite.id, role: invite.role });
    return reply.code(201).send(invite);
  });

  app.get('/v1/admin/invites', async () => ({
    invites: (await store.listInvites()).map((i) => ({
      id: i.id,
      role: i.role,
      createdAt: i.created_at,
      expiresAt: i.expires_at,
      usedBy: i.used_by,
      usedAt: i.used_at,
      revokedAt: i.revoked_at,
    })),
  }));

  app.delete('/v1/admin/invites/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await store.revokeInvite(id))) throw new ApiError(404, ErrorCode.NotFound, 'No unused invite has that ID.');
    await audit(req, 'admin_revoke_invite', { invite: id });
    return reply.code(204).send();
  });
}

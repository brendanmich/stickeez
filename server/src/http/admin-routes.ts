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
  const audit = (req: Parameters<typeof auth>[0], event: string, detail: Record<string, unknown>) => {
    const { user, device } = auth(req);
    store.audit({ event, userId: user.id, deviceId: device.id, detail, ...clientInfo(req) });
  };

  app.get('/v1/admin/users', async () => ({ users: store.listUsers().map((u) => userSummary(store, u)) }));

  app.post('/v1/admin/users/:id/disable', async (req) => {
    const user = target(req.params);
    setUserDisabled(store, user, true, ctx);
    audit(req, 'admin_disable_user', { target: user.id });
    return userSummary(store, store.userById(user.id)!);
  });

  app.post('/v1/admin/users/:id/enable', async (req) => {
    const user = target(req.params);
    setUserDisabled(store, user, false, ctx);
    audit(req, 'admin_enable_user', { target: user.id });
    return userSummary(store, store.userById(user.id)!);
  });

  app.delete('/v1/admin/users/:id', async (req, reply) => {
    const user = target(req.params);
    deleteUser(store, user, ctx);
    audit(req, 'admin_delete_user', { target: user.id, username: user.username });
    return reply.code(204).send();
  });

  app.post('/v1/admin/users/:id/reset-password', async (req) => {
    const user = target(req.params);
    audit(req, 'admin_reset_password', { target: user.id });
    return createResetLink(store, user.id);
  });

  app.get('/v1/admin/users/:id/devices', async (req) => {
    return { devices: store.forUser(target(req.params).id).devices().map((d) => deviceSummary(d)) };
  });

  app.delete('/v1/admin/users/:id/devices/:deviceId', async (req, reply) => {
    const user = target(req.params);
    const { deviceId } = req.params as { deviceId: string };
    if (!store.forUser(user.id).revokeDevice(deviceId)) throw new ApiError(404, ErrorCode.NotFound, 'No such device');
    ctx.hub.closeDevice(user.id, deviceId);
    audit(req, 'admin_revoke_device', { target: user.id, revoked: deviceId });
    return reply.code(204).send();
  });

  app.get('/v1/admin/users/:id/quota', async (req) => {
    const user = target(req.params);
    return { overrides: store.quotaOverrides(user.id), effective: store.effectiveQuota(user.id) };
  });

  app.put('/v1/admin/users/:id/quota', async (req) => {
    const user = target(req.params);
    store.setQuota(user.id, parse(QuotaPatch, req.body));
    audit(req, 'admin_set_quota', { target: user.id });
    return { overrides: store.quotaOverrides(user.id), effective: store.effectiveQuota(user.id) };
  });

  app.get('/v1/admin/quota', async () => ({ overrides: store.quotaOverrides('default'), effective: store.effectiveQuota(null) }));

  app.put('/v1/admin/quota', async (req) => {
    store.setQuota('default', parse(QuotaPatch, req.body));
    audit(req, 'admin_set_default_quota', {});
    return { overrides: store.quotaOverrides('default'), effective: store.effectiveQuota(null) };
  });

  app.post('/v1/admin/invites', async (req, reply) => {
    const body = parse(CreateInviteReq, req.body ?? {});
    const invite = createInvite(store, { ...body, createdBy: auth(req).user.id });
    audit(req, 'admin_create_invite', { invite: invite.id, role: invite.role });
    return reply.code(201).send(invite);
  });

  app.get('/v1/admin/invites', async () => ({
    invites: store.listInvites().map((i) => ({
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
    if (!store.revokeInvite(id)) throw new ApiError(404, ErrorCode.NotFound, 'No unused invite with that ID');
    audit(req, 'admin_revoke_invite', { invite: id });
    return reply.code(204).send();
  });
}

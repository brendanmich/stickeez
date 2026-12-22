// Admin operations shared by the HTTP admin API and the CLI. Admins manage accounts; they can't
// read or restore anyone's notes (§7.1).
import { ErrorCode, type Role } from '@stickeez/shared';
import type { Ctx } from './context.js';
import type { Store, UserRow } from './store.js';
import { ApiError, inviteCode, normalizeInviteCode, randomSecret, sha256 } from './util.js';

export const SETUP_LINK_TTL_MS = 60 * 60_000;
export const RESET_LINK_TTL_MS = 24 * 60 * 60_000;

export function hashInviteCode(code: string): string {
  return sha256(normalizeInviteCode(code));
}

export async function createInvite(store: Store, input: { role: Role; expiresInDays: number; createdBy: string | null }, now = Date.now()) {
  const code = inviteCode();
  const expiresAt = now + input.expiresInDays * 86_400_000;
  const id = await store.createInvite({ codeHash: hashInviteCode(code), role: input.role, createdBy: input.createdBy, expiresAt }, now);
  return { id, code, role: input.role, expiresAt };
}

/**
 * The one-time link that creates the first admin. Printed to the server log on boot while no admin
 * exists. The token is in the URL fragment, so proxies and access logs never see it.
 */
export async function createSetupLink(store: Store, now = Date.now()): Promise<{ url: string; expiresAt: number }> {
  const token = randomSecret();
  const expiresAt = now + SETUP_LINK_TTL_MS;
  await store.createPasswordToken({ tokenHash: sha256(token), purpose: 'setup', userId: null, expiresAt }, now);
  return { url: `${store.config.publicUrl}/setup#setup=${token}`, expiresAt };
}

/** A one-time link where the user picks a new password. It grants no access to encrypted notes. */
export async function createResetLink(store: Store, userId: string, now = Date.now()): Promise<{ url: string; expiresAt: number }> {
  const token = randomSecret();
  const expiresAt = now + RESET_LINK_TTL_MS;
  await store.createPasswordToken({ tokenHash: sha256(token), purpose: 'reset', userId, expiresAt }, now);
  return { url: `${store.config.publicUrl}/setup#reset=${token}`, expiresAt };
}

export async function needsSetup(store: Store): Promise<boolean> {
  return (await store.activeAdminCount()) === 0;
}

export async function requireUser(store: Store, idOrUsername: string): Promise<UserRow> {
  const user = (await store.userById(idOrUsername)) ?? (await store.userByUsername(idOrUsername.toLowerCase()));
  if (!user) throw new ApiError(404, ErrorCode.NotFound, "That user doesn't exist.");
  return user;
}

async function guardLastAdmin(store: Store, user: UserRow): Promise<void> {
  if (user.role === 'admin' && user.disabled_at === null && (await store.activeAdminCount()) <= 1) {
    throw new ApiError(409, ErrorCode.LastAdmin, 'This is the only active admin. Make another admin first.');
  }
}

/** `ctx` is optional so the CLI can run against the database while the server is stopped or running. */
export async function setUserDisabled(store: Store, user: UserRow, disabled: boolean, ctx?: Ctx): Promise<void> {
  if (disabled) await guardLastAdmin(store, user);
  await store.setDisabled(user.id, disabled);
  if (disabled) ctx?.hub.closeUser(user.id);
}

export async function deleteUser(store: Store, user: UserRow, ctx?: Ctx): Promise<void> {
  await guardLastAdmin(store, user);
  await store.deleteUser(user.id);
  ctx?.hub.closeUser(user.id);
}

export async function userSummary(store: Store, user: UserRow & { active_devices?: number }) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    disabled: user.disabled_at !== null,
    initialized: user.key_epoch !== null,
    createdAt: user.created_at,
    lastSeenAt: user.last_seen_at,
    usedBytes: user.used_bytes,
    usedBlobs: user.used_blobs,
    activeDevices: user.active_devices ?? (await store.forUser(user.id).activeDeviceCount()),
  };
}

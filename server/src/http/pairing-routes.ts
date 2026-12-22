// Pairing a phone with a Mac (§8.4, crypto spec §5). The server only relays: the Mac checks the
// phone's tag and wraps the account key for it, keyed with a secret the server never sees. The
// phone gets a session only once the Mac has approved it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ErrorCode,
  PairingApproveReq,
  PairingClaimReq,
  PairingJoinReq,
  PairingResolveReq,
  type PairingClaimRes,
  type PairingJoinRes,
  type PairingStartRes,
  type PairingStatusRes,
} from '@stickeez/shared';
import type { Ctx } from '../context.js';
import { pairingState, type PairingRow } from '../store.js';
import { ApiError, parse, randomSecret, sha256 } from '../util.js';
import { auth, clientInfo, requireSession, sendSession } from './plumbing.js';

const notFound = () => new ApiError(404, ErrorCode.NotFound, "That pairing isn't on this server. Get a new code on your Mac.");

export function pairingRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { store, tokens, config } = ctx;
  // Resolving and joining are how a secret would be guessed: the auth limit. Claiming is polled
  // with a 256-bit token, so it gets a looser one.
  const strict = { config: { rateLimit: { max: config.limits.authPerMinute, timeWindow: '1 minute' } } };
  const polled = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

  // ---- the phone (no session yet) ----

  app.post('/v1/pairing/resolve', strict, async (req) => {
    const { lookup } = parse(PairingResolveReq, req.body);
    const p = await store.pairingByLookup(lookup);
    if (!p) throw notFound();
    return { pairingId: p.id };
  });

  app.post('/v1/pairing/:id/join', strict, async (req): Promise<PairingJoinRes> => {
    const body = parse(PairingJoinReq, req.body);
    // Say so now, before the Mac approves, if the phone couldn't be added anyway.
    const target = await store.pairing(pairingId(req));
    if (target) {
      const user = await store.userById(target.user_id);
      if (!user || user.disabled_at !== null) throw new ApiError(403, ErrorCode.Forbidden, 'This account is disabled. Ask your server admin.');
      const quota = await store.effectiveQuota(user.id);
      if ((await store.forUser(user.id).activeDeviceCount()) >= quota.maxDevices) {
        throw new ApiError(403, ErrorCode.DeviceLimit, `This account already has ${quota.maxDevices} devices, the most it can have. Remove one first.`);
      }
    }
    const claimToken = randomSecret();
    const joined = await store.joinPairing(pairingId(req), { ...body, claimHash: sha256(claimToken) });
    if (!joined) throw new ApiError(409, ErrorCode.Conflict, 'This pairing code was already used or has expired. Get a new one on your Mac.');
    return { claimToken };
  });

  app.post('/v1/pairing/claim', polled, async (req, reply): Promise<PairingClaimRes> => {
    const { claimToken } = parse(PairingClaimReq, req.body);
    const result = await store.claimPairing(sha256(claimToken));
    if (!result) return { state: 'refused' }; // rejected by the Mac (the token was cleared), or unknown
    const { pairing, device } = result;
    if (!device) return pairingState(pairing) === 'joined' ? { state: 'waiting' } : { state: 'refused' };
    const user = (await store.userById(pairing.user_id))!;
    if (user.disabled_at !== null) throw new ApiError(403, ErrorCode.Forbidden, 'This account is disabled. Ask your server admin.');
    await store.audit({ event: 'pairing_completed', userId: user.id, deviceId: device.id, detail: { mac: pairing.mac_device_id }, ...clientInfo(req) });
    const session = sendSession(ctx, reply, user, device, await tokens.issue(user.id, device.id));
    return { state: 'approved', ephPub: pairing.eph_pub!, envelope: pairing.envelope!, tag: pairing.approve_tag!, session };
  });

  // ---- the Mac ----

  app.register(async (mac) => {
    mac.addHook('preHandler', requireSession(ctx));

    const own = async (req: FastifyRequest): Promise<PairingRow> => {
      const { user, device } = auth(req);
      const p = await store.pairing(pairingId(req));
      if (!p || p.user_id !== user.id || p.mac_device_id !== device.id) throw notFound();
      return p;
    };

    mac.post('/v1/pairing', async (req, reply): Promise<PairingStartRes> => {
      const { user, device } = auth(req);
      if (device.kind !== 'mac') throw new ApiError(403, ErrorCode.MacRequired, 'Pair a phone from the Stickeez Mac app.');
      if (user.key_epoch === null) throw new ApiError(403, ErrorCode.AccountUninitialized, 'Finish setting up Stickeez on your Mac first.');
      const p = await store.startPairing(user.id, device.id);
      await store.audit({ event: 'pairing_started', userId: user.id, deviceId: device.id, ...clientInfo(req) });
      reply.code(201);
      return { pairingId: p.id, lookup: p.lookup!, expiresAt: p.expires_at };
    });

    mac.get('/v1/pairing/:id', async (req): Promise<PairingStatusRes> => {
      const p = await own(req);
      const state = pairingState(p);
      return state === 'joined'
        ? { state, phonePub: p.phone_pub!, tag: p.join_tag!, name: p.phone_name!, expiresAt: p.expires_at }
        : { state, expiresAt: p.expires_at };
    });

    mac.post('/v1/pairing/:id/approve', async (req) => {
      const p = await own(req);
      const body = parse(PairingApproveReq, req.body);
      if (!(await store.approvePairing(p.id, p.user_id, body))) {
        throw new ApiError(409, ErrorCode.Conflict, 'No phone is waiting on this pairing.');
      }
      return { state: 'approved' };
    });

    // The phone's tag didn't verify: it doesn't know the secret.
    mac.post('/v1/pairing/:id/reject', async (req) => {
      const p = await own(req);
      const after = await store.rejectPairingJoin(p.id, p.user_id);
      await store.audit({ event: 'pairing_rejected', userId: p.user_id, deviceId: p.mac_device_id, detail: { failures: after?.failures }, ...clientInfo(req) });
      return { state: after ? pairingState(after) : 'failed' };
    });

    mac.delete('/v1/pairing/:id', async (req, reply) => {
      const p = await own(req);
      await store.cancelPairing(p.id, p.user_id);
      return reply.code(204).send();
    });
  });
}

function pairingId(req: FastifyRequest): string {
  return (req.params as { id: string }).id;
}

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearer, createUser, json, loginWeb, ORIGIN, startServer, WEB, type TestServer } from './helpers.js';
import { VirtualAuthenticator } from './virtual-authenticator.js';

describe('passkeys', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  async function registerPasskey(token: string, authn: VirtualAuthenticator) {
    const h = { ...bearer(token), origin: ORIGIN };
    const opts = json(await s.app.inject({ method: 'POST', url: '/v1/auth/passkey/register/options', headers: h }));
    expect(opts.options.rp.id).toBe('localhost');
    expect(opts.options.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' });
    return s.app.inject({
      method: 'POST',
      url: '/v1/auth/passkey/register/verify',
      headers: h,
      payload: { challengeId: opts.challengeId, response: authn.register(opts.options) },
    });
  }

  async function passkeyLogin(authn: VirtualAuthenticator, opts: { userVerified?: boolean } = {}) {
    const o = json(await s.app.inject({ method: 'POST', url: '/v1/auth/passkey/login/options', headers: { origin: ORIGIN } }));
    return s.app.inject({
      method: 'POST',
      url: '/v1/auth/passkey/login/verify',
      headers: { origin: ORIGIN },
      payload: { challengeId: o.challengeId, response: authn.assert(o.options, opts), device: WEB },
    });
  }

  it('registers a passkey and signs in with it as a new web device', async () => {
    await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const authn = new VirtualAuthenticator(ORIGIN, 'localhost');
    const reg = await registerPasskey(phone.accessToken, authn);
    expect(reg.statusCode).toBe(200);

    const login = await passkeyLogin(authn);
    expect(login.statusCode).toBe(200);
    const session = json(login);
    expect(session.user.username).toBe('alice');
    expect(session.deviceId).not.toBe(phone.deviceId);
    expect(login.cookies.some((c) => c.name === 'stickeez_refresh')).toBe(true);

    const listed = json(await s.app.inject({ url: '/v1/passkeys', headers: bearer(session.accessToken) })).passkeys;
    expect(listed).toHaveLength(1);
    expect(listed[0].lastUsedAt).toBeTypeOf('number');
  });

  it('refuses unknown passkeys, reused challenges and missing user verification', async () => {
    await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const authn = new VirtualAuthenticator(ORIGIN, 'localhost');
    await registerPasskey(phone.accessToken, authn);

    const stranger = new VirtualAuthenticator(ORIGIN, 'localhost');
    stranger.userHandle = authn.userHandle;
    expect((await passkeyLogin(stranger)).statusCode).toBe(401);
    expect((await passkeyLogin(authn, { userVerified: false })).statusCode).toBe(401);

    const o = json(await s.app.inject({ method: 'POST', url: '/v1/auth/passkey/login/options', headers: { origin: ORIGIN } }));
    const payload = { challengeId: o.challengeId, response: authn.assert(o.options), device: WEB };
    const first = await s.app.inject({ method: 'POST', url: '/v1/auth/passkey/login/verify', headers: { origin: ORIGIN }, payload });
    expect(first.statusCode).toBe(200);
    const replay = await s.app.inject({ method: 'POST', url: '/v1/auth/passkey/login/verify', headers: { origin: ORIGIN }, payload });
    expect(replay.statusCode).toBe(400);
  });

  it('refuses a passkey made for another site', async () => {
    await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const phishing = new VirtualAuthenticator('https://evil.example', 'evil.example');
    expect((await registerPasskey(phone.accessToken, phishing)).statusCode).toBe(400);
    // Right RP ID, wrong origin: each check must hold on its own.
    const wrongOrigin = new VirtualAuthenticator('https://evil.example', 'localhost');
    expect((await registerPasskey(phone.accessToken, wrongOrigin)).statusCode).toBe(400);
    const wrongRp = new VirtualAuthenticator(ORIGIN, 'evil.example');
    expect((await registerPasskey(phone.accessToken, wrongRp)).statusCode).toBe(400);
  });

  it('refuses a sign-in assertion from the wrong origin for a registered passkey', async () => {
    await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const authn = new VirtualAuthenticator(ORIGIN, 'localhost');
    await registerPasskey(phone.accessToken, authn);
    (authn as unknown as { origin: string }).origin = 'https://evil.example';
    expect((await passkeyLogin(authn)).statusCode).toBe(401);
  });

  it('stores a passkey PRF envelope only for your own passkey, and drops it with the passkey', async () => {
    await createUser(s, 'alice');
    const phone = await loginWeb(s, 'alice');
    const authn = new VirtualAuthenticator(ORIGIN, 'localhost');
    const { credentialId } = json(await registerPasskey(phone.accessToken, authn));
    const h = bearer(phone.accessToken);
    const put = (cred: string) =>
      s.app.inject({
        method: 'PUT',
        url: '/v1/keys/envelopes',
        headers: h,
        payload: { epoch: 1, envelopes: [{ kind: 'passkey_prf', credentialId: cred, envelope: 'QUJD' }] },
      });
    expect((await put('bm90LW1pbmU')).statusCode).toBe(400);
    expect((await put(credentialId)).statusCode).toBe(200);
    expect(json(await s.app.inject({ url: '/v1/keys/envelopes', headers: h })).envelopes).toHaveLength(2);

    expect((await s.app.inject({ method: 'DELETE', url: `/v1/passkeys/${credentialId}`, headers: h })).statusCode).toBe(204);
    expect(json(await s.app.inject({ url: '/v1/keys/envelopes', headers: h })).envelopes.map((e: { kind: string }) => e.kind)).toEqual([
      'recovery',
    ]);
    expect((await passkeyLogin(authn)).statusCode).toBe(401);
  });

  it('refuses passkey sign-in to an account without keys', async () => {
    const mac = await createUser(s, 'alice', { initialize: false });
    // The PWA can't sign in before keys exist, so register the passkey from the Mac session.
    const authn = new VirtualAuthenticator(ORIGIN, 'localhost');
    const reg = await registerPasskey(mac.accessToken, authn);
    expect(reg.statusCode).toBe(200);
    expect(json(await passkeyLogin(authn)).error.code).toBe('account_uninitialized');
  });
});

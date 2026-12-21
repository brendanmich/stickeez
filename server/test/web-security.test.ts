// Phase 1 exit: cross-origin WebSocket upgrades are rejected. Plus CSRF and header checks (§8.6).
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createUser, MAC, ORIGIN, PASSWORD, startServer, WEB, type TestServer } from './helpers.js';

describe('web hardening', () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await startServer();
  });
  afterEach(() => s.close());

  it('rejects cross-origin WebSocket upgrades', async () => {
    await expect(Client.open(s.wsUrl, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
    await expect(Client.open(s.wsUrl, { origin: 'http://localhost:4000' })).rejects.toThrow('HTTP 403');
  });

  it('closes the socket of a refused upgrade itself, even if the client stays connected', async () => {
    const { port } = new URL(s.wsUrl);
    const socket = net.connect(Number(port), '127.0.0.1');
    let response = '';
    socket.on('data', (d) => (response += d.toString()));
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.write(
      'GET /v1/sync HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    await closed;
    expect(response).toMatch(/^HTTP\/1\.1 403/);
  });

  it('accepts same-origin (PWA) and origin-less (Mac) upgrades', async () => {
    const mac = await createUser(s, 'alice');
    for (const headers of [{ origin: ORIGIN }, {}] as Record<string, string>[]) {
      const c = await Client.open(s.wsUrl, headers);
      c.send({ type: 'auth', token: mac.accessToken });
      await c.next('hello');
      c.close();
    }
  });

  it('rejects cross-origin and cross-site state-changing requests', async () => {
    await createUser(s, 'alice');
    const payload = { username: 'alice', password: PASSWORD, device: WEB };
    const evil = await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload, headers: { origin: 'https://evil.example' } });
    expect(evil.statusCode).toBe(403);
    const crossSite = await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload, headers: { 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.statusCode).toBe(403);
    const sameOrigin = await s.app.inject({ method: 'POST', url: '/v1/auth/login', payload, headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' } });
    expect(sameOrigin.statusCode).toBe(200);
  });

  it('only accepts JSON bodies', async () => {
    const res = await s.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=alice&password=x',
    });
    expect(res.statusCode).toBe(415);
  });

  it('sends security headers, and no-store on the API', async () => {
    const page = await s.app.inject({ url: '/setup' });
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['x-frame-options']).toBe('DENY');
    const api = await s.app.inject({ url: '/v1/me' });
    expect(api.headers['cache-control']).toBe('no-store');
    expect(api.statusCode).toBe(401);
  });

  it('sends HSTS and Secure cookies when the public URL is https', async () => {
    const tls = await startServer({ publicUrl: 'https://notes.example.com' });
    try {
      const res = await tls.app.inject({ url: '/healthz' });
      expect(res.headers['strict-transport-security']).toContain('max-age=');
      expect(tls.ctx.config.secureCookies).toBe(true);
      expect(tls.ctx.config.rpId).toBe('notes.example.com');
    } finally {
      await tls.close();
    }
  });

  it('rate-limits sign-in per IP', async () => {
    const limited = await startServer({ limits: { globalPerMinute: 1000, authPerMinute: 3, failuresPerUsername: 100 } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await limited.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'nobody', password: 'x'.repeat(12), device: MAC } });
        codes.push(res.statusCode);
      }
      expect(codes).toEqual([401, 401, 401, 429]);
    } finally {
      await limited.close();
    }
  });
});

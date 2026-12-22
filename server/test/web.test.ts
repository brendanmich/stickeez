// Serving the built PWA (web/dist), and the device presence the PWA's "Mac offline" banner uses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, Client, createUser, json, loginWeb, settle, startServer, type TestServer } from './helpers.js';

describe('the PWA', () => {
  let s: TestServer;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickeez-web-'));
  beforeAll(async () => {
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Stickeez</title>');
    fs.writeFileSync(path.join(dir, 'assets/app-abc123.js'), 'console.log("x");'.repeat(200));
    fs.writeFileSync(path.join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a served type');
    s = await startServer({ webDir: dir });
  });
  afterAll(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves the page and service worker revalidated, hashed assets immutable, compressed when asked', async () => {
    const page = await s.app.inject({ method: 'GET', url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['cache-control']).toBe('no-cache');
    expect(page.headers['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect((await s.app.inject({ method: 'GET', url: '/sw.js' })).headers['cache-control']).toBe('no-cache');

    const asset = await s.app.inject({ method: 'GET', url: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip, deflate, br' } });
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.headers['content-encoding']).toBe('br');
    expect(zlib.brotliDecompressSync(asset.rawPayload).toString()).toBe('console.log("x");'.repeat(200));
    const gz = await s.app.inject({ method: 'GET', url: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip' } });
    expect(zlib.gunzipSync(gz.rawPayload).toString()).toBe('console.log("x");'.repeat(200));
    expect((await s.app.inject({ method: 'GET', url: '/assets/app-abc123.js' })).headers['content-encoding']).toBeUndefined();
  });

  it('leaves unknown paths and other file types to the JSON 404', async () => {
    for (const url of ['/notes.txt', '/assets/missing.js', '/v1/nope']) {
      const res = await s.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(json(res).error.code).toBe('not_found');
    }
  });

  it("reports which of the user's devices are connected right now", async () => {
    const mac = await createUser(s, 'alice');
    const web = await loginWeb(s, 'alice');
    const devices = async () => json(await s.app.inject({ method: 'GET', url: '/v1/devices', headers: bearer(web.accessToken) })).devices as { id: string; connected: boolean }[];
    expect((await devices()).find((d) => d.id === mac.deviceId)?.connected).toBe(false);
    const c = await Client.connect(s, mac.accessToken);
    expect((await devices()).find((d) => d.id === mac.deviceId)?.connected).toBe(true);
    c.close();
    await settle();
    expect((await devices()).find((d) => d.id === mac.deviceId)?.connected).toBe(false);
  });
});

describe('the style guide', () => {
  // docs/STYLEGUIDE.md: the setup page and the phone app share one set of color tokens.
  const tokens = (file: string) => {
    const css = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const block = /\/\* tokens:start \*\/([\s\S]*?)\/\* tokens:end \*\//.exec(css);
    if (!block) throw new Error(`${file} has no tokens block`);
    return block[1]!.trim();
  };

  it('keeps the setup page and the phone app on the same tokens', () => {
    expect(tokens('../static/setup.css')).toBe(tokens('../../web/src/styles.css'));
  });
});

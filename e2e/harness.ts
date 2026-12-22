// Shared by the end-to-end tests: a real server serving the built PWA, real Mac agents (dev mode,
// temporary Stickies folders) and headless Chromium phones with a virtual passkey authenticator.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const T = fs.mkdtempSync(path.join(os.tmpdir(), 'stickeez-e2e-'));
export const PORT = Number(process.env.E2E_PORT ?? 18788);
export const SERVER = `http://localhost:${PORT}`;
export const AGENT = path.join(ROOT, 'apps/mac/.build/debug/Stickeez');
export const PASSWORD = 'e2e-Plum-Orbit-7-lantern';
export const procs: ChildProcess[] = [];
/** E2E_SCREENSHOTS=<dir>: phone-sized screenshots of the main screens, for looking at the layout. */
export const SHOTS = process.env.E2E_SCREENSHOTS;
export const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
export const PHONE = { viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

export const ok = (msg: string) => console.log(`ok    ${msg}`);
export function fail(msg: string): never {
  console.log(`FAIL  ${msg}`);
  for (const f of ['server.log', 'alice/agent.log', 'bob/agent.log']) {
    const p = path.join(T, f);
    if (fs.existsSync(p)) console.log(`--- ${f}\n${fs.readFileSync(p, 'utf8').split('\n').slice(-25).join('\n')}`);
  }
  throw new Error(msg);
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(what: string, seconds: number, f: () => boolean | Promise<boolean>) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(150);
  }
  fail(`timed out waiting for ${what}`);
}

// ---- a user's Mac: temporary Stickies folder, dev-mode agent ----

export class Mac {
  readonly home: string;
  readonly stickies: string;
  private agent: ChildProcess | undefined;
  constructor(readonly user: string) {
    this.home = path.join(T, user);
    this.stickies = path.join(T, `${user}-stickies`);
    fs.mkdirSync(this.stickies, { recursive: true });
  }
  get env() {
    return { ...process.env, STICKEEZ_DEV: '1', STICKEEZ_HOME: this.home, STICKEEZ_STICKIES_DIR: this.stickies, STICKEEZ_DEV_PASSWORD: PASSWORD };
  }
  /** Writes the notes (uuid → text) as Stickies would: RTF in an .rtfd, plus the window state. */
  notes(notes: Record<string, string>) {
    for (const [uuid, text] of Object.entries(notes)) {
      fs.mkdirSync(path.join(this.stickies, `${uuid}.rtfd`), { recursive: true });
      execFileSync('textutil', ['-stdin', '-format', 'txt', '-convert', 'rtf', '-output', path.join(this.stickies, `${uuid}.rtfd/TXT.rtf`)], { input: text });
    }
    const uuids = fs.readdirSync(this.stickies).filter((f) => f.endsWith('.rtfd')).map((f) => f.slice(0, -5)).sort();
    execFileSync('python3', ['-I', '-c', `
import plistlib, sys
plistlib.dump([{"UUID": u, "Frame": "{{%d, 100}, {250, 200}}" % (40 * i), "Floating": False, "Translucent": False,
                "StickyColor": {"Red": 0.996, "Green": 0.957, "Blue": 0.612, "Alpha": 1.0}} for i, u in enumerate(sys.argv[2:])],
              open(sys.argv[1], "wb"), fmt=plistlib.FMT_XML)`, path.join(this.stickies, '.SavedStickiesState'), ...uuids]);
  }
  createAccount(invite: string) {
    execFileSync(AGENT, ['dev', 'create-account', '--server', SERVER, '--invite', invite, '--username', this.user], { env: this.env, stdio: 'ignore' });
  }
  status(): { state: string; outbox: number; waitingForStickies?: number } | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.home, 'status.json'), 'utf8'));
    } catch {
      return undefined;
    }
  }
  async run() {
    const log = fs.openSync(path.join(this.home, 'agent.log'), 'a');
    this.agent = spawn(AGENT, ['dev', 'run'], { env: this.env, stdio: ['ignore', log, log] });
    procs.push(this.agent);
    await waitFor(`${this.user}'s Mac to sync`, 30, () => this.status()?.state === 'live' && this.status()?.outbox === 0);
  }
  async stop() {
    if (!this.agent) return;
    const exited = new Promise((r) => this.agent!.once('exit', r));
    this.agent.kill();
    await exited;
    this.agent = undefined;
  }
  /** Opens a pairing on the Mac; resolves with the typed code, and `approved` when it's done. */
  async pair(): Promise<{ code: string; approved: Promise<void> }> {
    const out = path.join(T, `${this.user}-pairing.json`);
    fs.rmSync(out, { force: true });
    const p = spawn(AGENT, ['dev', 'pair', '--out', out], { env: this.env, stdio: 'ignore' });
    procs.push(p);
    const approved = new Promise<void>((resolve, reject) => p.once('exit', (c) => (c === 0 ? resolve() : reject(new Error(`dev pair exited ${c}`)))));
    await waitFor('the pairing code', 15, () => fs.existsSync(out));
    return { code: JSON.parse(fs.readFileSync(out, 'utf8')).code, approved };
  }
  /** A note's text as Stickies would show it. */
  text(uuid: string): string {
    return execFileSync('textutil', ['-convert', 'txt', '-stdout', path.join(this.stickies, `${uuid}.rtfd/TXT.rtf`)], { encoding: 'utf8' });
  }
  /** Whether `word` is bold in the note's file. */
  bold(uuid: string, word: string): boolean {
    const html = execFileSync('textutil', ['-convert', 'html', '-stdout', path.join(this.stickies, `${uuid}.rtfd/TXT.rtf`)], { encoding: 'utf8' });
    return new RegExp(`<b>[^<]*${word}`).test(html) || new RegExp(`font-weight: bold[^>]*>[^<]*${word}`).test(html);
  }
  /** Pretends Stickies is running (or not): the agent then never writes the files. */
  set stickiesRunning(running: boolean) {
    const marker = path.join(this.stickies, '.stickeez-simulated-running');
    if (running) fs.writeFileSync(marker, '');
    else fs.rmSync(marker, { force: true });
  }
  recoveryKey(): string {
    return fs.readFileSync(path.join(this.home, 'dev-recovery-key'), 'utf8').trim();
  }
}

// ---- a phone: a browser context with a virtual passkey authenticator that supports PRF ----

export async function phone(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  page.on('pageerror', (e) => console.log(`      page error: ${e.message}`));
  await page.goto(SERVER);
  return page;
}

export const shows = (page: Page, text: string) => page.getByText(text, { exact: false }).first().isVisible().catch(() => false);
export const pageText = (page: Page) => page.evaluate(() => document.body.innerText);

export async function pairPhone(page: Page, mac: Mac) {
  await page.getByRole('button', { name: 'Pair with your Mac' }).click();
  await page.getByRole('button', { name: 'Type the code' }).click();
  const { code, approved } = await mac.pair();
  await page.getByPlaceholder('XXXX-XXXX-XXXX-XXXX').fill(code);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  // The Mac would otherwise wait out the whole 10-minute pairing before anything failed.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), 30_000);
  });
  try {
    await Promise.race([approved, timeout]);
  } catch {
    fail(`${mac.user}'s Mac never approved the pairing`);
  } finally {
    clearTimeout(timer);
  }
  await waitFor('the passkey offer', 20, () => shows(page, 'Add a passkey?'));
}

// ---- the server ----

/** Builds the web app and the agent, starts the server, and returns a way to make invite codes. */
export async function startServer(): Promise<{ invite: () => string }> {
  execFileSync('pnpm', ['--filter', '@stickeez/web', 'build'], { cwd: ROOT, stdio: 'ignore' });
  execFileSync('swift', ['build'], { cwd: path.join(ROOT, 'apps/mac'), stdio: 'ignore' });
  const serverEnv = { ...process.env, STICKEEZ_PUBLIC_URL: SERVER, STICKEEZ_DATA_DIR: path.join(T, 'server'), STICKEEZ_WEB_DIR: path.join(ROOT, 'web/dist') };
  const serverLog = fs.openSync(path.join(T, 'server.log'), 'a');
  procs.push(
    spawn('node', ['--import', 'tsx', '--conditions=source', 'src/cli.ts', 'serve'], {
      cwd: path.join(ROOT, 'server'),
      env: { ...serverEnv, STICKEEZ_PORT: String(PORT), STICKEEZ_HOST: '127.0.0.1', STICKEEZ_LOG_LEVEL: 'warn' },
      stdio: ['ignore', serverLog, serverLog],
    }),
  );
  await waitFor('the server', 30, () => fetch(`${SERVER}/healthz`).then((r) => r.ok, () => false));
  return {
    invite: () =>
      JSON.parse(execFileSync('npx', ['tsx', '--conditions=source', 'src/cli.ts', 'user', 'invite', '--json'], { cwd: path.join(ROOT, 'server'), env: serverEnv, encoding: 'utf8' })).code as string,
  };
}

/** Runs `main`, then stops everything it started and deletes the temporary folder. */
export async function run(main: () => Promise<void>): Promise<void> {
  try {
    await main();
  } finally {
    for (const p of procs) p.kill();
    await sleep(300);
    fs.rmSync(T, { recursive: true, force: true });
  }
}

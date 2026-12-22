// Phase 3 exit criteria, end to end: a real server serving the built PWA, real Mac agents (dev
// mode, temporary Stickies folders) for two users, and headless Chromium as their phones.
//   1. A phone pairs with its Mac (typed code) and adds a passkey that can unlock (PRF).
//   2. It survives a reload ("force-quit") without pairing again, and gets live edits.
//   3. With its storage wiped, it recovers with the passkey alone, and with the recovery key.
//   4. A second user pairs their own phone and sees only their own notes.
//   5. Signing out deletes the phone's local data.
//   6. Pairing again on a phone that kept its passkey (a reinstall) doesn't fail on the passkey offer.
//   tsx phase3.ts        (builds web/ and the agent first; needs `npx playwright install chromium`)
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'stickeez-e2e3-'));
const PORT = 18788;
const SERVER = `http://localhost:${PORT}`;
const AGENT = path.join(ROOT, 'apps/mac/.build/debug/Stickeez');
const PASSWORD = 'e2e-Plum-Orbit-7-lantern';
const procs: ChildProcess[] = [];
/** E2E_SCREENSHOTS=<dir>: phone-sized screenshots of the main screens, for looking at the layout. */
const SHOTS = process.env.E2E_SCREENSHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
const PHONE = { viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

const ok = (msg: string) => console.log(`ok    ${msg}`);
function fail(msg: string): never {
  console.log(`FAIL  ${msg}`);
  for (const f of ['server.log', 'alice/agent.log', 'bob/agent.log']) {
    const p = path.join(T, f);
    if (fs.existsSync(p)) console.log(`--- ${f}\n${fs.readFileSync(p, 'utf8').split('\n').slice(-25).join('\n')}`);
  }
  throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, seconds: number, f: () => boolean | Promise<boolean>) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(150);
  }
  fail(`timed out waiting for ${what}`);
}

// ---- a user's Mac: temporary Stickies folder, dev-mode agent ----

class Mac {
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
  status(): { state: string; outbox: number } | undefined {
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
  recoveryKey(): string {
    return fs.readFileSync(path.join(this.home, 'dev-recovery-key'), 'utf8').trim();
  }
}

// ---- a phone: a browser context with a virtual passkey authenticator that supports PRF ----

async function phone(context: BrowserContext): Promise<Page> {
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

const shows = (page: Page, text: string) => page.getByText(text, { exact: false }).first().isVisible().catch(() => false);
const pageText = (page: Page) => page.evaluate(() => document.body.innerText);

async function pairPhone(page: Page, mac: Mac) {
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

// ---- the run ----

async function main() {
  console.log(`== building web and agent, starting server (${T})`);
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
  const invite = () =>
    JSON.parse(execFileSync('npx', ['tsx', '--conditions=source', 'src/cli.ts', 'user', 'invite', '--json'], { cwd: path.join(ROOT, 'server'), env: serverEnv, encoding: 'utf8' })).code as string;

  const alice = new Mac('alice');
  alice.notes({ A1: 'Buy milk\nCall mom', B2: 'Ideas for the weekend' });
  alice.createAccount(invite());
  await alice.run();
  await alice.stop(); // `dev pair` uses the same session files

  const browser = await chromium.launch();
  try {
    console.log('== 1. a phone pairs with its Mac and adds a passkey');
    const aliceCtx = await browser.newContext(PHONE);
    const a = await phone(aliceCtx);
    await shot(a, '1-welcome');
    await pairPhone(a, alice);
    ok('paired by typed code');
    await shot(a, '2-passkey-offer');
    await a.getByRole('button', { name: 'Create a passkey' }).click();
    await waitFor('the passkey', 20, () => shows(a, 'It signs you in and unlocks your notes'));
    ok('passkey added, and it can unlock (PRF envelope stored)');
    await a.getByRole('button', { name: 'Continue' }).click();
    await waitFor("alice's notes", 20, () => shows(a, 'Buy milk'));
    await waitFor('the second note', 10, async () => (await pageText(a)).includes('Buy milk') && (await a.locator('.page-note').count()) === 2);
    ok('the phone shows both notes');
    await shot(a, '3-pager');
    await a.getByRole('button', { name: 'Show all notes' }).click();
    await shot(a, '4-grid');
    await a.locator('.tile').nth(1).click();
    const page = await a.locator('.strip').evaluate((el) => Math.round(el.scrollLeft / el.clientWidth));
    if (page !== 1) fail(`opening the second note from the grid showed page ${page + 1}`);
    ok('a note opened from the grid shows that note');

    console.log('== 2. reload without pairing again, and live edits');
    await a.reload();
    await waitFor('notes after reload', 15, () => shows(a, 'Buy milk'));
    if (await shows(a, 'Pair with your Mac')) fail('asked to pair again after a reload');
    ok('after a reload the notes are there, no pairing needed');
    await alice.run();
    alice.notes({ A1: 'Buy milk\nCall mom\nLIVE-EDIT-7q pick up parcel' });
    await waitFor('the live edit', 15, () => shows(a, 'LIVE-EDIT-7q'));
    ok('an edit in Stickies shows up on the phone while it is open');

    console.log('== 3. storage wiped: recover with the passkey alone, then with the recovery key');
    await a.evaluate(() => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase('stickeez'); r.onsuccess = r.onerror = r.onblocked = () => resolve(); }));
    await aliceCtx.clearCookies();
    await a.reload();
    await waitFor('the welcome screen', 15, () => shows(a, 'Pair with your Mac'));
    await a.getByRole('button', { name: 'Sign in', exact: true }).click();
    await a.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await waitFor('notes after passkey sign-in', 20, () => shows(a, 'LIVE-EDIT-7q'));
    ok('signed in with the passkey, which unlocked the notes without the Mac or the recovery key');

    const fresh = await browser.newContext(PHONE); // no passkey here
    const r = await phone(fresh);
    await r.getByRole('button', { name: 'Sign in', exact: true }).click();
    await r.getByPlaceholder('Username').fill('alice');
    await r.getByPlaceholder('Password').fill(PASSWORD);
    await r.getByRole('button', { name: 'Sign in with password' }).click();
    await waitFor('the unlock screen', 15, () => shows(r, 'Unlock your notes'));
    await r.locator('textarea').fill(alice.recoveryKey());
    await r.getByRole('button', { name: 'Unlock' }).click();
    await waitFor('the passkey offer', 15, () => shows(r, 'Add a passkey?'));
    await r.getByRole('button', { name: 'Not now' }).click();
    await waitFor('notes after recovery-key unlock', 20, () => shows(r, 'LIVE-EDIT-7q'));
    ok('signed in with the password and unlocked with the recovery key');
    await fresh.close();

    console.log('== 4. a second user sees only their own notes');
    const bob = new Mac('bob');
    bob.notes({ C3: 'BOB-ONLY-x9 secret plan' });
    bob.createAccount(invite());
    await bob.run();
    await bob.stop();
    const bobCtx = await browser.newContext(PHONE);
    const b = await phone(bobCtx);
    await pairPhone(b, bob);
    await b.getByRole('button', { name: 'Not now' }).click();
    await waitFor("bob's note", 20, () => shows(b, 'BOB-ONLY-x9'));
    const bobText = await pageText(b);
    if (bobText.includes('Buy milk') || bobText.includes('LIVE-EDIT-7q')) fail("bob's phone shows alice's notes");
    if ((await pageText(a)).includes('BOB-ONLY-x9')) fail("alice's phone shows bob's note");
    ok("bob's phone shows bob's note only, and alice's shows none of bob's");

    console.log('== 5. signing out deletes the local data');
    await a.getByRole('button', { name: 'Settings' }).click();
    await shot(a, '5-settings');
    await a.getByRole('button', { name: 'Sign out…' }).click();
    await a.getByRole('button', { name: 'Sign out and delete from this phone' }).click();
    await waitFor('the welcome screen', 15, () => shows(a, 'Pair with your Mac'));
    const dbs = await a.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
    if (dbs.includes('stickeez')) fail(`local database still exists: ${dbs}`);
    ok('signed out; the local database is gone');

    console.log('== 6. set up again on a phone that still holds its passkey (a reinstall)');
    await pairPhone(a, alice);
    await a.getByRole('button', { name: 'Create a passkey' }).click();
    await waitFor('the existing-passkey note', 15, () => shows(a, 'You already have a passkey for this account'));
    await a.getByRole('button', { name: 'Continue' }).click();
    await waitFor('notes after pairing again', 20, () => shows(a, 'LIVE-EDIT-7q'));
    ok('offering a second passkey says the first one is still there, and carries on');
  } finally {
    await browser.close();
  }
  console.log('== all Phase 3 checks passed');
}

try {
  await main();
} finally {
  for (const p of procs) p.kill();
  await sleep(300);
  fs.rmSync(T, { recursive: true, force: true });
}

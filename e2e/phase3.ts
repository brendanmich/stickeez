// Phase 3 exit criteria, end to end: a real server serving the built PWA, real Mac agents (dev
// mode, temporary Stickies folders) for two users, and headless Chromium as their phones.
//   1. A phone pairs with its Mac (typed code) and adds a passkey that can unlock (PRF).
//   2. It survives a reload ("force-quit") without pairing again, and gets live edits.
//   3. With its storage wiped, it recovers with the passkey alone, and with the recovery key.
//   4. A second user pairs their own phone and sees only their own notes.
//   5. Signing out deletes the phone's local data.
//   6. Pairing again on a phone that kept its passkey (a reinstall) doesn't fail on the passkey offer.
//   tsx phase3.ts        (builds web/ and the agent first; needs `npx playwright install chromium`)
import { chromium } from 'playwright';
import { Mac, PASSWORD, PHONE, T, fail, ok, pageText, pairPhone, phone, run, shot, shows, startServer, waitFor } from './harness.js';

// ---- the run ----

async function main() {
  console.log(`== building web and agent, starting server (${T})`);
  const { invite } = await startServer();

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

await run(main);

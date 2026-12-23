// Phase 4 exit criteria, end to end: a real server, a real Mac agent (dev mode, a temporary
// Stickies folder and a simulated Stickies app) and headless Chromium as the phone.
//   1. Text typed on the phone appears in the Stickies file.
//   2. An edit in Stickies appears on the phone while the note is open.
//   3. Typing on both at once converges to the same text on both.
//   4. Bold from the phone's toolbar is written into the file.
//   5. While Stickies runs, nothing is written; once it quits, the waiting edit is.
//   6. Edits made on the phone while the agent was quit, and in Stickies meanwhile, are both kept.
//   7. Pulling down on a note, or on the notes grid, syncs now; a sideways swipe doesn't.
//   tsx phase4.ts        (builds web/ and the agent first; needs `npx playwright install chromium`)
import { chromium, type Page } from 'playwright';
import { Mac, PHONE, T, fail, ok, pageText, pairPhone, phone, run, shot, shows, startServer, waitFor } from './harness.js';

/** Puts the cursor at the end of line `line` (0-based) of the open note and types `text`. */
async function typeAt(page: Page, line: number, text: string) {
  await page.locator('.ProseMirror p').nth(line).click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

/** A one-finger drag from (x, y) by (dx, dy), as touch events. */
async function drag(page: Page, x: number, y: number, dx: number, dy: number, during?: () => Promise<void>) {
  const cdp = await page.context().newCDPSession(page);
  const at = (f: number) => [{ x: x + dx * f, y: y + dy * f }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i / 10) });
  await during?.();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** The open note's text, one line per paragraph (innerText would add a blank line between them). */
const editorText = async (page: Page) => (await page.locator('.ProseMirror p').allTextContents()).join('\n');

async function main() {
  console.log(`== building web and agent, starting server (${T})`);
  const { invite } = await startServer();
  const mac = new Mac('alice');
  mac.notes({ A1: 'Buy milk\nCall mom', B2: 'Ideas for the weekend' });
  mac.createAccount(invite());
  await mac.run();
  await mac.stop(); // `dev pair` uses the same session files

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext(PHONE);
    const p = await phone(ctx);
    await pairPhone(p, mac);
    await p.getByRole('button', { name: 'Not now' }).click();
    await mac.run();
    await waitFor('the notes', 20, () => shows(p, 'Buy milk'));

    console.log('== 1. typing on the phone reaches Stickies');
    await typeAt(p, 1, ' at 5');
    await shot(p, '6-editing');
    await waitFor('the phone edit in the Stickies file', 15, () => mac.text('A1').includes('Call mom at 5'));
    ok('a phone edit is written into the Stickies file');

    console.log('== 2. an edit in Stickies shows up in the open note');
    mac.notes({ A1: 'Buy milk and bread\nCall mom at 5' });
    await waitFor('the Stickies edit on the phone', 15, async () => (await editorText(p)).includes('milk and bread'));
    if ((await editorText(p)).includes('at 5 at 5')) fail('the phone edit came back twice');
    ok('a Stickies edit appears in the open editor, with nothing doubled');

    console.log('== 3. typing on both at once converges');
    mac.notes({ A1: 'Shopping: Buy milk and bread\nCall mom at 5' });
    await typeAt(p, 1, ', then dinner');
    const want = ['Shopping: Buy milk and bread', 'Call mom at 5, then dinner'];
    await waitFor('both edits in the file', 20, () => want.every((w) => mac.text('A1').includes(w)));
    await waitFor('both edits on the phone', 20, async () => {
      const t = await editorText(p);
      return want.every((w) => t.includes(w));
    });
    const fileText = mac.text('A1').trim();
    const phoneText = (await editorText(p)).trim();
    if (fileText !== phoneText) fail(`the file and the phone differ:\n${JSON.stringify(fileText)}\n${JSON.stringify(phoneText)}`);
    ok('concurrent edits on the phone and in Stickies end up the same on both');

    console.log('== 4. bold from the phone');
    await p.locator('.ProseMirror p').first().dblclick({ position: { x: 4, y: 6 } });
    await p.getByRole('button', { name: 'Bold' }).click();
    await waitFor('the bold word in the file', 15, () => mac.bold('A1', 'Shopping'));
    ok('formatting from the phone is written into the file');

    console.log('== 5. nothing is written while Stickies runs');
    mac.stickiesRunning = true;
    await typeAt(p, 1, ' (call back)');
    await waitFor('the edit waiting for Stickies to close', 15, () => (mac.status()?.waitingForStickies ?? 0) > 0);
    if (mac.text('A1').includes('call back')) fail('the file was written while Stickies was running');
    mac.stickiesRunning = false;
    await waitFor('the waiting edit in the file', 15, () => mac.text('A1').includes('(call back)'));
    ok('edits wait while Stickies runs, and are written once it quits');

    console.log('== 6. edits on both sides while the agent was quit are both kept');
    await mac.stop();
    // Still editing: the keyboard would cover the pager, so the toolbar has its own ‹ ›.
    await p.getByRole('toolbar').getByRole('button', { name: 'Next note' }).click();
    await waitFor('the second note', 10, async () => (await editorText(p)).includes('Ideas for the weekend'));
    await typeAt(p, 0, ': hiking');
    await waitFor('the phone to send its edit', 10, async () => (await pageText(p)).includes('hiking'));
    await new Promise((r) => setTimeout(r, 1500));
    // A different line: two inserts at the very same spot may land in either order (ADR 0003).
    mac.notes({ B2: 'Saturday\nIdeas for the weekend' });
    await mac.run();
    await waitFor('both edits in the file', 20, () => mac.text('B2').includes('Saturday\nIdeas for the weekend: hiking'));
    await waitFor('both edits on the phone', 20, async () => {
      const t = await editorText(p);
      return t === 'Saturday\nIdeas for the weekend: hiking';
    });
    ok('a phone edit made while the agent was quit, and a Stickies edit meanwhile, are both kept');

    console.log('== 7. pull to sync');
    let sockets = 0;
    p.on('websocket', () => sockets++);
    await p.getByRole('button', { name: 'Done' }).click();
    const openNote = async () => (await p.locator('.page-note:has(.ProseMirror)').boundingBox())!;
    let box = await openNote();
    // Sideways first: enough downward travel to sync, if a swipe could start a pull.
    await drag(p, box.x + box.width / 2, box.y + 40, 200, 140);
    await new Promise((r) => setTimeout(r, 800));
    if (sockets) fail('a sideways swipe synced');
    box = await openNote(); // the swipe may have moved to another note
    await drag(p, box.x + box.width / 2, box.y + 40, 0, 220, async () => {
      if (!(await shows(p, 'Release to sync'))) fail('no "Release to sync" while pulling down a note');
    });
    await waitFor('a fresh connection after pulling down a note', 10, async () => sockets === 1 && (await pageText(p)).includes('hiking'));
    await waitFor('the pull to finish', 10, async () => !(await shows(p, 'Syncing…')));
    await p.getByRole('button', { name: 'Show all notes' }).click();
    const grid = (await p.locator('.grid').boundingBox())!;
    await drag(p, grid.x + grid.width / 2, grid.y + 40, 0, 220);
    await waitFor('a fresh connection after pulling down the grid', 10, async () => sockets === 2);
    ok('pulling down on a note or the grid syncs now; a sideways swipe doesn\'t');
  } finally {
    await browser.close();
  }
  console.log('== all Phase 4 checks passed');
}

await run(main);

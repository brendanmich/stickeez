// The storage layer itself, on whichever database the suite runs against (see helpers.ts).
import { describe, expect, it } from 'vitest';
import { markRestored } from '../src/db/db.js';
import { scratchDatabase, settle } from './helpers.js';

describe('database', () => {
  it('rolls a transaction back, and keeps queries from outside it out of it', async () => {
    const scratch = scratchDatabase();
    const db = await scratch.open();
    try {
      await db.run("INSERT INTO meta (key, value) VALUES ('a', 'before')");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const tx = db.tx(async () => {
        await db.run("UPDATE meta SET value = 'inside' WHERE key = 'a'");
        await gate;
        throw new Error('roll back');
      });
      await settle(50); // the transaction is open and has written
      const read = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'a'");
      const write = db.run("INSERT INTO meta (key, value) VALUES ('b', 'outside')");
      release();
      await expect(tx).rejects.toThrow('roll back');
      await write;
      expect((await read)!.value).toBe('before'); // never saw the uncommitted write
      expect(await db.get("SELECT value FROM meta WHERE key = 'a'")).toEqual({ value: 'before' });
      expect(await db.get("SELECT value FROM meta WHERE key = 'b'")).toEqual({ value: 'outside' }); // not rolled back with it
    } finally {
      await db.close();
      await scratch.cleanup();
    }
  });

  it('migrates once, and resets every log once after mark-restored', async () => {
    const scratch = scratchDatabase();
    try {
      let db = await scratch.open();
      await db.run("INSERT INTO users (id, username, role, created_at, log_id, head_seq) VALUES ('u1', 'alice', 'user', 1, 'LOG-ORIGINAL', 7)");
      await db.close();

      db = await scratch.open(); // migrations already applied: no error, data intact
      expect(await db.get("SELECT log_id, head_seq FROM users WHERE id = 'u1'")).toEqual({ log_id: 'LOG-ORIGINAL', head_seq: 7 });
      await markRestored(db);
      await db.close();

      db = await scratch.open();
      const reset = (await db.get<{ log_id: string }>("SELECT log_id FROM users WHERE id = 'u1'"))!.log_id;
      expect(reset).not.toBe('LOG-ORIGINAL');
      await db.close();

      db = await scratch.open();
      expect(await db.get("SELECT log_id FROM users WHERE id = 'u1'")).toEqual({ log_id: reset });
      await db.close();
    } finally {
      await scratch.cleanup();
    }
  });
});

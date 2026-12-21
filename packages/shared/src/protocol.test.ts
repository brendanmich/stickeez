import { describe, expect, it } from 'vitest';
import { CreateAccountReq, Username } from './api.js';
import { ClientMsg } from './protocol.js';

const docId = 'AAAAAAAAAAAAAAAAAAAAAA';

describe('ClientMsg', () => {
  it('accepts well-formed messages', () => {
    expect(ClientMsg.parse({ type: 'pull', after: 0 })).toEqual({ type: 'pull', after: 0 });
    expect(ClientMsg.parse({ type: 'push', clientId: 'c1', docId, kind: 'snapshot', epoch: 1, coversSeq: 4, ciphertext: 'abc_-w' })).toMatchObject({
      coversSeq: 4,
    });
  });

  it('rejects malformed IDs, kinds, epochs, encodings and limits', () => {
    const push = { type: 'push', clientId: 'c1', docId, kind: 'changes', epoch: 1, ciphertext: 'abc' };
    for (const bad of [
      { ...push, docId: 'short' },
      { ...push, docId: `${docId}=` },
      { ...push, kind: 'other' },
      { ...push, epoch: 0 },
      { ...push, ciphertext: 'not+base64url/' },
      { ...push, ciphertext: '' },
      { ...push, ciphertext: 'a' }, // impossible length
      { ...push, ciphertext: 'abc_-' }, // impossible length
      { ...push, ciphertext: 'abd' }, // stray bits in the last character
      { ...push, ciphertext: 'QR' }, // stray bits in the last character
      { type: 'pull', after: -1 },
      { type: 'pull', after: 0, limit: 501 },
      { type: 'nope' },
    ]) {
      expect(ClientMsg.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('Username', () => {
  it('normalizes case and whitespace, and enforces the pattern', () => {
    expect(Username.parse('  Alice.B ')).toBe('alice.b');
    for (const bad of ['ab', '-alice', 'al ice', 'a'.repeat(33), 'émile']) expect(Username.safeParse(bad).success, bad).toBe(false);
  });

  it('is applied inside request bodies', () => {
    const body = CreateAccountReq.parse({ invite: 'X', username: 'Bob', password: 'p', device: { kind: 'mac', name: ' Mac ' } });
    expect(body.username).toBe('bob');
    expect(body.device.name).toBe('Mac');
  });
});

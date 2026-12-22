import { describe, expect, it } from 'vitest';
import { ago, count } from './words.js';

describe('words', () => {
  it('agrees counts with their noun', () => {
    expect(count(1, 'note')).toBe('1 note');
    expect(count(0, 'note')).toBe('0 notes');
    expect(count(3, 'device')).toBe('3 devices');
  });

  it('says how long ago', () => {
    const now = 10_000_000_000;
    expect(ago(now - 5_000, now)).toBe('just now');
    expect(ago(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(ago(now - 3 * 3_600_000, now)).toBe('3 hr ago');
    expect(ago(now - 86_400_000, now)).toBe('1 day ago');
    expect(ago(now - 2 * 86_400_000, now)).toBe('2 days ago');
  });
});

// Shared wording (docs/STYLEGUIDE.md): sync status labels, counts and times.
import type { Status } from './sync.js';

export const statusLabel: Record<Status, string> = {
  live: 'Synced',
  catchingUp: 'Syncing…',
  connecting: 'Connecting…',
  offline: 'Offline',
  signedOut: 'Signed out',
};

/** "1 note", "2 notes". */
export function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** "just now", "5 min ago", "3 hr ago", "2 days ago". */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} hr ago`;
  return `${count(Math.floor(s / 86_400), 'day')} ago`;
}

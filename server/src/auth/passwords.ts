import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { hash, verify, type Algorithm } from '@node-rs/argon2';
import { ErrorCode, MIN_PASSWORD_LENGTH } from '@stickeez/shared';
import type { Config } from '../config.js';
import { ApiError } from '../util.js';

const ARGON2ID = 2 as Algorithm;

/** 12+ character entries from SecLists' xato-net 1M list (MIT), lowercased. */
const LIST_URL = new URL('../../assets/common-passwords.txt.gz', import.meta.url);
let common: Set<string> | undefined;

function commonPasswords(): Set<string> {
  common ??= new Set(gunzipSync(fs.readFileSync(LIST_URL)).toString('utf8').split('\n').filter(Boolean));
  return common;
}

export function checkPasswordStrength(password: string, username?: string): void {
  const weak = (message: string) => new ApiError(400, ErrorCode.WeakPassword, message);
  if ([...password].length < MIN_PASSWORD_LENGTH) throw weak(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
  const lower = password.toLowerCase();
  if (new Set(lower).size < 4) throw weak('Use more different characters.');
  if (username && lower.includes(username.toLowerCase())) throw weak("Don't include your username.");
  if (commonPasswords().has(lower)) throw weak('That password is too common. Choose another.');
}

export class PasswordHasher {
  private dummy: Promise<string> | undefined;

  constructor(private readonly cost: Config['argon2']) {}

  hash(password: string): Promise<string> {
    return hash(password, { algorithm: ARGON2ID, memoryCost: this.cost.memoryCost, timeCost: this.cost.timeCost, parallelism: 1 });
  }

  /** Always does the work of one verification, so unknown usernames take as long as wrong passwords. */
  async verify(passwordHash: string | null | undefined, password: string): Promise<boolean> {
    if (!passwordHash) {
      this.dummy ??= this.hash('stickeez-dummy-password');
      await verify(await this.dummy, password).catch(() => false);
      return false;
    }
    return verify(passwordHash, password).catch(() => false);
  }
}

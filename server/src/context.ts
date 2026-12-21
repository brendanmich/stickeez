import type { Config } from './config.js';
import { PasswordHasher } from './auth/passwords.js';
import { TokenService } from './auth/tokens.js';
import { ChallengeStore } from './auth/webauthn.js';
import type { Database } from './db/db.js';
import { Store } from './store.js';
import { Hub } from './sync/hub.js';
import { WindowLimiter } from './util.js';

/** Everything the routes and the sync socket share. One per server process. */
export type Ctx = {
  config: Config;
  store: Store;
  tokens: TokenService;
  hasher: PasswordHasher;
  hub: Hub;
  challenges: ChallengeStore;
  /** Failed password attempts per username (§8.2). */
  loginFailures: WindowLimiter;
  /** Pushes per device per minute; the limit itself comes from the user's quota. */
  pushCounts: Map<string, { count: number; resetAt: number }>;
};

export async function createContext(config: Config, db: Database): Promise<Ctx> {
  const store = new Store(db, config);
  const tokens = new TokenService(store, config);
  await tokens.init();
  return {
    config,
    store,
    tokens,
    hasher: new PasswordHasher(config.argon2),
    hub: new Hub(),
    challenges: new ChallengeStore(),
    loginFailures: new WindowLimiter(config.limits.failuresPerUsername, 15 * 60_000),
    pushCounts: new Map(),
  };
}

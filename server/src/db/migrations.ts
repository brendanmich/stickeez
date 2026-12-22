// SQLite schema migrations, applied in order on boot. `PRAGMA user_version` records how many have
// run. Never edit a migration that has shipped; add a new one here and in migrations-postgres.ts.
export const migrations: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    disabled_at   INTEGER,
    created_at    INTEGER NOT NULL,
    last_seen_at  INTEGER,
    key_epoch     INTEGER,               -- NULL until a Mac initializes the account's keys
    log_id        TEXT NOT NULL,         -- changes when the log is reset (e.g. restored from backup)
    head_seq      INTEGER NOT NULL DEFAULT 0,
    used_bytes    INTEGER NOT NULL DEFAULT 0,
    used_blobs    INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE invites (
    id         TEXT PRIMARY KEY,
    code_hash  TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    role       TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
    used_at    INTEGER,
    revoked_at INTEGER
  );

  -- One-time links: 'setup' creates the first admin (user_id NULL); 'reset' sets a user's password.
  CREATE TABLE password_tokens (
    token_hash TEXT PRIMARY KEY,
    purpose    TEXT NOT NULL CHECK (purpose IN ('setup', 'reset')),
    user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );

  CREATE TABLE devices (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('mac', 'web')),
    name          TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
    agreement_pub TEXT,
    created_at    INTEGER NOT NULL,
    last_seen_at  INTEGER,
    revoked_at    INTEGER
  );
  CREATE INDEX devices_user ON devices(user_id);

  CREATE TABLE refresh_tokens (
    id         TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    family_id  TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX refresh_family ON refresh_tokens(family_id);
  CREATE INDEX refresh_device ON refresh_tokens(device_id);

  CREATE TABLE passkeys (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key    BLOB NOT NULL,
    sign_count    INTEGER NOT NULL,
    transports    TEXT,
    backed_up     INTEGER NOT NULL DEFAULT 0,
    device_id     TEXT REFERENCES devices(id) ON DELETE SET NULL,
    created_at    INTEGER NOT NULL,
    last_used_at  INTEGER
  );
  CREATE INDEX passkeys_user ON passkeys(user_id);

  -- Wrapped account keys (opaque to the server). slot = kind ':' (device_id | credential_id | '').
  CREATE TABLE key_envelopes (
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    epoch         INTEGER NOT NULL,
    slot          TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('recovery', 'device', 'passkey_prf')),
    device_id     TEXT,
    credential_id TEXT,
    envelope      TEXT NOT NULL,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (user_id, epoch, slot)
  );

  CREATE TABLE blobs (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('changes', 'snapshot')),
    epoch      INTEGER NOT NULL,
    device_id  TEXT NOT NULL,
    size       INTEGER NOT NULL,
    ciphertext BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, seq)
  );
  CREATE INDEX blobs_doc ON blobs(user_id, doc_id, seq);

  -- scope = 'default' or a user id. NULL fields inherit (user → default → built-in).
  CREATE TABLE quotas (
    scope           TEXT PRIMARY KEY,
    max_bytes       INTEGER,
    max_blobs       INTEGER,
    max_blob_bytes  INTEGER,
    max_devices     INTEGER,
    push_per_minute INTEGER
  );

  CREATE TABLE audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT,
    device_id  TEXT,
    event      TEXT NOT NULL,
    detail     TEXT,
    ip         TEXT,
    user_agent TEXT,
    at         INTEGER NOT NULL
  );
  CREATE INDEX audit_user ON audit_log(user_id, at);

  CREATE TABLE server_keys (
    id          TEXT PRIMARY KEY,
    private_jwk TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  `,
  // Refresh-token lineage, so a retried refresh (lost response) can be told apart from theft.
  `
  ALTER TABLE refresh_tokens ADD COLUMN parent_id TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN replaced_at INTEGER;
  CREATE INDEX refresh_parent ON refresh_tokens(parent_id);
  `,
  // Pairing a phone with a Mac (§8.4). Rows are short-lived; `lookup` is the typed code's 20-bit
  // ID, held only while the pairing can still be joined.
  `
  CREATE TABLE pairings (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mac_device_id TEXT NOT NULL,
    lookup        INTEGER,
    state         TEXT NOT NULL CHECK (state IN ('open', 'joined', 'approved', 'done', 'failed')),
    failures      INTEGER NOT NULL DEFAULT 0,
    phone_pub     TEXT,
    join_tag      TEXT,
    phone_name    TEXT,
    claim_hash    TEXT,
    eph_pub       TEXT,
    envelope      TEXT,
    approve_tag   TEXT,
    device_id     TEXT,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX pairings_lookup ON pairings(lookup) WHERE lookup IS NOT NULL;
  CREATE INDEX pairings_user ON pairings(user_id);
  `,
];

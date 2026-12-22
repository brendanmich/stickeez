// Postgres schema migrations, applied in order on boot; `schema_version` records how many have run.
// The same tables as the SQLite migrations (migrations.ts), in Postgres types: BIGINT for times and
// counters (milliseconds overflow INTEGER), BYTEA for binary data. Postgres support began after
// SQLite migration 2, so migration 1 here is SQLite's 1 + 2. Never edit a migration that has
// shipped; add a new one to both lists.
export const postgresMigrations: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    disabled_at   BIGINT,
    created_at    BIGINT NOT NULL,
    last_seen_at  BIGINT,
    key_epoch     INTEGER,
    log_id        TEXT NOT NULL,
    head_seq      BIGINT NOT NULL DEFAULT 0,
    used_bytes    BIGINT NOT NULL DEFAULT 0,
    used_blobs    BIGINT NOT NULL DEFAULT 0
  );

  CREATE TABLE invites (
    id         TEXT PRIMARY KEY,
    code_hash  TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    role       TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
    used_at    BIGINT,
    revoked_at BIGINT
  );

  CREATE TABLE password_tokens (
    token_hash TEXT PRIMARY KEY,
    purpose    TEXT NOT NULL CHECK (purpose IN ('setup', 'reset')),
    user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at    BIGINT
  );

  CREATE TABLE devices (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('mac', 'web')),
    name          TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
    agreement_pub TEXT,
    created_at    BIGINT NOT NULL,
    last_seen_at  BIGINT,
    revoked_at    BIGINT
  );
  CREATE INDEX devices_user ON devices(user_id);

  CREATE TABLE refresh_tokens (
    id          TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    family_id   TEXT NOT NULL,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  BIGINT NOT NULL,
    expires_at  BIGINT NOT NULL,
    used_at     BIGINT,
    revoked_at  BIGINT,
    parent_id   TEXT,
    replaced_at BIGINT
  );
  CREATE INDEX refresh_family ON refresh_tokens(family_id);
  CREATE INDEX refresh_device ON refresh_tokens(device_id);
  CREATE INDEX refresh_parent ON refresh_tokens(parent_id);

  CREATE TABLE passkeys (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key    BYTEA NOT NULL,
    sign_count    BIGINT NOT NULL,
    transports    TEXT,
    backed_up     INTEGER NOT NULL DEFAULT 0,
    device_id     TEXT REFERENCES devices(id) ON DELETE SET NULL,
    created_at    BIGINT NOT NULL,
    last_used_at  BIGINT
  );
  CREATE INDEX passkeys_user ON passkeys(user_id);

  CREATE TABLE key_envelopes (
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    epoch         INTEGER NOT NULL,
    slot          TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('recovery', 'device', 'passkey_prf')),
    device_id     TEXT,
    credential_id TEXT,
    envelope      TEXT NOT NULL,
    updated_at    BIGINT NOT NULL,
    PRIMARY KEY (user_id, epoch, slot)
  );

  CREATE TABLE blobs (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seq        BIGINT NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('changes', 'snapshot')),
    epoch      INTEGER NOT NULL,
    device_id  TEXT NOT NULL,
    size       BIGINT NOT NULL,
    ciphertext BYTEA NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, seq)
  );
  CREATE INDEX blobs_doc ON blobs(user_id, doc_id, seq);

  CREATE TABLE quotas (
    scope           TEXT PRIMARY KEY,
    max_bytes       BIGINT,
    max_blobs       BIGINT,
    max_blob_bytes  BIGINT,
    max_devices     BIGINT,
    push_per_minute BIGINT
  );

  CREATE TABLE audit_log (
    id         BIGSERIAL PRIMARY KEY,
    user_id    TEXT,
    device_id  TEXT,
    event      TEXT NOT NULL,
    detail     TEXT,
    ip         TEXT,
    user_agent TEXT,
    at         BIGINT NOT NULL
  );
  CREATE INDEX audit_user ON audit_log(user_id, at);

  CREATE TABLE server_keys (
    id          TEXT PRIMARY KEY,
    private_jwk TEXT NOT NULL,
    created_at  BIGINT NOT NULL
  );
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
    created_at    BIGINT NOT NULL,
    expires_at    BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX pairings_lookup ON pairings(lookup) WHERE lookup IS NOT NULL;
  CREATE INDEX pairings_user ON pairings(user_id);
  `,
];

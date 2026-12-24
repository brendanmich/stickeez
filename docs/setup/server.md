# Running a Stickeez server

The server holds each user's encrypted change log, relays changes between their devices, and
serves the phone app. It can't read anyone's notes. One server can host many users.

There are three ways to run it:

| Option | Good for | Storage |
| --- | --- | --- |
| [Docker + Caddy](#docker--caddy) | A machine of your own with a domain name | SQLite in a Docker volume |
| [Heroku](heroku.md) | No machine to host on | Heroku Postgres |
| [Bare Node](#bare-node) | An existing server with its own HTTPS proxy | SQLite or Postgres |

Whichever you choose, the phone app needs a **trusted HTTPS certificate** on a stable address.
iOS won't install the app, run its service worker or use passkeys without one. Passkeys are tied
to the domain, so **pick the final domain before anyone adds a passkey.**

## Docker + Caddy

You need Docker with Compose, a domain whose DNS A/AAAA record points at the machine, and ports
80 and 443 open to the internet. Caddy gets the certificate from Let's Encrypt and renews it.

```sh
git clone https://github.com/brendanmich/stickeez.git && cd stickeez
cp deploy/.env.example deploy/.env
# Edit deploy/.env: STICKEEZ_DOMAIN=notes.example.com
docker compose -f deploy/docker-compose.yml up -d --build
```

Check it:

```sh
docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js doctor
```

Every check except `admin_exists` should pass. Caddy can take up to a minute to get the
certificate on the first start.

### Create the admin account

On first start, with no admin yet, the server prints a one-time setup link to its log:

```sh
docker compose -f deploy/docker-compose.yml logs stickeez | grep -o 'https://[^ ]*/setup#setup=[^ ]*' | tail -1
```

Open it within an hour and choose the admin's username and password (12 or more characters). If
it expires, restart the container to get a new one. Treat the link like a password: whoever opens
it first becomes the admin.

The admin is a normal user too. Use the same account in the Mac app with **Sign in**.

### Invite people

```sh
docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js user invite
```

This prints a single-use invite code that expires in 7 days (`--days N` changes that, `--admin`
makes the new user an admin). The person enters it in the Mac app under **Create an account**.

## Bare Node

For a machine that already has a reverse proxy with HTTPS (nginx, Caddy, Traefik, a Tailscale
`serve` address):

```sh
nvm use                       # Node 24
corepack enable               # pnpm 10
pnpm install --frozen-lockfile
pnpm build
STICKEEZ_PUBLIC_URL=https://notes.example.com STICKEEZ_TRUST_PROXY=1 \
  STICKEEZ_DATA_DIR=/var/lib/stickeez node server/dist/cli.js serve
```

Proxy everything, WebSocket upgrades included, to port 8080. The server needs `/v1/sync` to
upgrade to a WebSocket, and it sends a ping every 25 seconds so proxies don't drop idle
connections.

Run admin commands with the same environment: `node server/dist/cli.js user invite`.

## Configuration

All configuration comes from environment variables.

| Variable | Default | Meaning |
| --- | --- | --- |
| `STICKEEZ_PUBLIC_URL` | (required) | The address people open, such as `https://notes.example.com`. An origin only, with no path. Must be `https://`, except for `http://localhost`. Used for Origin checks and as the passkey domain. |
| `STICKEEZ_DATA_DIR` | `./data` (`/data` in Docker) | Where the SQLite database lives. |
| `STICKEEZ_DATABASE_URL` or `DATABASE_URL` | (unset) | A `postgres://` URL. When set, Postgres is used instead of SQLite. |
| `STICKEEZ_DATABASE_SSL` | `no-verify` for remote hosts, `off` for localhost | `off`, `verify` or `no-verify`. |
| `STICKEEZ_PORT` or `PORT` | `8080` | Port to listen on. |
| `STICKEEZ_HOST` | `0.0.0.0` | Address to listen on. |
| `STICKEEZ_TRUST_PROXY` | `false` | Set to `1` (the number of proxy hops) behind a reverse proxy, so rate limits see real client IPs. Also accepts `true` or a list of addresses. |
| `STICKEEZ_DEFAULT_QUOTA_MB` | `256` | Default storage per user. |
| `STICKEEZ_MAX_BLOB_KB` | `4096` | The largest single change the server accepts. Quotas can lower it, never raise it. |
| `STICKEEZ_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace`. |
| `STICKEEZ_WEB_DIR` | the built `web/dist` | Where the phone app's files are. |

Built-in limits:
- 600 requests a minute per IP;
- 20 a minute on sign-in and account routes;
- 10 failed passwords per username per 15 minutes;
- 10 devices per user by default.

## Admin commands

Run them with `dist/cli.js` inside the Docker image, or `node server/dist/cli.js` from a checkout.
On Heroku, see [heroku.md](heroku.md#admin-commands-invites-users-quotas).

```text
user list [--json]
user create <username> [--admin]   Prints a one-time link where the user sets a password
user invite [--admin] [--days N]   Prints a single-use invite code for the Mac app
user disable|enable <user>
user delete <user> --yes           Deletes the user and all their encrypted data
user reset-password <user>         Prints a one-time password link (24 h)
quota show [<user>]
quota set [<user>] [--max-mb N] [--max-blobs N] [--max-blob-kb N] [--max-devices N] [--push-per-minute N]
backup <file>                      Consistent snapshot of a SQLite database (ciphertext only)
mark-restored                      After restoring a Postgres backup: clients re-upload what it lacks
doctor [--json]                    Checks config, storage, TLS, WebSocket and admin
```

Resetting a password doesn't give anyone access to that user's notes. The notes are encrypted with
keys only their devices (and their recovery key) hold.

## Backups

The database holds ciphertext, plus the server's token-signing key. Keep backups private, but they
don't expose anyone's notes.

**SQLite:**

```sh
docker compose -f deploy/docker-compose.yml run --rm -v "$PWD/backups:/backups" stickeez \
  dist/cli.js backup /backups/stickeez-$(date +%F).db
```

To restore one, stop the server, put the file back as `stickeez.db` in the data volume and start
it again. A restored backup has a different log ID, so every device notices and re-uploads anything
newer than the backup. No edits are lost as long as one device still has them.

**Postgres:** use your host's backups or `pg_dump`. After restoring one, run `mark-restored` and
restart the server, so that devices re-upload what the backup lacks.

## Updating

```sh
git pull
docker compose -f deploy/docker-compose.yml up -d --build
```

Migrations run on start. Devices reconnect after a few seconds. The release notes say when a
server update needs a Mac app update too.

## Security checklist

- Use HTTPS with a trusted certificate, and keep `STICKEEZ_PUBLIC_URL` exactly matching the
  address people open.
- Set `STICKEEZ_TRUST_PROXY` only when there really is a proxy in front. Otherwise clients could
  forge their IP for the rate limits.
- Keep the server updated, and restrict who can run admin commands. An admin can't read notes, but
  can delete accounts.
- People using the phone app trust the server to serve honest code. Run your own, or only invite
  people who trust you with that. See [SECURITY.md](../../SECURITY.md).

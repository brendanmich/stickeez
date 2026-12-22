# Running the server on Heroku

Heroku runs the same Docker image as the Compose setup (`heroku.yml`), with **Heroku Postgres**
for storage: a dyno's disk is wiped on every restart (at least daily), so SQLite can't be used
there. When `DATABASE_URL` is set the server uses Postgres automatically.

**Costs (Heroku's prices, check theirs):** a Basic dyno plus Heroku Postgres Essential-0. Don't use
an Eco dyno: it sleeps after 30 minutes without web requests, which drops every device's sync
connection.

## Deploy

You need the [Heroku CLI](https://devcenter.heroku.com/articles/heroku-cli), signed in
(`heroku login`), and a checkout of this repository.

```sh
APP=my-stickeez                       # any free app name
heroku create "$APP" --stack container
# Already created the app (in the dashboard, or without --stack)? Switch it to the container
# stack instead, or Heroku ignores heroku.yml and the build fails:
#   heroku stack:set container -a "$APP"
heroku addons:create heroku-postgresql:essential-0 -a "$APP"
heroku ps:type web=basic -a "$APP"

# New apps get an address with a random suffix; use the one Heroku reports.
URL=$(heroku apps:info -a "$APP" --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["app"]["web_url"].rstrip("/"))')
heroku config:set -a "$APP" STICKEEZ_PUBLIC_URL="$URL" STICKEEZ_TRUST_PROXY=1

git push https://git.heroku.com/$APP.git HEAD:main
```

Check it: `curl -fsS "$URL/healthz"` prints `"ok":true`. On Heroku the server refuses to start
without Postgres attached (`heroku addons -a "$APP"` lists it), so it never keeps data on the
dyno's disk.

> **Custom domain:** set it up (`heroku domains:add`, then DNS) and change `STICKEEZ_PUBLIC_URL`
> **before** anyone adds a passkey. Passkeys are tied to the domain.

## Create the admin account

The one-time setup link is in the log, valid for an hour:

```sh
heroku logs -a "$APP" -n 500 | grep -o 'https://[^ ]*/setup#setup=[A-Za-z0-9_-]*' | tail -1
```

Open it and pick the admin username and password. If it has expired, `heroku restart -a "$APP"`
prints a new one.

## Admin commands (invites, users, quotas)

The server image has no shell, so run the admin CLI from your checkout, connected to the app's
database (Node 24 and `pnpm install` needed once):

```sh
stickeez() {
  DATABASE_URL="$(heroku config:get DATABASE_URL -a "$APP")" STICKEEZ_PUBLIC_URL="$URL" \
    pnpm --silent --filter @stickeez/server exec tsx --conditions=source src/cli.ts "$@"
}
stickeez user invite          # a single-use invite code for the Mac app
stickeez user list
stickeez doctor
```

Run them from the same version you deployed. Admin commands never change the database schema; if
your checkout is newer or older than the server, they stop with a message instead.

The connection is encrypted. Heroku's database certificates don't chain to a public root, so it
isn't verified (`STICKEEZ_DATABASE_SSL=no-verify`, the default for a remote database).

## Notes

- **One dyno.** Live sync fans out inside the server process, so keep `web` at 1 dyno.
- **Restarts** (deploys, Heroku's daily restart) drop sync connections for a few seconds. Devices
  reconnect and catch up on their own.
- **Backups:** use Heroku's (`heroku pg:backups:schedule DATABASE_URL --at '04:00' -a "$APP"`).
  They hold ciphertext only, plus the server's token-signing key, so keep them private. After
  restoring one, run `stickeez mark-restored` and then `heroku restart -a "$APP"`: devices then
  re-upload anything newer than the backup.
- **Updating:** `git pull`, then push to Heroku again.

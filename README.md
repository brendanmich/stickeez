# Stickeez

Sync macOS Stickies to your iPhone, end-to-end encrypted, through a server you host yourself.

**Status:** early development. The server, the Mac app (Stickies → server) and a read-only phone
app (pairing, passkeys, live notes) work; editing on the phone is next. See [the implementation plan](docs/IMPLEMENTATION_PLAN.md)
and the [decision records](docs/adr/).

## How it works

- A small **Mac app** watches your Stickies and syncs them. It is built from source on your Mac;
  no Apple Developer account is needed.
- A **phone app** (a web app you add to your Home Screen) shows your notes. Editing on the phone
  comes next.
- A **server** you run relays encrypted changes between them. It never sees your notes: they are
  encrypted on your devices with keys the server doesn't have.

## Run the server

With Docker and a domain pointing at your machine:

```sh
cp deploy/.env.example deploy/.env       # set STICKEEZ_DOMAIN
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs stickeez   # open the one-time admin setup link
```

Admin commands run inside the image:

```sh
docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js user invite
docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js help
```

## Develop

Needs Node 24 (`nvm use`) and pnpm 10.

```sh
pnpm install
pnpm test          # server tests (real SQLite, real sockets)
pnpm typecheck
STICKEEZ_PUBLIC_URL=http://localhost:8080 pnpm --filter @stickeez/server dev
```

Interface text and visuals follow [the style guide](docs/STYLEGUIDE.md).

## License

Apache-2.0

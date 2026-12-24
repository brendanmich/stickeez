# Notes for AI assistants

- **Installing or updating Stickeez for someone:** follow [`docs/setup/LLM_SETUP.md`](docs/setup/LLM_SETUP.md)
  exactly. Never ask for, read or repeat passwords, invite codes, recovery keys or tokens, and never
  touch `~/Library/Containers/com.apple.Stickies`.
- **Working on the code:** read [`CONTRIBUTING.md`](CONTRIBUTING.md) first (never use the real
  Stickies folder; use its sandbox). The map is [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md);
  the design is in [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md); decisions are in [`docs/adr/`](docs/adr/); the crypto spec is
  [`docs/security/crypto.md`](docs/security/crypto.md).
  - Any text or styling people see follows [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md).
  - TypeScript (server, shared packages): Node 24 (`nvm use`), pnpm 10. `pnpm test`, `pnpm typecheck`.
  - Swift (`packages/StickeezCrypto`, `packages/StickiesBridge`, `apps/mac`): `swift build` works with
    Command Line Tools; `swift test` needs Xcode's toolchain (Swift Testing).
  - End-to-end: `e2e/phase2.sh` (real server + agent, temporary Stickies folder).
  - Cross-language crypto vectors: `fixtures/crypto/v1.json` (regenerate only with
    `pnpm --filter @stickeez/crypto vectors` when the spec changes).

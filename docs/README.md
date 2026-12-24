# Stickeez documentation

## Using Stickeez

- [Running a server](setup/server.md): Docker + Caddy, bare Node, configuration, admin commands,
  backups.
- [Running a server on Heroku](setup/heroku.md)
- [The Mac app](setup/mac.md): install, setup, the menu, edits from your phone, updating,
  troubleshooting.
- [The phone app](setup/phone.md): install, pairing, passkeys, editing, troubleshooting.
- [Setup guide for AI assistants](setup/LLM_SETUP.md): the whole setup, step by step, without the
  assistant ever seeing a secret.

## Security

- [Security policy and model](../SECURITY.md): reporting vulnerabilities, what's protected, what
  the server can see.
- [Cryptography spec](security/crypto.md): byte-level, implemented in both Swift and TypeScript.

## How it's built

- [Architecture](ARCHITECTURE.md): the parts, how a change travels, where to start reading.
- [Implementation plan](IMPLEMENTATION_PLAN.md): goals, design, data model, protocol, threat model,
  milestones.
- Decision records:
  - [0001: signing the Mac app without a paid Apple account](adr/0001-free-signing-path.md)
  - [0002: writing into Stickies](adr/0002-writing-into-stickies.md)
  - [0003: merging Stickies edits with synced ones](adr/0003-bridge-merge.md)
  - [0004: crypto interoperability between CryptoKit and WebCrypto](adr/0004-crypto-interop.md)
- [Spikes](../spikes/README.md): the experiments behind the decisions.

## Contributing

- [Contributing guide](../CONTRIBUTING.md): development setup, a sandbox, tests, pull requests.
- [Style guide](STYLEGUIDE.md): words, voice and look for everything people see.
- [Code of conduct](../CODE_OF_CONDUCT.md)

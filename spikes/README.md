# Spikes

Phase 0 experiments that answered the questions the design depends on, before any product code
was written. Each one backs a decision record:

| Spike | Question | Decision |
| --- | --- | --- |
| `signing/` | Can a Mac app be signed without a paid Apple account and keep its permissions across rebuilds? | [ADR 0001](../docs/adr/0001-free-signing-path.md) |
| `stickies/` | How does Stickies store notes, and how can edits be written back safely? | [ADR 0002](../docs/adr/0002-writing-into-stickies.md) |
| `merge/` | Does a three-way merge over Automerge keep edits from both sides? | [ADR 0003](../docs/adr/0003-bridge-merge.md) |
| `crypto/` | Do CryptoKit and WebCrypto agree byte for byte? | [ADR 0004](../docs/adr/0004-crypto-interop.md) |

They aren't built, tested or shipped, and are kept for reference. `stickies/` reads and writes
the real Stickies folder: **run it only in a macOS user account with notes you don't care about.**

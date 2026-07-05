**English** | [简体中文](CHANGELOG.zh-CN.md)

# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-07-05

The maturity release: the graph is now event-sourced over a verifiable Evidence
chain, with persistence, a CLI, and independent verification.

### Added

- **Event-sourced core.** Every governed act (create, transition, dependency,
  resource claim/release) is minted as an `octopus-evidence` Evidence and
  committed to a single tamper-evident audit chain. The entire work graph is a
  deterministic fold over that chain — nothing is stored that was not first
  evidence.
- **`exportAuditTrail()` / `WorkStateGraph.restore()`** — export the full
  `{ evidence, chain }` and rebuild a byte-for-byte-identical graph from it.
  `restore()` verifies before folding; a tampered trail throws.
- **`verifyAuditTrail(trail, secret?)`** — the auditor's independent check:
  chain linkage, each Evidence's integrity, and the link↔evidence binding.
- **JSONL persistence** (`octopus-workstate/storage/jsonl`): `saveJsonl` /
  `loadJsonl` / `serializeAuditTrail` / `parseAuditTrail`. The on-disk file is
  the append-only audit chain — one `{evidence, link}` per line, git-diffable.
- **CLI** (`octopus-workstate` bin): `add`, `link`, `transition`, `ready`,
  `list`, `show`, `history`, `claim`, `release`, `verify`, `init`, with `--json`
  output and `WORKSTATE_SECRET` keying. Loading a tampered store is refused;
  `verify` reports tamper cleanly (exit 1).
- **Resource claims** — `claim` / `release` / `claims` / `claimant` model finite
  resources as audited leases (double-claim fails; release frees).

### Notes

- `verify` and integrity keying are honest about hash-chain limits: keyed HMAC
  proves forgery-resistance, not completeness — tail-truncation is only
  detectable against a retained head/anchor (covered in tests and DESIGN.md).
- Still zero third-party runtime dependencies; the single runtime dependency is
  first-party `octopus-evidence`.

## [0.1.0] — 2026-07-04

### Added

- Initial governed work-state graph: `WorkStateGraph` with a legal state machine
  (`proposed → ready → claimed → in_progress → done`, plus `blocked` / `failed`
  / `cancelled`), a dependency graph with cycle rejection, a blocker-gated
  `ready()` queue, evidence-chained transitions, `history()`, and `verify()`.
- Domain contracts: `WorkItem`, `WorkState`, `StateTransition`,
  `DependencyEdge`, `DecisionLink`, `EvidenceRef`, `ResourceClaim`, `Actor`.
- House-standard scaffold, tests, and the `triage` example.

[0.2.0]: https://github.com/octoryn/octopus-workstate/releases/tag/v0.2.0
[0.1.0]: https://github.com/octoryn/octopus-workstate/releases/tag/v0.1.0

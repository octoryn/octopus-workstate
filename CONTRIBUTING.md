**English** | [简体中文](CONTRIBUTING.zh-CN.md)

# Contributing to Workstate

Thanks for your interest in contributing. This guide covers the basics.

## Development setup

```bash
npm install
npm test        # node --import tsx --test tests/*.test.ts
```

Requires Node ≥ 22.

## Before opening a PR

Run the full local gate — CI runs the same checks on Node 22:

```bash
npm run typecheck      # tsc --noEmit under full strict flags, must be clean
npm run format:check   # prettier
npm run lint           # eslint
npm test               # node --import tsx --test tests/*.test.ts
npm run build          # emits dist/
```

- **Type safety:** the project is `strict` (with `exactOptionalPropertyTypes`,
  `verbatimModuleSyntax`, `noUncheckedIndexedAccess`). No `any` escapes unless
  unavoidable and commented.
- **One runtime dependency:** the core depends only on `octopus-evidence` (for
  tamper-evident chaining) plus Node built-ins. Do not add another runtime
  dependency without a very strong reason.
- **Boundaries are the point.** Workstate only governs task state: it must never
  execute, plan, orchestrate, remember user experience, or derive organizational
  signals. A PR that crosses those lines will be declined regardless of quality.
- **Tests:** new behavior needs tests, and they must be hermetic (no network,
  unique temp dirs, cleaned up). Use injected/deterministic time — never
  wall-clock time in assertions.
- **New storage adapter?** Prove it against the same behavior the JSONL adapter
  guarantees: durable append, faithful replay, and a stable causal chain. A
  partial implementation must fail its tests.

## Project layout

See [docs/DESIGN.md](docs/DESIGN.md) for the authoritative architecture, the
module map, and the boundaries. Code is written against that spec; update it
first when contracts change.

## Commit / PR

- Keep PRs focused. Describe what changed and why.
- Update `CHANGELOG.md` for user-facing changes.
- Update the relevant docs (`README.md`, `docs/`) when you change the public API
  or CLI surface. Docs are bilingual (English canonical + `*.zh-CN.md` sibling);
  update both when practical.

## Reporting bugs / security issues

File a normal issue for bugs. For security vulnerabilities, follow
[SECURITY.md](SECURITY.md) instead of opening a public issue.

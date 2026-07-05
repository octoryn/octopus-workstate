**English** | [简体中文](SECURITY.zh-CN.md)

# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security vulnerabilities.

Report privately via GitHub Security Advisories ("Report a vulnerability" on the
repository's Security tab) or email **security@octopusos.ai**. Include a
description, reproduction steps, and impact. We aim to acknowledge within a few
business days.

## Scope notes

Workstate is a **governed state layer**: every task is a verifiable causal chain
— origin, dependencies, ownership, transitions, and evidence. A few areas are
security-relevant by design:

- **Untrusted input.** The API accepts caller-supplied input and rejects an
  illegal operation with a typed `WorkStateError` (an illegal transition, a
  blocked claim, a reserved-principal actor, malformed content). That is the
  intended, documented rejection path — a thrown `WorkStateError` is *expected*.
  What must never happen is an **un**typed crash, a prototype pollution, or a
  silently-accepted invalid state. Report any input that throws something other
  than `WorkStateError`, pollutes a prototype (`__proto__`), or corrupts the
  chain (malformed payloads, non-finite numbers, hostile keys, deep nesting,
  unicode). On the verify/restore path, a malformed or unreachable trail must be
  rejected, never loaded.
- **Tamper-evidence and secrets.** The transition log is a hash chain (via
  `octopus-evidence`) and each record carries an integrity hash. **Unkeyed,
  these are tamper-*evident*, not tamper-*proof*** — the hash is public, so an
  adversary with write access to the store can fabricate an internally-consistent
  record. For real resistance, supply a keyed secret (HMAC) and verify with the
  same key; protect and rotate that key like any signing secret. A key rotation
  re-bases future hashes — it does not retroactively re-verify old records.
- **The JSONL log is a plaintext surface.** The append-only transition log tapes
  task payloads verbatim and may contain PII/PHI or secrets. Apply
  encryption-at-rest, access control, and a retention policy per your compliance
  needs.
- **No network egress.** Workstate performs no outbound I/O and depends only on
  `octopus-evidence` at runtime. Getting transitions in, and shipping the
  audit/state out, is the operator's (and connectors') responsibility — as is
  protecting stored data.

## Supported versions

This project is pre-1.0; only the latest version receives fixes.

**English** | [简体中文](DESIGN.zh-CN.md)

# Design

`octopus-workstate` models a task as a **verifiable chain of state provenance**, not a mutable status row. This document explains the one architectural decision everything else follows from.

## The core inversion: the chain *is* the store

A conventional tracker keeps a table of items and, alongside it, a change log — as a courtesy. The table is the source of truth; the log is a shadow you hope no one edits.

`octopus-workstate` inverts this. **The audit chain is the only source of truth, and the work graph is a deterministic fold over it.** Nothing is stored that was not first minted as Evidence:

```
act (create / transition / link / claim)
  → createEvidence(...)              // canonical, hashable (octopus-evidence)
  → nextLink(chain, evidence.id)     // one tamper-evident chain link
  → #apply(evidence)                 // fold into visible state (items, deps, claims)
```

Every visible property — an item's state, its assignee, the dependency edges, the resource leases — is reconstructed by replaying the chain through one reducer (`#apply`). The same reducer runs live (as you mutate) and on restore (as you reload), so a graph and its round-tripped copy are byte-for-byte identical.

### Why this matters

- **Persistence is trivial and honest.** `exportAuditTrail()` yields `{ evidence, chain }`; that *is* the whole state. The on-disk JSONL is one `{evidence, link}` per line — append-only, git-diffable, and impossible to "edit a status" without breaking the chain.
- **Verification is independent.** `verifyAuditTrail(trail, options?)` (the key, if any, goes in `options.integritySecret`) re-checks chain linkage, each Evidence's integrity, and the binding between them (each link commits its Evidence's id, in order). An auditor runs it without trusting whoever stored the file. `restore()` verifies *before* folding, so a tampered file throws instead of loading silently.
- **There is no "trust the DB" surface.** Because state is derived, there is no privileged write path that bypasses the chain. To change history you must forge the chain. In **keyed** mode that is impossible without the secret. In **unkeyed** mode the hash linkage catches accidental corruption, in-place edits, and reordering — but a motivated writer can rebuild a *different* internally-valid unkeyed chain, so unkeyed integrity proves consistency, not authorship (see [An honest limit](#an-honest-limit)).

## The state machine

Items move through a fixed lifecycle; only legal moves are permitted (`LEGAL_TRANSITIONS`):

```
proposed ──▶ ready ──▶ claimed ──▶ in_progress ──▶ done
   │           │          │             │
   └─▶cancelled└─▶blocked └─▶ready      ├─▶ failed ──▶ ready | cancelled
                                        └─▶ blocked ──▶ ready
```

`done` and `cancelled` are terminal. Creation is the special move `null → proposed`, carried by a `work-item-created` act whose Evidence content also holds the item's title and `origin` — so items are fully reconstructable from the chain alone.

## The ready queue

`ready()` returns eligible items — those in `proposed`/`ready` whose every `blocks` dependency is **resolved**: either `done` (the prerequisite succeeded) or `cancelled` (it will never happen, so waiting on it forever is worse than proceeding — a deliberate deadlock-avoidance choice; a `failed` blocker still gates, since it can be retried). This is the beads-shaped "pull queue" an agent works from. The gate is **load-bearing, not advisory**: `transition(..., "claimed")` is rejected while an open blocker gates the item, so blocked work cannot be started (grooming to `ready` and `cancelled` stay allowed). Dependency edges are themselves committed acts (`dependency-added`), and cycles among `blocks` edges are rejected at link time (DFS reachability check).

## What is and isn't in the chain

**In the chain (governed, verifiable):** item creation, every state transition, dependency edges, resource claim/release. Each carries the acting `Actor` and any cited `EvidenceRef`s.

**Deliberately not modelled:** execution (workstate runs nothing), scheduling, retries, comments, UI, and free-form shared memory. See [COMPETITIVE.md](COMPETITIVE.md) for the boundary against orchestration engines, agent frameworks, and `octopus-blackboard`.

## Integrity modes

- **Unkeyed (default):** the chain uses canonical SHA-256 linkage. Any edit is detectable by anyone; it proves *integrity*, not *authorship*.
- **Keyed (`integritySecret`):** Evidence integrity and chain links are HMAC'd. Now no act can be forged, altered, or reordered without the secret — and verification requires it. This is the mode for adversarial settings where the store operator is not fully trusted.

### An honest limit

Keyed HMAC proves forgery-resistance, **not completeness**: a valid *prefix* of a keyed chain is itself valid, so an operator who truncates the tail is only caught against a **retained head/anchor** (the `(sequence, head)` you kept when you last appended). Verifying an export against its own embedded head cannot catch tail-truncation — this is a property of hash chains, not a bug, and it is called out in the tests. Detecting truncation is a matter of retaining anchors out-of-band, which higher layers (e.g. a central vault) can do.

## What verification does and doesn't attest

`verifyAuditTrail` / `verify` attest that a trail is one the public API **could have produced** and (in keyed mode) that it is authentic. Be precise about the scope:

- **Bound and enforced:** chain linkage, each Evidence's integrity, the chain↔evidence binding, state-machine **reachability** (legal transitions, unique items, owned leases, no lease outliving a terminal item), **self-consistent attribution** (`content.by` must equal `Evidence.actor`, and both are tamper-evidently bound), the subject reference, provenance shape, and `content.at === provenance.at`.
- **Ordering is the chain sequence, not the timestamp.** The authoritative order of acts is the append-only chain `sequence` (`0, 1, 2, …`), which is always monotonic. `content.at` is *not* checked for monotonicity: wall-clock time is not monotonic (NTP steps, VM resync, leap seconds), so enforcing it would reject honestly-produced trails. Read the sequence for order; read `at` as a self-asserted timestamp.
- **Self-asserted, not authenticated:**
  - **`by` is bound, but not *authenticated*.** Verification proves the acting `id`/`kind` was not altered or reordered after the fact (in keyed mode, not without the secret) and that `content.by` and `Evidence.actor` agree. It does **not** prove `by.id` names whoever really invoked the API — the caller chooses it at mint time. Authenticating the actor is the caller's job (pass an already-authenticated `Principal`; see [types.ts](../src/core/types.ts) `Actor`). A key-holder can mint an act attributed to anyone.
  - **`assignee` is an *assignment*, not an authorship claim** — a field `by` sets to say *who the work is for* (possibly someone who never acted). Read `by` for who acted, `assignee` for who it's assigned to.
  - **Timestamps are the writer's clock.** `at` is bound to the act (can't be altered after the fact) but nothing proves it reflects real wall-clock time — a key-holder can back- or post-date. Trustworthy time needs an external timestamp authority (out of scope).
  - **`source`/`displayName` are descriptive labels**, freely set by the acting party; not proof of how the actor was authenticated.
  - **Creation and dependency acts are stamped by the `system` actor**, not a caller — item existence and structural edges are system facts. The accountable **work-origin** of an item lives in its `origin` (`DecisionLink` → the observation/decision that caused it), and the *who* of the work lives in the human/agent transitions that follow.
- **Authorship holds only in keyed mode.** In unkeyed mode a motivated writer can rebuild a different internally-valid, reachable chain, so unkeyed verification proves *consistency and reachability*, not *authenticity*. Use keyed mode (or a retained anchor) when the writer isn't trusted.

## Dependencies

Zero third-party runtime dependencies. The single runtime dependency is the first-party [`octopus-evidence`](https://github.com/octoryn/octopus-evidence) (canonical hashing + tamper-evident chain), the same primitive Observe and Replay build on. Interop with `octopus-runtime` (`Principal` as an `Actor`) and `octopus-observe` (an `Observation` id as a `DecisionLink.ref`) is **type-level** — no hard dependency on either.

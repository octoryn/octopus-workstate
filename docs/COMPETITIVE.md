**English** | [简体中文](COMPETITIVE.zh-CN.md)

# Competitive landscape

*Research current as of July 2026. Pricing moves quarterly — verify against each vendor's live page before quoting.*

`octopus-workstate` is **not a better issue tracker, orchestration engine, or agent framework.** It is the verifiable work-state **fact layer** those tools sit on top of. This document maps the neighbours honestly — including where they are genuinely ahead — and states the one seam none of them occupy.

## The one-sentence gap

Across ~20 tools in three categories, every one models a task as **a record you mutate** — a row whose `status` you overwrite, with a change log kept alongside as a courtesy. None of them lets you **cryptographically prove** a task's entire state history was not altered, and none records **where** a task came from as a first-class, verifiable link to the observation or decision that caused it (its work-origin).

Three properties, and **no tool below ships all three**:

1. **Every transition is a cryptographic Evidence atom in a tamper-evident chain** — any retroactive edit or reordering is detectable (and, keyed, unforgeable). Tail *truncation* is detectable against a retained anchor — see [DESIGN.md](DESIGN.md#an-honest-limit).
2. **Each item can link to its work-origin** — a first-class, queryable structured `ref` (an observation/decision id), not only free text. The structured link is supported and used by the API and CLI (`--ref-type`/`--ref-id`); a free-text `note` is also allowed, so this is an *available* discipline, not one the schema forces.
3. **An external auditor re-verifies the whole history without trusting the store** — verification is a pure function of the chain (and, in **keyed** mode, of the authorship secret; unkeyed mode proves consistency and reachability, not authorship — see [DESIGN.md](DESIGN.md#what-verification-does-and-doesnt-attest)).

---

## Category 1 — issue trackers & repo-local agent queues

| Capability | **beads** | GitHub Issues | Linear | Jira | taskwarrior |
|---|---|---|---|---|---|
| Status | ✅ | ✅ | ✅ | ✅ | ✅ |
| Dependency graph | ✅ | ✅ (2025) | ✅ | ✅ (Premium) | ✅ |
| "Ready" queue (no open blockers) | ✅ | ❌ | ❌ | ❌ | ⚠️ partial |
| Structured work-origin ref | ⚠️ free-form memory | ❌ | ❌ | ❌ | ❌ |
| **Tamper-evident verifiable chain** | ❌ | ❌ | ❌ | ❌ | ❌ |
| Zero-dep embeddable library | ❌ | ❌ | ❌ | ❌ | ❌ |
| Cost | OSS (MIT) | free core / $4–21 seat | free / ~$10–16 seat | free / ~$7.50–13.50 seat (effective $20–30) | OSS (MIT) |

**[beads](https://github.com/steveyegge/beads) is the closest reference point** — a "distributed graph issue tracker for AI agents." It already has the ready-queue, a real dependency graph, `--claim`, and a `--json` agent interface. **We do not claim those as our invention.** Its current architecture is Dolt-backed (the widely-cited "SQLite + JSONL git sync" describes the older design, now frozen in the Rust port `br`); its content-hash IDs are for merge de-duplication, **not** tamper-evidence — history can be rewritten like any git/Dolt history, and its "why" (`bd remember`) is unstructured recall injected into a prompt, not an enforced edge.

Our wedge vs beads is narrow and specific: **(1)** verifiable state history, **(2)** structured transition provenance per state change, **(3)** an embeddable library with zero third-party dependencies (one first-party dep, `octopus-evidence`) that can sit *underneath* beads rather than replace it.

*(Backstage and Sematext are sometimes cited as "audit trail" solutions — they are conventional activity logs for portal/account events, not tamper-evident chains and not task state. They answer "isn't audit already solved?" — no: existing audit trails are activity logs, not verifiable state chains.)*

---

## Category 2 — orchestration & durable execution (complementary, not competitive)

Temporal · Airflow · Prefect · Dagster · Argo · Celery · BullMQ · river · Restate.

These answer **"what runs next?"** — schedule it, run it, retry it, recover it. They persist state to a database or event log **for recovery and observability, not for proof**:

- **Temporal / Restate** keep an append-only journal/event-history for deterministic *replay* — a database log, not a hash chain; nothing signed.
- **Airflow** keeps a metadata-DB audit log that is mutable and routinely **pruned**.
- **Dagster** has the strongest provenance story in the field — real data *lineage* — but for **data assets**, in a normal DB, **not** tamper-evident, and not a model of *work items* with owners and governance.
- **Celery / BullMQ** discard history by default (TTL'd result backends; `removeOnComplete`).
- **river** gives durable transactional Postgres rows — durable, but a mutable table.

**None ships tamper-evidence, and none records where the work came from (its work-origin).** The clean line:

> Orchestration engines answer *"what runs next?"* · `octopus-workstate` answers *"what work exists, where it came from, who owns it, in what state — and can you **prove** the history?"*

They are **complementary**: an engine can emit its task state *into* workstate for governance. Workstate consumes execution state; it never produces execution. **These engines are vastly more mature at scale, execution, and ecosystem — workstate has no execution path and should never compete on throughput or fault-recovery.**

---

## Category 3 — AI-agent frameworks & memory (persist to *resume*, not to *prove*)

LangGraph · CrewAI · AutoGen/AG2 · OpenAI Agents SDK · Inngest · Trigger.dev · Mem0/Zep/Letta · Anthropic Memory tool.

Every one persists state so a run can **resume**. **None** persists state so a run can be **proven**:

- **LangGraph** has best-in-class checkpointing (Postgres/SQLite savers, time-travel) — but checkpoints are msgpack/JSON blobs in a store; anyone with DB write access can rewrite a prior checkpoint and it replays cleanly. The monotonic checkpoint id *orders* states; it does not cryptographically *bind* them.
- **CrewAI / AutoGen / OpenAI Agents SDK** serialize memory/conversation state; no integrity layer at all.
- **Inngest / Trigger.dev** are real durable-execution infra (step replay, CRIU process snapshots) with strong *observability* — but traces are telemetry for humans, not a verifiable artifact, and their trails are themselves mutable and store-trusting.
- **Mem0 / Zep / Letta** are rich *recall* layers; the 2026 memory literature explicitly flags governance ("who may write memory? can it be audited?") as **unsolved**. Zep's bitemporal graph tracks *when* facts changed, not *whether* the record was tampered with.
- **Anthropic's Memory tool** is deliberately client-side and makes **no integrity claim** — it hands storage to you, leaving "prove the history" entirely open. Complementary, not competitive.

The decisive inversion: these systems are **store-trusting by design** — whoever holds the DB holds the truth. `octopus-workstate` is **store-untrusting**: verification is a pure function of the chain, so a regulator, customer, or adversarial reviewer can confirm the history even if they don't trust where it was kept.

**Adjacency we actively defend:** `octopus-workstate` is **not** multi-agent shared memory — that is the sibling repo [octopus-blackboard](https://github.com/octoryn/octopus-blackboard) (free-form shared *cognition*). Workstate is structured *task state* sealed in a verifiable chain. Mixing them dilutes both.

**Where these frameworks are genuinely far richer — plainly:** the entire agent loop (tool-calling, handoffs, model plumbing), durable-execution correctness, and semantic recall are all things workstate deliberately does **not** attempt.

---

## The honest one-liner

> Use an agent framework to *do* the work; a durable-execution platform to make it *survive*; a memory layer to make the agent *remember*. Use `octopus-workstate` to make the work-state **provable** — a tamper-evident, provenance-linked, independently-verifiable record of what happened, that no one has to trust the database to believe.

## External validation of the category

The gap is not hypothetical. The IETF has a draft on tamper-evident agent audit trails (`draft-sharif-agent-audit-trail`); EU AI Act Art. 12/14 require record-keeping and human oversight; ISO/IEC 42001 (the procurement-driven, jurisdiction-neutral standard the Octopus stack anchors to) converges on record-keeping + reproducibility. These frameworks agree on *verifiable records* because that is intrinsic to trustworthy autonomy — the exact primitive the tools above do not ship.

**English** | [简体中文](ROI.zh-CN.md)

# ROI — where `octopus-workstate` pays for itself

*Companion to [COMPETITIVE.md](COMPETITIVE.md). Pricing figures are mid-2026 secondary sources; verify before quoting.*

`octopus-workstate` is free, Apache-2.0, embeddable, and has zero third-party dependencies (its one dependency is the first-party `octopus-evidence`). The question is never "can we afford it" — it's "where does a *verifiable* work-state layer return more than the integration cost." This is an honest map of that, including where the ROI is weak.

## The value it creates

The wedge is **operational trust and accountability**, not a compliance mandate: *you cannot run autonomous agents in production unless you can prove what they did and why the work moved as it did — to your team, your customers, your board.* That holds with or without a law. Where that pressure is real, workstate returns value on four axes.

### 1. Build-vs-buy: the audit layer you don't build

Teams that need a tamper-evident, independently-verifiable record of agent work typically **build it themselves** — a hash-chain, a canonical serializer, a verifier, a replay/rebuild path, tests for the adversarial cases (truncation, reordering, forgery). That is weeks of senior engineering for a security-sensitive component that is *easy to get subtly wrong* (keyed-vs-unkeyed, prefix-truncation, attribution forgery). Workstate ships it, adversarially reviewed, as a dependency. **Avoided cost: the multi-week in-house build plus its ongoing maintenance and its bugs.**

### 2. Audit & compliance evidence-gathering

ISO/IEC 42001, EU AI Act Art. 12/14, and SOC 2 all converge on record-keeping + human-oversight + reproducibility. The expensive part of an audit is not the control — it is **assembling the evidence** and convincing an auditor it wasn't massaged after the fact. A chain an auditor re-verifies independently (`verifyAuditTrail`) collapses "trust our export" into "run this function." Comparable **paid** compliance tooling (Vanta / Drata's 42001 modules) runs ~$7.5–10k/yr and produces *policy PDFs*, not cryptographically verifiable evidence. Workstate is a different kind of artifact, and it is free.

### 3. Incident and dispute cost

When an autonomous agent does something contested — a wrong approval, a bad action — the question is "what was the state, who owned it, and what was it based on?" A mutable status log is fully contestable. A **keyed** work-state chain (set `WORKSTATE_SECRET` / `integritySecret`) makes the *sequence of who moved what work, and why it moved* independently verifiable and unforgeable without the key — far harder to contest. Two honest caveats: the **default unkeyed** mode proves consistency and reachability, not authorship (anyone with file access could rebuild a valid chain — run keyed in a dispute-relevant deployment); and no mode authenticates wall-clock *time* (a key-holder can back-date an act — the chain proves order, not clock). **Avoided cost: the disputed-incident investigation, and the reputational cost of "we can't actually prove the sequence of what happened."**

### 4. Coordination without a control plane

The beads-style `ready()` queue over a dependency graph — with a `--json` CLI and a git-diffable JSONL store — lets humans and agents pull work without a SaaS tracker or a running server. **Avoided cost: per-seat tracker licensing where a repo-local queue suffices** (Jira lands at an effective $20–30/seat/mo once Marketplace apps are counted; Linear ~$10–16).

## Cost comparison (what you'd otherwise pay)

| Need | Typical paid path | Cost | workstate |
|---|---|---|---|
| Tamper-evident audit layer | in-house build | weeks of senior eng + upkeep | dependency, free |
| Verifiable compliance evidence | Vanta / Drata 42001 module | ~$7.5–10k/yr (policy PDFs) | free, cryptographic |
| Repo-local work queue | Jira / Linear seats | ~$10–30 /user/mo | free CLI + JSONL |
| Durable execution + governance | Temporal Cloud etc. | ~$100+/mo (execution, no proof) | complements it, free |

*Not a like-for-like table:* Jira/Linear/Temporal do far more than workstate (UI, execution, scale). The point is narrow — the *verifiable-work-state* slice of what those bills cover is the slice workstate provides for free.

## Where the ROI is strong

- **Regulated verticals** (medical, finance, legal) where AI/agent decisions are already audited by hand — workstate turns manual evidence-gathering into a verifiable export.
- **Autonomous agents in production**, where "prove what the agent did and why the work moved" is a real, recurring question.
- **Teams pursuing ISO/IEC 42001** or selling into EU-AI-Act-exposed markets, who need record-keeping + human-oversight evidence anyway.

## Where the ROI is weak — stated plainly

- **You don't run autonomous agents, and no one asks you to prove anything.** Then a mutable tracker is cheaper-to-adopt and workstate is over-engineering. Verifiability has a real (small) cost — the discipline of routing every state change through the chain.
- **You need a UI, dashboards, or a hosted product today.** Workstate is a library; that is out of scope (a commercial operations layer is a separate concern).
- **You need throughput/execution at orchestration-engine scale.** Workstate records and proves state; it does not run your code.

## The honest bottom line

The category (verifiable agent work-state) is emerging, not established — demand is real where autonomy meets accountability, and speculative elsewhere. Workstate's ROI is highest exactly where the Octopus thesis is sharpest: **regulated, agent-assisted work that already needs to be auditable.** Everywhere else, adopt it because it is a clean, low-dependency edge in the stack (one first-party dep) — not because it will pay for a compliance program you don't yet need.

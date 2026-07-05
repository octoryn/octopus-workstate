/**
 * A minimal end-to-end example: an observation spawns work, the work is claimed
 * by an agent, completed with cited evidence, and the whole history is
 * independently verifiable.
 *
 *   node --import tsx examples/triage.ts
 */
import { WorkStateGraph, type Actor } from "../src/index.js";

const reviewer: Actor = { id: "alice", kind: "human", source: "oidc" };
const scribe: Actor = { id: "scribe-agent", kind: "agent", source: "agent-runtime" };

const graph = new WorkStateGraph();

// Work exists because Observe flagged something — not because someone typed a to-do.
graph.add({
  id: "WORK-1",
  title: "Review flagged AI clinical draft",
  origin: { originType: "observation", ref: { type: "observation", id: "obs-4821" } },
});

// A dependency: nothing ships until the draft is captured.
graph.add({ id: "WORK-0", title: "Capture AI SOAP draft" });
graph.link("WORK-1", "WORK-0"); // WORK-1 blocks on WORK-0

console.log(
  "ready now:",
  graph.ready().map((i) => i.id),
); // ["WORK-0"] — WORK-1 is gated

// Drive WORK-0 to done through its governed lifecycle.
graph.transition("WORK-0", "ready", { by: scribe });
graph.transition("WORK-0", "claimed", { by: scribe });
graph.transition("WORK-0", "in_progress", { by: scribe });
graph.transition("WORK-0", "done", {
  by: scribe,
  evidence: [{ evidenceId: "ev-soap-hash", kind: "clinical-capture" }],
});

console.log(
  "ready now:",
  graph.ready().map((i) => i.id),
); // ["WORK-1"] — the blocker cleared

// A human signs off on the review, citing the evidence they looked at.
graph.transition("WORK-1", "ready", { by: reviewer });
graph.transition("WORK-1", "claimed", { by: reviewer });
graph.transition("WORK-1", "in_progress", { by: reviewer });
graph.transition("WORK-1", "done", {
  by: reviewer,
  reason: "Draft accurate; signed off.",
  evidence: [{ evidenceId: "ev-review-hash", kind: "human-oversight" }],
});

// The causal chain of a single item — its 来时的路, byte-verifiable.
console.log("\nWORK-1 history:");
for (const t of graph.history("WORK-1")) {
  console.log(`  #${t.sequence} ${t.from ?? "*"} -> ${t.to} by ${t.by.id}`);
}

// An external auditor can re-verify the whole graph without trusting it.
console.log("\naudit chain verifies:", graph.verify());

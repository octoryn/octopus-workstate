import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkStateError, WorkStateGraph } from "../src/index.js";
import type { Actor } from "../src/index.js";

const alice: Actor = { id: "alice", kind: "human", source: "oidc" };
const agent: Actor = { id: "agent-7", kind: "agent", source: "agent-runtime" };

/** A deterministic clock so evidence ids / timestamps are stable in tests. */
function fixedClock(): () => string {
  let n = 0;
  return () => `2026-07-04T00:00:${String(n++).padStart(2, "0")}.000Z`;
}

test("add creates a proposed item and records a creation transition", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  const item = g.add({ id: "T-1", title: "Wire the gateway" });

  assert.equal(item.state, "proposed");
  assert.equal(item.origin.originType, "manual");
  const history = g.history("T-1");
  assert.equal(history.length, 1);
  assert.equal(history[0]?.from, null);
  assert.equal(history[0]?.to, "proposed");
  assert.equal(history[0]?.sequence, 0);
});

test("duplicate ids are rejected", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "T-1", title: "one" });
  assert.throws(() => g.add({ id: "T-1", title: "again" }), WorkStateError);
});

test("ready queue reflects blocking dependencies", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "A", title: "schema" });
  g.add({ id: "B", title: "endpoint" });
  g.link("B", "A"); // B blocks on A

  // A is eligible, B is gated by the open blocker A.
  assert.deepEqual(
    g.ready().map((i) => i.id),
    ["A"],
  );
  assert.equal(g.isEligible("B"), false);

  // Finish A → B becomes ready.
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.transition("A", "done", { by: alice });

  assert.equal(g.isEligible("B"), true);
  assert.deepEqual(
    g.ready().map((i) => i.id),
    ["B"],
  );
});

test("claiming assigns the acting actor by default", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "T-1", title: "task" });
  g.transition("T-1", "ready", { by: alice });
  g.transition("T-1", "claimed", { by: agent });
  assert.equal(g.get("T-1")?.assignee?.id, "agent-7");
});

test("illegal transitions are rejected by the state machine", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "T-1", title: "task" });
  // proposed -> done is not a legal edge.
  assert.throws(() => g.transition("T-1", "done", { by: alice }), WorkStateError);
  // same-state is rejected.
  assert.throws(() => g.transition("T-1", "proposed", { by: alice }), WorkStateError);
  // unknown item.
  assert.throws(() => g.transition("nope", "ready", { by: alice }), WorkStateError);
});

test("self-dependencies and cycles are rejected", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  g.add({ id: "C", title: "c" });
  assert.throws(() => g.link("A", "A"), WorkStateError);
  g.link("A", "B");
  g.link("B", "C");
  // C -blocks-> A would close the loop A->B->C->A.
  assert.throws(() => g.link("C", "A"), WorkStateError);
});

test("every transition extends a verifiable audit chain", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "T-1", title: "task" }); // seq 0
  g.transition("T-1", "ready", { by: alice }); // seq 1
  g.transition("T-1", "claimed", { by: alice }); // seq 2

  assert.equal(g.auditChain().length, 3);
  assert.equal(g.transitions().length, 3);
  // Distinct evidence per move.
  const ids = new Set(g.transitions().map((t) => t.evidenceId));
  assert.equal(ids.size, 3);
  // The chain verifies clean.
  assert.deepEqual(g.verify(), { ok: true });
});

test("keyed integrity mode still produces a verifiable chain", () => {
  const g = new WorkStateGraph({ now: fixedClock(), integritySecret: "s3cr3t" });
  g.add({ id: "T-1", title: "task" });
  g.transition("T-1", "ready", { by: alice });
  assert.deepEqual(g.verify(), { ok: true });
});

test("transitions carry the decision origin and cited evidence", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({
    id: "T-1",
    title: "review flagged output",
    origin: { originType: "observation", ref: { type: "observation", id: "obs-42" } },
  });
  g.transition("T-1", "ready", { by: alice });
  const done = g.transition("T-1", "cancelled", {
    by: alice,
    reason: "duplicate of T-0",
    evidence: [{ evidenceId: "ev-abc", kind: "review" }],
  });

  assert.equal(g.get("T-1")?.origin.ref?.id, "obs-42");
  assert.equal(done.reason, "duplicate of T-0");
  assert.equal(done.evidence?.[0]?.evidenceId, "ev-abc");
});

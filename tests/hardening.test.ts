/**
 * Regression tests for the adversarial-review findings (2026-07-05).
 * Each test pins a specific confirmed defect so it cannot silently return.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkAuditTrail,
  verifyAuditTrail,
  WorkStateError,
  WorkStateGraph,
  type Actor,
  type DecisionLink,
} from "../src/index.js";
import { ArgError, parseArgs } from "../src/cli-args.js";
import { createEvidence, nextLink, type ChainLink, type Evidence } from "octopus-evidence";

/** Append a forged, cryptographically-valid act to a trail (to test semantic checks). */
function forge(
  trail: { evidence: readonly Evidence[]; chain: readonly ChainLink[] },
  kind: string,
  content: Record<string, unknown>,
  itemId: string,
  secret?: string,
  actor: { type: string; id: string } = { type: "human", id: "x" },
  opts: {
    subject?: { type: string; id: string }[];
    provAt?: string;
    provSource?: string;
    provMethod?: string;
  } = {},
): { evidence: Evidence[]; chain: ChainLink[] } {
  const at = opts.provAt ?? "2026-07-05T09:00:00.000Z";
  const ev = createEvidence(
    {
      kind,
      subject: opts.subject ?? [{ type: "workitem", id: itemId }],
      actor,
      content: content as never,
      provenance: {
        source: opts.provSource ?? "workstate",
        method: opts.provMethod ?? "event",
        at,
      },
    },
    secret !== undefined ? { integritySecret: secret } : {},
  );
  const link = nextLink(trail.chain, ev.id, secret);
  return { evidence: [...trail.evidence, ev], chain: [...trail.chain, link] };
}

const alice: Actor = { id: "alice", kind: "human", source: "oidc" };
const mallory: Actor = { id: "mallory", kind: "human" };

function clock(): () => string {
  let n = 0;
  return () => `2026-07-05T00:00:${String(n++).padStart(2, "0")}.000Z`;
}

// Finding 1 — verify() must check evidence integrity + binding, not just linkage.
test("verify() catches in-place content tampering (not just chain linkage)", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "W1", title: "task" });
  g.transition("W1", "ready", { by: alice });
  assert.deepEqual(g.verify(), { ok: true });

  // Edit an act's content in place without touching evidence.id or the chain.
  const trail = g.exportAuditTrail(); // shares the Evidence object refs
  (trail.evidence[1] as { content: Record<string, unknown> }).content["by"] = {
    id: "attacker",
    kind: "human",
  };
  const res = g.verify();
  assert.equal(res.ok, false, "verify() must detect content tampering");
});

// Finding 2 / 6 — tail truncation is caught only against a retained anchor.
test("truncation is detected when a retained anchor is pinned", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "W1", title: "task" });
  g.transition("W1", "ready", { by: alice });
  g.transition("W1", "claimed", { by: alice });
  g.transition("W1", "in_progress", { by: alice });
  g.transition("W1", "done", { by: alice });
  const anchor = g.anchor();
  const full = g.exportAuditTrail();

  const truncated = { evidence: full.evidence.slice(0, 3), chain: full.chain.slice(0, 3) };
  // Without an anchor, a clean prefix verifies (intrinsic hash-chain property).
  assert.equal(verifyAuditTrail(truncated, { integritySecret: "k" }), true);
  // With the retained anchor, truncation is rejected.
  assert.equal(
    verifyAuditTrail(truncated, { integritySecret: "k", expectedLength: anchor.length }),
    false,
  );
  assert.equal(
    verifyAuditTrail(truncated, { integritySecret: "k", expectedHead: anchor.head }),
    false,
  );
  assert.throws(
    () =>
      WorkStateGraph.restore(truncated, {
        integritySecret: "k",
        expectedLength: anchor.length,
      }),
    WorkStateError,
  );
});

// Finding 3 — the live projection must not alias caller-owned objects.
test("mutating a caller's origin after add() does not change the stored item", () => {
  const origin: DecisionLink = {
    originType: "observation",
    ref: { type: "observation", id: "obs-1" },
  };
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "W1", title: "task", origin });
  // Mutate the caller's object post-commit.
  (origin.ref as { id: string }).id = "HACKED";
  assert.equal(
    g.get("W1")?.origin.ref?.id,
    "obs-1",
    "stored origin must be an independent snapshot",
  );
  assert.deepEqual(g.verify(), { ok: true });
  // And a restore reproduces the committed (unmutated) value.
  const restored = WorkStateGraph.restore(g.exportAuditTrail());
  assert.equal(restored.get("W1")?.origin.ref?.id, "obs-1");
});

// Finding 4 — a cancelled blocker must not deadlock its dependent forever.
test("a cancelled blocker stops gating its dependent", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  g.link("B", "A"); // B blocks on A
  assert.equal(g.isEligible("B"), false);
  g.transition("A", "cancelled", { by: alice });
  assert.equal(g.isEligible("B"), true, "cancelled blocker should no longer gate B");
});

// Finding 5 — release must verify the holder (no lease theft).
test("release rejects a non-holder (no lease theft)", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  g.claim("gpu-0", "A", alice);
  assert.throws(() => g.release("gpu-0", "B", mallory), WorkStateError);
  assert.equal(g.claimant("gpu-0")?.itemId, "A"); // still held
  g.release("gpu-0", "A", alice); // rightful holder
  assert.equal(g.claimant("gpu-0"), undefined);
});

// Finding 12 — claiming a resource for a terminal item must fail.
test("claiming a resource for a terminal item is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.transition("A", "cancelled", { by: alice });
  assert.throws(() => g.claim("gpu-0", "A", alice), WorkStateError);
});

// Finding 7 / 13 — arg parsing must not swallow dashed values or silently
// default a value-flag with no value.
test("parseArgs: -- guards dashed values; unknown/valueless flags error", () => {
  // A title containing dashes survives after the -- marker.
  const ok = parseArgs(["add", "W1", "--", "--weird title"]);
  assert.deepEqual(ok.positionals, ["add", "W1", "--weird title"]);
  // Unknown flag is rejected, not silently swallowed.
  assert.throws(() => parseArgs(["add", "W1", "--urgent", "fix"]), ArgError);
  // A value flag with no value errors instead of defaulting.
  assert.throws(() => parseArgs(["ready", "--file"]), ArgError);
  assert.throws(() => parseArgs(["ready", "--file", "--json"]), ArgError);
  // Normal value flags still parse.
  const v = parseArgs(["transition", "W1", "ready", "--by", "alice", "--json"]);
  assert.equal(v.flags["by"], "alice");
  assert.equal(v.flags["json"], true);
});

// Finding 11 (fail-closed) — a keyed trail must not verify unkeyed (downgrade).
test("a keyed trail fails a secret-less verification (no silent downgrade)", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "W1", title: "task" });
  const trail = g.exportAuditTrail();
  assert.equal(verifyAuditTrail(trail, { integritySecret: "k" }), true);
  assert.equal(verifyAuditTrail(trail), false); // fail closed without the key
});

// Round-2 finding — a validly-signed but state-machine-ILLEGAL history must be
// rejected by verify/restore, not just crypto-checked.
test("verification rejects an unreachable (illegal) transition even when crypto is valid", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  g.transition("A", "ready", { by: alice });
  const trail = g.exportAuditTrail(); // A is in state "ready"

  // Forge a cryptographically-valid but illegal transition ready -> done.
  const forged = forge(
    trail,
    "work-transition",
    {
      itemId: "A",
      from: "ready",
      to: "done",
      by: { id: "x", kind: "human" },
      at: "t",
      assignee: null,
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false, "illegal transition must fail verification");
  assert.throws(() => WorkStateGraph.restore(forged), WorkStateError);
});

test("verification rejects a duplicate work-item-created (silent overwrite)", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "original" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-item-created",
    {
      itemId: "A",
      title: "OVERWRITTEN",
      origin: { originType: "manual" },
      at: "t",
      by: { id: "system", kind: "system" },
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false);
  assert.throws(() => WorkStateGraph.restore(forged), WorkStateError);
});

test("a key-holder cannot mint a signed-but-illegal history", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "A", title: "task" }); // proposed
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "done",
      by: { id: "x", kind: "human" },
      at: "t",
      assignee: null,
    },
    "A",
    "k",
  );
  // Crypto is valid (right key), but the transition is unreachable → still fails.
  assert.equal(verifyAuditTrail(forged, { integritySecret: "k" }), false);
  assert.throws(() => WorkStateGraph.restore(forged, { integritySecret: "k" }), WorkStateError);
});

// Round-2 finding 3 — a lease must not leak when its holder reaches terminal.
test("transitioning to a terminal state auto-releases the item's leases", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.claim("gpu-0", "A", alice);
  assert.equal(g.claimant("gpu-0")?.itemId, "A");
  g.transition("A", "done", { by: alice });
  assert.equal(g.claimant("gpu-0"), undefined, "done must release A's lease");
  assert.deepEqual(g.verify(), { ok: true });
  // The release is a real act in the chain (audit stays complete).
  assert.equal(
    g.transitions().length >= 0 && WorkStateGraph.restore(g.exportAuditTrail()).claimant("gpu-0"),
    undefined,
  );
});

// Round-2 finding 8 — the two attribution surfaces must agree.
test("verification rejects an act whose evidence actor disagrees with content.by", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  g.transition("A", "ready", { by: alice });
  // forge() stamps evidence actor id "x"; make content.by claim to be the CEO.
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "ready",
      to: "claimed",
      by: { id: "ceo", kind: "human" },
      at: "t",
      assignee: null,
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false, "actor/by mismatch must fail verification");
});

// Round-3 findings 1/2/3 — a non-object/absent content.by must be rejected by
// BOTH verify and restore (no verifier/loader disagreement, attribution enforced).
test("a non-object content.by is rejected, and verify agrees with restore", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "A", title: "task" });
  // Legal transition proposed->ready, but content.by is a bare string and the
  // evidence actor names "eve".
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    { itemId: "A", from: "proposed", to: "ready", by: "STRING", at: "t", assignee: null },
    "A",
    "k",
  );
  assert.equal(verifyAuditTrail(forged, { integritySecret: "k" }), false);
  // Parity: whatever verify rejects, restore must also reject (never certify-then-crash).
  assert.throws(() => WorkStateGraph.restore(forged, { integritySecret: "k" }), WorkStateError);
});

test("a dependency act with a non-system actor is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  // forge() stamps a human actor "x"; dependency acts must carry the system actor.
  const forged = forge(
    g.exportAuditTrail(),
    "dependency-added",
    { from: "B", to: "A", kind: "blocks" },
    "B",
  );
  assert.equal(verifyAuditTrail(forged), false);
});

test("parseArgs rejects the end-of-flags marker as a value-flag value", () => {
  assert.throws(() => parseArgs(["verify", "--expect-head", "--"]), ArgError);
  assert.throws(() => parseArgs(["ready", "--file", "--"]), ArgError);
});

// Round-4 invariants — the validator must assert every property the honest
// write-path guarantees, so "verified ⇒ the API could have produced it" holds.
const AT = "2026-07-05T09:00:00.000Z"; // matches forge()'s provenance timestamp
const humanX = { id: "x", kind: "human" };

test("a created act with a non-system actor is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-item-created",
    { itemId: "B", title: "t", origin: { originType: "manual" }, at: AT, by: humanX },
    "B",
  );
  assert.equal(verifyAuditTrail(forged), false, "creation must be a system act");
});

test("an act whose subject does not reference its item is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  // content.itemId is A, but the Evidence subject points at WRONG.
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    { itemId: "A", from: "proposed", to: "ready", by: humanX, at: AT, assignee: null },
    "WRONG",
  );
  assert.equal(verifyAuditTrail(forged), false, "subject must reference the item");
});

test("an act whose content.at disagrees with provenance.at is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: humanX,
      at: "1999-01-01T00:00:00.000Z",
      assignee: null,
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false, "content.at must match provenance.at");
});

test("a lease that outlives its holder reaching terminal is rejected", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "A", title: "task" });
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.claim("gpu-0", "A", alice); // A holds a lease, non-terminal
  // Forge only the terminal transition, omitting the auto-release the API emits.
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    { itemId: "A", from: "in_progress", to: "done", by: humanX, at: AT, assignee: null },
    "A",
    "k",
  );
  assert.equal(
    verifyAuditTrail(forged, { integritySecret: "k" }),
    false,
    "a terminal item must not still hold a lease",
  );
});

// Round-5 finding 1 — callers may not impersonate the reserved system principal.
test("callers cannot act as the system principal", () => {
  const sys: Actor = { id: "system", kind: "system", source: "workstate" };
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  assert.throws(() => g.transition("A", "ready", { by: sys }), WorkStateError);
  assert.throws(() => g.claim("r", "A", sys), WorkStateError);
  // And a forged system-authored transition fails verification.
  g.transition("A", "ready", { by: alice });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "ready",
      to: "claimed",
      by: { id: "system", kind: "system" },
      at: AT,
      assignee: null,
    },
    "A",
    undefined,
    { type: "system", id: "system" },
  );
  assert.equal(verifyAuditTrail(forged), false, "forged system transition must be rejected");
});

// Round-5 finding 3 — `blocks` is a load-bearing gate: a blocked item cannot be claimed.
test("a blocked item cannot be claimed until its blocker is resolved", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "prereq" });
  g.add({ id: "B", title: "work" });
  g.link("B", "A"); // B blocks on A
  g.transition("B", "ready", { by: alice }); // grooming a blocked item is allowed
  assert.throws(() => g.transition("B", "claimed", { by: alice }), WorkStateError);
  // Resolve A, then B can be claimed.
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.transition("A", "done", { by: alice });
  g.transition("B", "claimed", { by: alice });
  assert.equal(g.get("B")?.state, "claimed");
});

test("verification rejects a forged claim of a blocked item", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "prereq" });
  g.add({ id: "B", title: "work" });
  g.link("B", "A");
  g.transition("B", "ready", { by: alice });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "B",
      from: "ready",
      to: "claimed",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: { id: "x", kind: "human" },
    },
    "B",
  );
  assert.equal(verifyAuditTrail(forged), false, "claiming a blocked item is unreachable");
});

// Round-5 finding 5 — a system act must carry the frozen system source.
test("a created act with a non-frozen system source is rejected", () => {
  const g = new WorkStateGraph({ now: clock() });
  const forged = forge(
    g.exportAuditTrail(),
    "work-item-created",
    {
      itemId: "A",
      title: "t",
      origin: { originType: "manual" },
      at: AT,
      by: { id: "system", kind: "system", source: "evil" },
    },
    "A",
    undefined,
    { type: "system", id: "system" },
  );
  assert.equal(verifyAuditTrail(forged), false);
});

// Round-6 finding 1 — an invalid dependency kind must be rejected at mint time.
test("link rejects an invalid dependency kind", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  assert.throws(() => g.link("A", "B", "sideways" as "blocks"), WorkStateError);
});

// Round-6 finding 2/4 — the API has no path to clear an assignee to null.
test("verification rejects a transition that clears a set assignee", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice }); // A now assigned to alice
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "claimed",
      to: "in_progress",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: null,
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false, "clearing an assignee is unreachable");
});

// Round-6 finding 3 — subject is exact, not superset (no ghost refs).
test("verification rejects an act carrying an extra ghost subject ref", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: null,
    },
    "A",
    undefined,
    { type: "human", id: "x" },
    {
      subject: [
        { type: "workitem", id: "A" },
        { type: "workitem", id: "GHOST" },
      ],
    },
  );
  assert.equal(verifyAuditTrail(forged), false, "extra subject refs must be rejected");
});

// Round-6 finding 8 — content.at must be a well-formed timestamp.
test("verification rejects a non-ISO content.at", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "x", kind: "human" },
      at: "yesterday",
      assignee: null,
    },
    "A",
    undefined,
    { type: "human", id: "x" },
    { provAt: "yesterday" }, // make provenance match so the ISO check is what fails
  );
  assert.equal(verifyAuditTrail(forged), false, "content.at must be ISO-8601");
});

// Round-7 finding 1 — a high-precision (microsecond) clock must still produce a
// self-verifiable, restorable trail; a non-ISO clock must fail loudly at write.
test("a microsecond-precision clock still verifies and restores", () => {
  let n = 0;
  const now = (): string => `2026-01-01T00:00:${String(n++).padStart(2, "0")}.123456Z`;
  const g = new WorkStateGraph({ now });
  g.add({ id: "A", title: "a" });
  g.transition("A", "ready", { by: alice });
  assert.deepEqual(g.verify(), { ok: true });
  assert.equal(WorkStateGraph.restore(g.exportAuditTrail()).get("A")?.state, "ready");
});

test("a non-ISO clock fails loudly at write time (not silently at read)", () => {
  const g = new WorkStateGraph({ now: () => "yesterday" });
  assert.throws(() => g.add({ id: "A", title: "a" }), WorkStateError);
});

// Round-7 finding 4 — a blocker cannot be added to an item that has already started.
test("a blocking dependency cannot be added to an already-started item", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice }); // A is now in flight
  assert.throws(() => g.link("A", "B", "blocks"), WorkStateError);
  g.link("A", "B", "relates"); // a non-gating relation is still fine
});

// Round-8 finding 1 — provenance must be the API's fixed {workstate, event}.
test("verification rejects a forged connector provenance", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: null,
    },
    "A",
    "k",
    { type: "human", id: "x" },
    { provSource: "github", provMethod: "webhook" },
  );
  assert.equal(
    verifyAuditTrail(forged, { integritySecret: "k" }),
    false,
    "provenance must be workstate/event",
  );
});

// Round-8 finding 2/6 — actor.kind must be within the human|agent|system union.
test("verification rejects an actor kind outside the type union", () => {
  const g = new WorkStateGraph({ now: clock(), integritySecret: "k" });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "ci", kind: "root" },
      at: AT,
      assignee: null,
    },
    "A",
    "k",
    { type: "root", id: "ci" },
  );
  assert.equal(
    verifyAuditTrail(forged, { integritySecret: "k" }),
    false,
    "bogus actor kind must be rejected",
  );
});

// Round-9 finding 1 — a single-dash token must not be swallowed as positional.
test("parseArgs rejects single-dash tokens instead of folding them into positionals", () => {
  assert.throws(() => parseArgs(["add", "A", "title", "-file", "/x"]), ArgError);
  assert.throws(() => parseArgs(["add", "-X", "title"]), ArgError);
  // A bare "-" is still an ordinary positional; dashed values still work via `--`.
  assert.deepEqual(parseArgs(["add", "A", "-"]).positionals, ["add", "A", "-"]);
  assert.deepEqual(parseArgs(["add", "A", "--", "-weird"]).positionals, ["add", "A", "-weird"]);
});

// Timestamps are self-asserted metadata: the authoritative order is the chain
// SEQUENCE, so a non-monotonic content.at does NOT fail verification — enforcing
// monotonicity on a non-monotonic wall clock would reject honest trails.
test("a backwards timestamp does not fail verification (order is the sequence)", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "x", kind: "human" },
      at: "2020-01-01T00:00:00.000Z",
      assignee: null,
    },
    "A",
    undefined,
    { type: "human", id: "x" },
    { provAt: "2020-01-01T00:00:00.000Z" },
  );
  assert.equal(verifyAuditTrail(forged), true, "timestamps are metadata, not the ordering");
});

// Round-10 finding 5 — a non-string transition reason is rejected, not silently dropped.
test("verification rejects a non-string transition reason", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "task" });
  const forged = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "proposed",
      to: "ready",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: null,
      reason: 123,
    },
    "A",
  );
  assert.equal(verifyAuditTrail(forged), false);
});

// Round-12 finding 1 — claimable() never returns un-groomed proposed items.
test("claimable() returns only directly-claimable (groomed, unblocked) items", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" }); // proposed
  assert.deepEqual(
    g.ready().map((i) => i.id),
    ["A"],
    "ready() (eligibility view) includes proposed",
  );
  assert.deepEqual(g.claimable(), [], "claimable() excludes un-groomed proposed items");
  g.transition("A", "ready", { by: alice });
  assert.deepEqual(
    g.claimable().map((i) => i.id),
    ["A"],
  );
});

// Round-12 finding 2 — content must carry only the keys the write path emits.
test("verification rejects an act with an extra content field", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  const forged = forge(
    g.exportAuditTrail(),
    "dependency-added",
    { from: "A", to: "B", kind: "blocks", at: AT, by: { id: "attacker", kind: "human" } },
    "A",
    undefined,
    { type: "system", id: "system" },
    {
      subject: [
        { type: "workitem", id: "A" },
        { type: "workitem", id: "B" },
      ],
    },
  );
  assert.equal(verifyAuditTrail(forged), false, "extra `by` on a dependency act must be rejected");
});

// Round-12 finding 3 — an auto-release must be authored by the terminal transition's actor.
test("verification rejects an auto-release attributed to a different actor", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "A", title: "a" });
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.claim("gpu-0", "A", alice);
  // Forge a terminal transition by "x", then an auto-release by a different actor "y".
  const doneTrail = forge(
    g.exportAuditTrail(),
    "work-transition",
    {
      itemId: "A",
      from: "in_progress",
      to: "done",
      by: { id: "x", kind: "human" },
      at: AT,
      assignee: null,
    },
    "A",
  );
  const forged = forge(
    doneTrail,
    "resource-released",
    { resource: "gpu-0", itemId: "A", at: AT, by: { id: "y", kind: "human" } },
    "A",
    undefined,
    { type: "human", id: "y" },
  );
  assert.equal(verifyAuditTrail(forged), false, "auto-release actor must match the transition");
});

// checkAuditTrail reports where the break is (auditor ergonomics).
test("checkAuditTrail reports the first broken index and reason", () => {
  const g = new WorkStateGraph({ now: clock() });
  g.add({ id: "W1", title: "task" });
  g.transition("W1", "ready", { by: alice });
  const trail = g.exportAuditTrail();
  (trail.evidence[1] as { content: Record<string, unknown> }).content["to"] = "cancelled";
  const res = checkAuditTrail(trail);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.brokenAt, 1);
});

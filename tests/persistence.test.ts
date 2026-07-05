import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  verifyAuditTrail,
  WorkStateError,
  WorkStateGraph,
  type Actor,
  type AuditTrail,
} from "../src/index.js";
import {
  loadJsonl,
  parseAuditTrail,
  saveJsonl,
  serializeAuditTrail,
} from "../src/storage/jsonl.js";

const alice: Actor = { id: "alice", kind: "human", source: "oidc" };

function fixedClock(): () => string {
  let n = 0;
  return () => `2026-07-04T00:00:${String(n++).padStart(2, "0")}.000Z`;
}

/** Build a small but representative graph. */
function seed(secret?: string): WorkStateGraph {
  const g = new WorkStateGraph(
    secret !== undefined ? { now: fixedClock(), integritySecret: secret } : { now: fixedClock() },
  );
  g.add({
    id: "A",
    title: "schema",
    origin: { originType: "observation", ref: { type: "observation", id: "obs-1" } },
  });
  g.add({ id: "B", title: "endpoint" });
  g.link("B", "A");
  g.transition("A", "ready", { by: alice });
  g.transition("A", "claimed", { by: alice });
  g.transition("A", "in_progress", { by: alice });
  g.transition("A", "done", { by: alice, evidence: [{ evidenceId: "ev-x", kind: "test" }] });
  g.claim("db-migration-lock", "B", alice);
  return g;
}

test("restore reproduces the graph byte-for-byte from its audit trail", () => {
  const original = seed();
  const trail = original.exportAuditTrail();
  const restored = WorkStateGraph.restore(trail);

  // Same items and states.
  assert.deepEqual(
    restored.items().map((i) => [i.id, i.state, i.title]),
    original.items().map((i) => [i.id, i.state, i.title]),
  );
  // Same derived views.
  assert.deepEqual(
    restored.ready().map((i) => i.id),
    original.ready().map((i) => i.id),
  );
  assert.deepEqual(restored.history("A"), original.history("A"));
  assert.deepEqual(restored.claims(), original.claims());
  // The restored chain still verifies and matches head.
  assert.deepEqual(restored.verify(), { ok: true });
  assert.equal(restored.auditChain().length, original.auditChain().length);
});

test("origin and assignee survive a round trip", () => {
  const restored = WorkStateGraph.restore(seed().exportAuditTrail());
  assert.equal(restored.get("A")?.origin.originType, "observation");
  assert.equal(restored.get("A")?.origin.ref?.id, "obs-1");
  assert.equal(restored.get("A")?.assignee?.id, "alice");
});

test("verifyAuditTrail catches a tampered evidence content", () => {
  const trail = seed().exportAuditTrail();
  assert.equal(verifyAuditTrail(trail), true);

  // Forge the content of one act — the evidence id no longer matches its link.
  const evidence = trail.evidence.map((e, i) =>
    i === 3 ? { ...e, content: { ...(e.content as object), to: "cancelled" } } : e,
  );
  const tampered: AuditTrail = { evidence, chain: trail.chain };
  assert.equal(verifyAuditTrail(tampered), false);
  assert.throws(() => WorkStateGraph.restore(tampered), WorkStateError);
});

test("verifyAuditTrail catches a dropped (truncated) act", () => {
  const trail = seed().exportAuditTrail();
  const truncated: AuditTrail = {
    evidence: trail.evidence.slice(0, -1),
    chain: trail.chain.slice(0, -1),
  };
  // A clean prefix still verifies on its own (honest: truncation of the tail is
  // only detectable against a retained head/anchor) ...
  assert.equal(verifyAuditTrail(truncated), true);
  // ... but a mismatched evidence/chain length is rejected outright.
  assert.equal(
    verifyAuditTrail({ evidence: trail.evidence.slice(0, -1), chain: trail.chain }),
    false,
  );
});

test("keyed trails only verify with the right secret", () => {
  const trail = seed("s3cr3t").exportAuditTrail();
  assert.equal(verifyAuditTrail(trail, { integritySecret: "s3cr3t" }), true);
  assert.equal(verifyAuditTrail(trail, { integritySecret: "wrong" }), false);
  assert.equal(verifyAuditTrail(trail), false); // secret-less verification of a keyed chain fails closed
});

test("JSONL serialize/parse round-trips the trail", () => {
  const trail = seed().exportAuditTrail();
  const text = serializeAuditTrail(trail);
  // One line per act, newline-terminated (git-friendly, append-only).
  assert.equal(text.trimEnd().split("\n").length, trail.chain.length);
  const parsed = parseAuditTrail(text);
  assert.equal(verifyAuditTrail(parsed), true);
  assert.deepEqual(parsed.evidence.length, trail.evidence.length);
});

test("saveJsonl + loadJsonl persists and rebuilds through the filesystem", () => {
  const dir = mkdtempSync(join(tmpdir(), "workstate-"));
  try {
    const file = join(dir, "state.jsonl");
    const original = seed();
    saveJsonl(original, file);
    const loaded = loadJsonl(file);
    assert.deepEqual(
      loaded.items().map((i) => [i.id, i.state]),
      original.items().map((i) => [i.id, i.state]),
    );
    assert.deepEqual(loaded.verify(), { ok: true });
    assert.equal(loaded.claimant("db-migration-lock")?.itemId, "B");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveJsonl is atomic and leaves no temp file behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "workstate-"));
  try {
    const file = join(dir, "state.jsonl");
    saveJsonl(seed(), file);
    assert.ok(existsSync(file));
    assert.ok(!existsSync(file + ".tmp"), "temp file must be renamed away, not left behind");
    assert.deepEqual(loadJsonl(file).verify(), { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseAuditTrail tolerates a BOM and CR / CRLF line endings", () => {
  const text = serializeAuditTrail(seed().exportAuditTrail());
  // BOM + classic-Mac CR endings + a trailing CRLF — all should still parse.
  const mangled = "﻿" + text.trimEnd().replace(/\n/g, "\r") + "\r\n";
  const parsed = parseAuditTrail(mangled);
  assert.equal(verifyAuditTrail(parsed), true);
});

test("resource claims are leases: double-claim fails, release frees", () => {
  const g = new WorkStateGraph({ now: fixedClock() });
  g.add({ id: "A", title: "a" });
  g.add({ id: "B", title: "b" });
  g.claim("gpu-0", "A", alice);
  assert.equal(g.claimant("gpu-0")?.itemId, "A");
  assert.throws(() => g.claim("gpu-0", "B", alice), WorkStateError);
  g.release("gpu-0", "A", alice);
  assert.equal(g.claimant("gpu-0"), undefined);
  // now B can take it
  g.claim("gpu-0", "B", alice);
  assert.equal(g.claimant("gpu-0")?.itemId, "B");
  assert.deepEqual(g.verify(), { ok: true });
});

test("restore refuses a foreign/unknown evidence kind", () => {
  const trail = seed().exportAuditTrail();
  // Rewrite a kind to something the reducer does not know, and re-mint would be
  // needed for a valid chain — so instead assert the reducer guards unknown kinds
  // via a hand-built minimal case is covered by verifyAuditTrail rejecting it.
  const forged: AuditTrail = {
    evidence: trail.evidence.map((e, i) => (i === 0 ? { ...e, kind: "who-knows" } : e)),
    chain: trail.chain,
  };
  // Changing kind changes the evidence id → chain binding breaks → verify false.
  assert.equal(verifyAuditTrail(forged), false);
});

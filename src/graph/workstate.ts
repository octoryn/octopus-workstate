/**
 * The governed work-state graph — event-sourced over a verifiable Evidence chain.
 *
 * Every governed act (an item is created, a state moves, a dependency is added,
 * a resource is claimed) is minted as an `octopus-evidence` Evidence and
 * committed as one link in a single tamper-evident audit chain. The graph's
 * entire visible state — items, their states, dependencies, resource leases — is
 * a deterministic *fold* over that chain. Nothing is stored that is not first
 * evidence.
 *
 * That inverts the usual design: the on-disk artifact is not a database of rows
 * with a change log bolted on — it *is* the audit chain, and the work graph is a
 * projection you can rebuild and re-verify from it. `exportAuditTrail()` yields
 * the chain; `WorkStateGraph.restore()` verifies and re-folds it; a third party
 * runs `verifyAuditTrail()` without trusting whoever stored it.
 *
 * Integrity, stated honestly:
 *  - Verification also enforces *reachability* — a trail must be one the public
 *    API could have produced (legal transitions, unique items, owned leases),
 *    so a signed-but-impossible history is rejected, not just a corrupt one.
 *  - In **keyed** mode (`integritySecret`) no act can be altered or reordered
 *    after the fact without the secret — the mode for an untrusted *store*. (It
 *    does not authenticate *authorship*: a key-holder still chooses `by`;
 *    authenticating the actor is the caller's job. See docs/DESIGN.md.)
 *  - In **unkeyed** (default) mode the chain is self-verifying, so it catches
 *    accidental corruption, in-place edits, and reordering — but a motivated
 *    party who can rewrite the file can rebuild a *different* internally-valid
 *    unkeyed chain. Unkeyed integrity proves consistency, not authorship; use
 *    keyed mode (or pin an out-of-band `anchor()`) when the writer isn't trusted.
 *  - Tail truncation (deleting the most recent acts) leaves a shorter but valid
 *    chain — intrinsic to hash chains — so it is caught only against a retained
 *    `anchor()` (`expectedLength` / `expectedHead`). See docs/DESIGN.md.
 */
import {
  chainHead,
  createEvidence,
  nextLink,
  verifyChain,
  verifyEvidence,
  type ChainLink,
  type ChainVerification,
  type Evidence,
  type JsonValue,
  type Ref,
} from "octopus-evidence";
import {
  BLOCKABLE_STATES,
  ELIGIBLE_STATES,
  LEGAL_TRANSITIONS,
  TERMINAL_STATES,
  UNBLOCKING_STATES,
  type Actor,
  type DecisionLink,
  type DependencyEdge,
  type EvidenceRef,
  type ResourceClaim,
  type StateTransition,
  type WorkItem,
  type WorkState,
} from "../core/types.js";

/** Thrown when a caller attempts an illegal or impossible graph operation. */
export class WorkStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkStateError";
  }
}

/** Options controlling determinism and integrity of a graph. */
export interface WorkStateGraphOptions {
  /** Clock injection for deterministic tests. Defaults to wall-clock ISO-8601. */
  readonly now?: () => string;
  /**
   * When set, every Evidence and the audit chain are keyed with this secret
   * (HMAC) so no act can be altered or reordered after the fact without it.
   * (This binds authorship tamper-evidently; it does not authenticate `by` —
   * the caller chooses the actor. See docs/DESIGN.md.)
   */
  readonly integritySecret?: string;
}

/** Input to {@link WorkStateGraph.add}. */
export interface AddItemInput {
  readonly id: string;
  readonly title: string;
  /** Where this work came from (its work-origin). Defaults to a bare `manual` origin. */
  readonly origin?: DecisionLink;
  readonly evidence?: readonly EvidenceRef[];
}

/** Options for a single {@link WorkStateGraph.transition}. */
export interface TransitionOptions {
  readonly by: Actor;
  readonly reason?: string;
  readonly evidence?: readonly EvidenceRef[];
  /**
   * Override the resulting assignee. When moving to `"claimed"` and omitted,
   * the acting actor (`by`) becomes the assignee.
   */
  readonly assignee?: Actor;
}

/**
 * The exportable, independently-verifiable audit trail: the Evidence for every
 * act, and the tamper-evident chain committing it. This is the whole state of a
 * graph — {@link WorkStateGraph.restore} rebuilds a graph from it.
 */
export interface AuditTrail {
  readonly evidence: readonly Evidence[];
  readonly chain: readonly ChainLink[];
}

/** A retained anchor pinning a trail's length and head — the truncation guard. */
export interface TrailAnchor {
  readonly length: number;
  readonly head: string;
}

/** Options for verifying an audit trail. */
export interface VerifyTrailOptions {
  /** The HMAC key the trail was produced with (required to verify a keyed trail). */
  readonly integritySecret?: string;
  /** Expected total act count — pin it (from a retained {@link TrailAnchor}) to catch tail truncation. */
  readonly expectedLength?: number;
  /** Expected head hash — pin it to catch tail truncation / rollback. */
  readonly expectedHead?: string;
}

const SYSTEM_ACTOR: Actor = { id: "system", kind: "system", source: "workstate" };

/** The `system` principal is writer-only; callers may not act as it. */
function requireCallerActor(by: Actor): void {
  if (by.kind === "system") {
    throw new WorkStateError(
      'the "system" principal is reserved; callers must act as human or agent',
    );
  }
}

/** Evidence kinds emitted by the graph (the event vocabulary of the chain). */
const KIND_CREATED = "work-item-created";
const KIND_TRANSITION = "work-transition";
const KIND_DEP = "dependency-added";
const KIND_CLAIMED = "resource-claimed";
const KIND_RELEASED = "resource-released";

/** The exact content keys the write path emits per act kind (optional keys may be absent). */
const ALLOWED_CONTENT_KEYS: Readonly<Record<string, readonly string[]>> = {
  [KIND_CREATED]: ["itemId", "title", "origin", "at", "by", "evidence"],
  [KIND_TRANSITION]: ["itemId", "from", "to", "by", "at", "assignee", "reason", "evidence"],
  [KIND_DEP]: ["from", "to", "kind", "at"],
  [KIND_CLAIMED]: ["resource", "itemId", "at", "by"],
  [KIND_RELEASED]: ["resource", "itemId", "at", "by"],
};

export class WorkStateGraph {
  readonly #items = new Map<string, WorkItem>();
  readonly #deps: DependencyEdge[] = [];
  readonly #transitions: StateTransition[] = [];
  readonly #claims = new Map<string, ResourceClaim>();
  readonly #chain: ChainLink[] = [];
  readonly #evidence: Evidence[] = [];
  readonly #now: () => string;
  readonly #secret: string | undefined;

  constructor(options: WorkStateGraphOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#secret = options.integritySecret;
  }

  /** Create a work item in the `proposed` state, recording a creation event. */
  add(input: AddItemInput): WorkItem {
    if (this.#items.has(input.id)) {
      throw new WorkStateError(`work item already exists: ${input.id}`);
    }
    const at = this.#now();
    const origin: DecisionLink = input.origin ?? { originType: "manual" };
    const evidence = normalizeEvidenceRefs(input.evidence);
    const content: JsonValue = {
      itemId: input.id,
      title: input.title,
      origin: decisionLinkJson(origin),
      at,
      by: actorJson(SYSTEM_ACTOR),
      ...(evidence ? { evidence: evidence as unknown as JsonValue } : {}),
    };
    this.#commit(KIND_CREATED, [ref(input.id)], SYSTEM_ACTOR, content, at);
    return this.#items.get(input.id) as WorkItem;
  }

  /** Add a dependency edge. `blocks` edges gate readiness; cycles are rejected. */
  link(from: string, to: string, kind: DependencyEdge["kind"] = "blocks"): DependencyEdge {
    if (kind !== "blocks" && kind !== "relates") {
      throw new WorkStateError(`invalid dependency kind: ${kind} (expected blocks or relates)`);
    }
    if (from === to) throw new WorkStateError(`a work item cannot depend on itself: ${from}`);
    const fromItem = this.#require(from);
    this.#require(to);
    if (kind === "blocks" && !BLOCKABLE_STATES.includes(fromItem.state)) {
      throw new WorkStateError(
        `cannot add a blocking dependency to ${from}: already ${fromItem.state} (would bypass the claim gate)`,
      );
    }
    if (this.#deps.some((d) => d.from === from && d.to === to && d.kind === kind)) {
      throw new WorkStateError(`duplicate dependency: ${from} -${kind}-> ${to}`);
    }
    if (kind === "blocks" && this.#reaches(to, from)) {
      throw new WorkStateError(`dependency would create a cycle: ${from} -blocks-> ${to}`);
    }
    const at = this.#now();
    const content: JsonValue = { from, to, kind, at };
    this.#commit(KIND_DEP, [ref(from), ref(to)], SYSTEM_ACTOR, content, at);
    return this.#deps[this.#deps.length - 1] as DependencyEdge;
  }

  /**
   * Move an item to `to`. Enforces the legal state machine, mints Evidence for
   * the move, and appends it to the audit chain. Returns the recorded transition.
   */
  transition(itemId: string, to: WorkState, options: TransitionOptions): StateTransition {
    requireCallerActor(options.by);
    const item = this.#require(itemId);
    const from = item.state;
    if (from === to) {
      throw new WorkStateError(`item ${itemId} is already in state ${to}`);
    }
    if (!LEGAL_TRANSITIONS[from].includes(to)) {
      throw new WorkStateError(`illegal transition for ${itemId}: ${from} -> ${to}`);
    }
    // `blocks` is load-bearing: an item cannot be claimed (worked) while an open
    // prerequisite gates it. Grooming (→ready) and cancelling stay allowed.
    if (to === "claimed" && !this.isEligible(itemId)) {
      throw new WorkStateError(`cannot claim ${itemId}: an open blocking dependency gates it`);
    }
    const at = this.#now();
    const nextAssignee = options.assignee ?? (to === "claimed" ? options.by : item.assignee);
    const evidence = normalizeEvidenceRefs(options.evidence);
    const content: JsonValue = {
      itemId,
      from,
      to,
      by: actorJson(options.by),
      at,
      assignee: nextAssignee ? actorJson(nextAssignee) : null,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(evidence ? { evidence: evidence as unknown as JsonValue } : {}),
    };
    this.#commit(KIND_TRANSITION, [ref(itemId)], options.by, content, at);
    const recorded = this.#transitions[this.#transitions.length - 1] as StateTransition;
    // Reaching a terminal state releases any leases the item still holds — as
    // explicit release acts in the chain, so the audit trail stays complete
    // (rather than silently leaking a lease held by a finished item).
    if (TERMINAL_STATES.includes(to)) {
      for (const claim of [...this.#claims.values()]) {
        if (claim.itemId !== itemId) continue;
        const rat = this.#now();
        this.#commit(
          KIND_RELEASED,
          [ref(itemId)],
          options.by,
          { resource: claim.resource, itemId, at: rat, by: actorJson(options.by) },
          rat,
        );
      }
    }
    return recorded;
  }

  /** Claim a finite resource for an item (a lease). Fails if already held or if the item is terminal. */
  claim(resource: string, itemId: string, by: Actor): ResourceClaim {
    requireCallerActor(by);
    const item = this.#require(itemId);
    if (TERMINAL_STATES.includes(item.state)) {
      throw new WorkStateError(
        `cannot claim ${resource} for terminal item ${itemId} (${item.state})`,
      );
    }
    const held = this.#claims.get(resource);
    if (held) {
      throw new WorkStateError(
        `resource already claimed by ${held.itemId}: ${resource} (release it first)`,
      );
    }
    const at = this.#now();
    const content: JsonValue = { resource, itemId, at, by: actorJson(by) };
    this.#commit(KIND_CLAIMED, [ref(itemId)], by, content, at);
    return this.#claims.get(resource) as ResourceClaim;
  }

  /**
   * Release a resource lease. The releasing `itemId` must be the current holder
   * (no lease theft); fails if the resource is not claimed or held by another item.
   */
  release(resource: string, itemId: string, by: Actor): void {
    requireCallerActor(by);
    const held = this.#claims.get(resource);
    if (!held) throw new WorkStateError(`resource is not claimed: ${resource}`);
    if (held.itemId !== itemId) {
      throw new WorkStateError(
        `resource ${resource} is held by ${held.itemId}, not ${itemId} (cannot release another's lease)`,
      );
    }
    const at = this.#now();
    const content: JsonValue = { resource, itemId, at, by: actorJson(by) };
    this.#commit(KIND_RELEASED, [ref(itemId)], by, content, at);
  }

  /**
   * The eligibility view: `proposed` or `ready` items whose every `blocks`
   * dependency is resolved. Note a `proposed` item must be groomed to `ready`
   * before it can be claimed — for a directly pull-and-claim queue use
   * {@link claimable}.
   */
  ready(): WorkItem[] {
    return [...this.#items.values()].filter((item) => this.isEligible(item.id));
  }

  /**
   * The pull-and-claim queue: items an agent can claim *right now* — in the
   * `ready` state with every `blocks` dependency resolved. Unlike {@link ready},
   * this never returns un-groomed `proposed` items, so
   * `for (const w of g.claimable()) g.transition(w.id, "claimed", …)` is safe.
   */
  claimable(): WorkItem[] {
    return [...this.#items.values()].filter(
      (item) => item.state === "ready" && this.isEligible(item.id),
    );
  }

  /** Whether an item is eligible to be worked: not gated by an unresolved blocker. */
  isEligible(itemId: string): boolean {
    const item = this.#require(itemId);
    if (!ELIGIBLE_STATES.includes(item.state)) return false;
    return this.#deps
      .filter((d) => d.from === itemId && d.kind === "blocks")
      .every((d) => {
        const blocker = this.#items.get(d.to)?.state;
        return blocker !== undefined && UNBLOCKING_STATES.includes(blocker);
      });
  }

  /** The transition-provenance chain of a single item: its transitions in recorded order. */
  history(itemId: string): StateTransition[] {
    this.#require(itemId);
    return this.#transitions.filter((t) => t.itemId === itemId);
  }

  /** Get an item by id, or `undefined`. */
  get(itemId: string): WorkItem | undefined {
    return this.#items.get(itemId);
  }

  /** All items, insertion-ordered. */
  items(): WorkItem[] {
    return [...this.#items.values()];
  }

  /** All dependency edges. */
  dependencies(): readonly DependencyEdge[] {
    return this.#deps;
  }

  /** The full transition log, in audit order. */
  transitions(): readonly StateTransition[] {
    return this.#transitions;
  }

  /** Current resource leases. */
  claims(): ResourceClaim[] {
    return [...this.#claims.values()];
  }

  /** The current claimant of a resource, if any. */
  claimant(resource: string): ResourceClaim | undefined {
    return this.#claims.get(resource);
  }

  /** The tamper-evident audit chain committing every act. */
  auditChain(): readonly ChainLink[] {
    return this.#chain;
  }

  /**
   * A retained anchor `{ length, head }` for the current chain. Keep this
   * out-of-band after each append; passing it back to `verifyAuditTrail` /
   * `restore` (as `expectedLength` / `expectedHead`) makes tail truncation
   * detectable — the one integrity property a chain cannot self-attest.
   */
  anchor(): TrailAnchor {
    return { length: this.#chain.length, head: chainHead(this.#chain) };
  }

  /**
   * Export the full, independently-verifiable audit trail (Evidence + chain).
   * This is the complete state of the graph — persist it, ship it to an auditor,
   * or {@link WorkStateGraph.restore} it back into a graph.
   */
  exportAuditTrail(): AuditTrail {
    return { evidence: [...this.#evidence], chain: [...this.#chain] };
  }

  /**
   * Re-verify the graph's own audit trail as an external auditor would: chain
   * linkage (and HMAC in keyed mode), each Evidence's content integrity, the
   * chain↔evidence binding, and — crucially — that the history is *reachable*
   * under the state-machine rules (no illegal transition, duplicate item, or
   * stolen lease). A single altered, reordered, or unreachable act fails it.
   *
   * (An in-memory graph cannot be tail-truncated against itself, so no anchor is
   * needed here; anchors matter when verifying an *exported* trail from an
   * untrusted store — see {@link verifyAuditTrail}.)
   */
  verify(): ChainVerification {
    return checkAuditTrail(
      { evidence: this.#evidence, chain: this.#chain },
      this.#secret !== undefined ? { integritySecret: this.#secret } : {},
    );
  }

  /**
   * Rebuild a graph from an exported audit trail. The trail is fully verified
   * first (chain linkage + evidence integrity + binding + state-machine
   * reachability, plus any pinned `expectedLength` / `expectedHead` anchor); a
   * tampered, short, or unreachable trail throws rather than loading silently.
   * A trail that passes is one the public API could have produced — restoring it
   * yields a graph equivalent to the one that did.
   */
  static restore(
    trail: AuditTrail,
    options: WorkStateGraphOptions & { expectedLength?: number; expectedHead?: string } = {},
  ): WorkStateGraph {
    const graph = new WorkStateGraph(options);
    const check = checkAuditTrail(trail, {
      ...(options.integritySecret !== undefined
        ? { integritySecret: options.integritySecret }
        : {}),
      ...(options.expectedLength !== undefined ? { expectedLength: options.expectedLength } : {}),
      ...(options.expectedHead !== undefined ? { expectedHead: options.expectedHead } : {}),
    });
    if (!check.ok) {
      throw new WorkStateError(
        `audit trail failed verification at #${check.brokenAt}: ${check.reason}; refusing to restore`,
      );
    }
    for (let i = 0; i < trail.chain.length; i++) {
      const ev = trail.evidence[i] as Evidence;
      const link = trail.chain[i] as ChainLink;
      graph.#chain.push(link);
      graph.#evidence.push(ev);
      graph.#apply(ev, link.sequence);
    }
    return graph;
  }

  // --- internals -----------------------------------------------------------

  #require(itemId: string): WorkItem {
    const item = this.#items.get(itemId);
    if (!item) throw new WorkStateError(`unknown work item: ${itemId}`);
    return item;
  }

  /** True if `from` can reach `to` following `blocks` edges (cycle detection). */
  #reaches(from: string, to: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const cur = stack.pop() as string;
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const d of this.#deps) {
        if (d.kind === "blocks" && d.from === cur) stack.push(d.to);
      }
    }
    return false;
  }

  /** Mint Evidence for an act, commit it to the chain, and fold it into state. */
  #commit(kind: string, subject: readonly Ref[], by: Actor, content: JsonValue, at: string): void {
    // The injected clock must produce a timestamp the verifier will accept, or a
    // live graph could mint a trail that fails its own verify()/restore().
    if (!ISO_TIMESTAMP.test(at)) {
      throw new WorkStateError(`clock produced a non-ISO-8601 timestamp: ${at}`);
    }
    const ev = createEvidence(
      {
        kind,
        subject,
        actor: { type: by.kind, id: by.id },
        content,
        provenance: { source: "workstate", method: "event", at },
      },
      this.#secret !== undefined ? { integritySecret: this.#secret } : {},
    );
    const link = nextLink(this.#chain, ev.id, this.#secret);
    this.#chain.push(link);
    this.#evidence.push(ev);
    this.#apply(ev, link.sequence);
  }

  /** The reducer: mutate visible state from one Evidence act. Used live and on restore. */
  #apply(ev: Evidence, sequence: number): void {
    const c = asRecord(ev.content);
    switch (ev.kind) {
      case KIND_CREATED: {
        const itemId = asString(c["itemId"]);
        const at = asString(c["at"]);
        const evRefs = optEvidenceRefs(c["evidence"]);
        const item: WorkItem = {
          id: itemId,
          title: asString(c["title"]),
          state: "proposed",
          origin: asDecisionLink(c["origin"]),
          createdAt: at,
          updatedAt: at,
          evidence: evRefs ?? [],
        };
        this.#items.set(itemId, item);
        this.#transitions.push({
          itemId,
          from: null,
          to: "proposed",
          by: asActor(c["by"]),
          at,
          evidenceId: ev.id,
          sequence,
          ...(evRefs ? { evidence: evRefs } : {}),
        });
        return;
      }
      case KIND_TRANSITION: {
        const itemId = asString(c["itemId"]);
        const prev = this.#items.get(itemId);
        if (!prev) throw new WorkStateError(`transition for unknown item: ${itemId}`);
        const to = asString(c["to"]) as WorkState;
        const at = asString(c["at"]);
        const assignee = c["assignee"] === null ? undefined : asActor(c["assignee"]);
        const updated: WorkItem = assignee
          ? {
              id: prev.id,
              title: prev.title,
              state: to,
              origin: prev.origin,
              assignee,
              createdAt: prev.createdAt,
              updatedAt: at,
              evidence: prev.evidence,
            }
          : {
              id: prev.id,
              title: prev.title,
              state: to,
              origin: prev.origin,
              createdAt: prev.createdAt,
              updatedAt: at,
              evidence: prev.evidence,
            };
        this.#items.set(itemId, updated);
        const reason = c["reason"];
        const evRefs = optEvidenceRefs(c["evidence"]);
        this.#transitions.push({
          itemId,
          from: asString(c["from"]) as WorkState,
          to,
          by: asActor(c["by"]),
          at,
          evidenceId: ev.id,
          sequence,
          ...(typeof reason === "string" ? { reason } : {}),
          ...(evRefs ? { evidence: evRefs } : {}),
        });
        return;
      }
      case KIND_DEP: {
        this.#deps.push({
          from: asString(c["from"]),
          to: asString(c["to"]),
          kind: asString(c["kind"]) as DependencyEdge["kind"],
        });
        return;
      }
      case KIND_CLAIMED: {
        const resource = asString(c["resource"]);
        this.#claims.set(resource, {
          resource,
          itemId: asString(c["itemId"]),
          by: asActor(c["by"]),
          at: asString(c["at"]),
        });
        return;
      }
      case KIND_RELEASED: {
        this.#claims.delete(asString(c["resource"]));
        return;
      }
      default:
        throw new WorkStateError(`unknown evidence kind in audit trail: ${ev.kind}`);
    }
  }
}

/**
 * Verify an exported audit trail and return the first break (if any): the chain
 * links (linkage + optional HMAC), each Evidence's content integrity, the
 * binding between them (each link commits its Evidence's id, in order), and that
 * the history is *reachable* under the state-machine rules (so a validly-signed
 * but impossible history — an illegal transition, a duplicate item, a stolen
 * lease — is rejected, whether forged by an attacker or minted by a key-holder).
 * Pass a retained anchor via `expectedLength` / `expectedHead` to also catch
 * tail truncation. This is the auditor's check — a pure function of the trail.
 */
export function checkAuditTrail(
  trail: AuditTrail,
  options: VerifyTrailOptions = {},
): ChainVerification {
  if (trail.evidence.length !== trail.chain.length) {
    return {
      ok: false,
      brokenAt: Math.min(trail.evidence.length, trail.chain.length),
      reason: `evidence/chain length mismatch (${trail.evidence.length} vs ${trail.chain.length})`,
    };
  }
  const chainResult = verifyChain(trail.chain, {
    ...(options.integritySecret !== undefined ? { secret: options.integritySecret } : {}),
    ...(options.expectedLength !== undefined ? { expectedLength: options.expectedLength } : {}),
    ...(options.expectedHead !== undefined ? { expectedHead: options.expectedHead } : {}),
  });
  if (!chainResult.ok) return chainResult;
  for (let i = 0; i < trail.evidence.length; i++) {
    const ev = trail.evidence[i] as Evidence;
    const link = trail.chain[i] as ChainLink;
    if (link.sequence !== i) {
      return { ok: false, brokenAt: i, reason: `sequence out of order at ${i}` };
    }
    if (link.contentHash !== ev.id) {
      return {
        ok: false,
        brokenAt: i,
        reason: `chain↔evidence binding broken at ${i} (link commits a different evidence id)`,
      };
    }
    if (!verifyEvidence(ev, options.integritySecret)) {
      return { ok: false, brokenAt: i, reason: `evidence content integrity failed at ${i}` };
    }
  }
  // Cryptographic integrity attests the bytes; it does not attest that the
  // history is *reachable* under the API's rules. A validly-signed trail can
  // still encode an impossible history (an illegal transition, a duplicate
  // item, a stolen lease), which an attacker (unkeyed) or a key-holder (keyed)
  // could mint. Replay the acts through the same invariants the live write-path
  // enforces, so a "verified" trail also means "the API could have produced it".
  return validateReachable(trail);
}

/**
 * Replay a trail's acts through the same state-machine invariants the live
 * write-path enforces (item uniqueness, legal transitions, from-state
 * agreement, no cycles, terminal-claim, lease ownership), returning the first
 * act that could not have been produced by the public API. Pure — a simulation
 * over reconstructed state, using the same `LEGAL_TRANSITIONS` source of truth.
 */
function validateReachable(trail: AuditTrail): ChainVerification {
  const state = new Map<string, WorkState>();
  const deps: { from: string; to: string; kind: string }[] = [];
  const claims = new Map<string, string>();
  const hasAssignee = new Map<string, boolean>();
  // The write path drains an item's leases as auto-release acts immediately after
  // its terminal transition; `pending` enforces that contiguous run — same item,
  // same acting actor as the transition that triggered it.
  let pending: { itemId: string; remaining: number; byId: string } | null = null;
  const reachesBlocks = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const cur = stack.pop() as string;
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const d of deps) if (d.kind === "blocks" && d.from === cur) stack.push(d.to);
    }
    return false;
  };
  const bad = (i: number, reason: string): ChainVerification => ({
    ok: false,
    brokenAt: i,
    reason,
  });

  for (let i = 0; i < trail.evidence.length; i++) {
    const ev = trail.evidence[i] as Evidence;
    // While draining a terminal item's leases, only its auto-release acts may run.
    if (pending !== null && ev.kind !== KIND_RELEASED) {
      return bad(i, `expected auto-release for terminal item ${pending.itemId} at #${i}`);
    }
    // Strict-parse each act with the SAME helpers `#apply` uses, wrapped so any
    // shape the loader would throw on is a verification failure here first. This
    // guarantees "verified ⇒ restorable": the validator is a strict superset of
    // the reducer's structural requirements, never more lenient.
    try {
      const c = asRecord(ev.content);
      // Content must carry only the exact keys the write path emits for this kind,
      // so "verified ⇒ API-producible" holds for the content byte-shape too.
      const allowed = ALLOWED_CONTENT_KEYS[ev.kind];
      if (allowed && Object.keys(c).some((k) => !allowed.includes(k))) {
        return bad(i, `unexpected content field in ${ev.kind} at #${i}`);
      }
      switch (ev.kind) {
        case KIND_CREATED: {
          const id = asString(c["itemId"]);
          asString(c["title"]);
          requireProvenance(ev, asString(c["at"]));
          asDecisionLink(c["origin"]);
          optEvidenceRefs(c["evidence"]);
          // Creation is a system act; by/actor is the frozen system actor.
          const by = asActor(c["by"]);
          requireAttribution(ev, by);
          requireSystemActor(ev);
          if (by.source !== SYSTEM_ACTOR.source) {
            throw new WorkStateError("system act must carry the frozen system source");
          }
          requireSubject(ev, [id]);
          if (state.has(id)) return bad(i, `duplicate work item at #${i}: ${id}`);
          state.set(id, "proposed");
          hasAssignee.set(id, false);
          break;
        }
        case KIND_TRANSITION: {
          const id = asString(c["itemId"]);
          const from = asString(c["from"]);
          const to = asString(c["to"]);
          requireProvenance(ev, asString(c["at"]));
          if (c["reason"] !== undefined && typeof c["reason"] !== "string") {
            return bad(i, `transition reason must be a string at #${i}`);
          }
          const assigneeVal = c["assignee"];
          if (assigneeVal !== null) {
            asActor(assigneeVal); // shape check
          } else {
            // The public API has no path to clear an assignee back to null once
            // set, and a claim always sets one — so null here must be unreachable.
            if (to === "claimed") return bad(i, `claim must set an assignee at #${i}`);
            if (hasAssignee.get(id) === true) {
              return bad(i, `assignee cannot be cleared — unreachable at #${i}`);
            }
          }
          optEvidenceRefs(c["evidence"]);
          requireCallerActor(asActor(c["by"])); // callers, not the system principal
          requireAttribution(ev, asActor(c["by"]));
          requireSubject(ev, [id]);
          const cur = state.get(id);
          if (cur === undefined) return bad(i, `transition for unknown item at #${i}: ${id}`);
          if (from !== cur) {
            return bad(i, `from-state mismatch at #${i}: recorded ${from}, actual ${cur}`);
          }
          if (!LEGAL_TRANSITIONS[cur].includes(to as WorkState)) {
            return bad(i, `illegal transition at #${i}: ${cur} -> ${to}`);
          }
          // `blocks` gate: cannot be claimed while an open blocker gates it.
          if (
            to === "claimed" &&
            !deps
              .filter((d) => d.from === id && d.kind === "blocks")
              .every((d) => {
                const s = state.get(d.to);
                return s !== undefined && UNBLOCKING_STATES.includes(s);
              })
          ) {
            return bad(i, `claim of blocked item at #${i}: ${id}`);
          }
          state.set(id, to as WorkState);
          hasAssignee.set(id, assigneeVal !== null);
          // Entering a terminal state starts the auto-release run for its leases,
          // authored by the same actor as this transition.
          if (TERMINAL_STATES.includes(to as WorkState)) {
            const held = [...claims.values()].filter((hid) => hid === id).length;
            if (held > 0) pending = { itemId: id, remaining: held, byId: asActor(c["by"]).id };
          }
          break;
        }
        case KIND_DEP: {
          const from = asString(c["from"]);
          const to = asString(c["to"]);
          const kind = asString(c["kind"]);
          requireProvenance(ev, asString(c["at"]));
          // Dependency acts carry no `by`; the writer stamps the system actor.
          requireSystemActor(ev);
          requireSubject(ev, [from, to]);
          if (kind !== "blocks" && kind !== "relates")
            return bad(i, `bad dependency kind at #${i}`);
          if (from === to) return bad(i, `self-dependency at #${i}: ${from}`);
          const fromState = state.get(from);
          if (fromState === undefined || !state.has(to)) {
            return bad(i, `dependency on unknown item at #${i}`);
          }
          if (kind === "blocks" && !BLOCKABLE_STATES.includes(fromState)) {
            return bad(i, `blocking dependency added to already-started item at #${i}: ${from}`);
          }
          if (deps.some((d) => d.from === from && d.to === to && d.kind === kind)) {
            return bad(i, `duplicate dependency at #${i}`);
          }
          if (kind === "blocks" && reachesBlocks(to, from)) {
            return bad(i, `cyclic dependency at #${i}`);
          }
          deps.push({ from, to, kind });
          break;
        }
        case KIND_CLAIMED: {
          const resource = asString(c["resource"]);
          const id = asString(c["itemId"]);
          requireProvenance(ev, asString(c["at"]));
          requireCallerActor(asActor(c["by"]));
          requireAttribution(ev, asActor(c["by"]));
          requireSubject(ev, [id]);
          const cur = state.get(id);
          if (cur === undefined) return bad(i, `claim for unknown item at #${i}: ${id}`);
          if (TERMINAL_STATES.includes(cur)) return bad(i, `claim for terminal item at #${i}`);
          if (claims.has(resource)) return bad(i, `resource already claimed at #${i}: ${resource}`);
          claims.set(resource, id);
          break;
        }
        case KIND_RELEASED: {
          const resource = asString(c["resource"]);
          const id = asString(c["itemId"]);
          requireProvenance(ev, asString(c["at"]));
          requireCallerActor(asActor(c["by"]));
          requireAttribution(ev, asActor(c["by"]));
          requireSubject(ev, [id]);
          const holder = claims.get(resource);
          if (holder === undefined) return bad(i, `release of unclaimed resource at #${i}`);
          if (holder !== id) return bad(i, `release by non-holder at #${i}: ${resource}`);
          const holderState = state.get(holder);
          const holderTerminal = holderState !== undefined && TERMINAL_STATES.includes(holderState);
          if (pending !== null) {
            // Inside an auto-release run: only leases of the terminal item, in
            // order, authored by the actor that triggered the terminal transition.
            if (holder !== pending.itemId) {
              return bad(i, `expected auto-release for ${pending.itemId} at #${i}`);
            }
            if (asActor(c["by"]).id !== pending.byId) {
              return bad(i, `auto-release actor must match the terminal transition at #${i}`);
            }
            pending.remaining -= 1;
            if (pending.remaining <= 0) pending = null;
          } else if (holderTerminal) {
            // A terminal holder's lease is only releasable via the auto-release run.
            return bad(i, `release by terminal item ${holder} outside auto-release at #${i}`);
          }
          claims.delete(resource);
          break;
        }
        default:
          return bad(i, `unknown act kind at #${i}: ${ev.kind}`);
      }
      // NB: timestamps are intentionally NOT checked for monotonicity. Wall-clock
      // time is not monotonic (NTP steps, VM resync, leap seconds), so enforcing
      // it would reject honestly-produced trails. The authoritative order is the
      // chain SEQUENCE (always 0,1,2,…); `content.at` is self-asserted metadata.
    } catch (err) {
      return bad(i, err instanceof Error ? `${err.message} at #${i}` : `malformed act at #${i}`);
    }
  }
  // A terminal item's auto-release run must have completed before the trail ends.
  if (pending !== null) {
    return bad(
      Math.max(0, trail.chain.length - 1),
      `incomplete auto-release run for terminal item ${pending.itemId}`,
    );
  }
  // Post-condition: no lease may outlive its holder reaching a terminal state —
  // the write path auto-releases on terminal transition, so a trail where a
  // terminal item still holds a resource is not one the API could have produced.
  for (const [resource, holderId] of claims) {
    const s = state.get(holderId);
    if (s !== undefined && TERMINAL_STATES.includes(s)) {
      return bad(
        Math.max(0, trail.chain.length - 1),
        `lease on ${resource} outlived terminal item ${holderId} (missing auto-release)`,
      );
    }
  }
  return { ok: true };
}

/** The two attribution surfaces must agree: Evidence.actor names exactly content.by. */
function requireAttribution(ev: Evidence, by: Actor): void {
  if (ev.actor === undefined || ev.actor.id !== by.id || ev.actor.type !== by.kind) {
    throw new WorkStateError("attribution mismatch (evidence actor disagrees with content.by)");
  }
}

/** Acts the writer stamps as system-authored (creation, dependency) must be exactly that. */
function requireSystemActor(ev: Evidence): void {
  if (ev.actor === undefined || ev.actor.id !== "system" || ev.actor.type !== "system") {
    throw new WorkStateError("act must be authored by the system actor");
  }
}

/** The Evidence subject must be exactly the work items the act is about (no ghost refs). */
function requireSubject(ev: Evidence, ids: readonly string[]): void {
  if (ev.subject.length !== ids.length) {
    throw new WorkStateError("subject cardinality mismatch");
  }
  for (const id of ids) {
    if (!ev.subject.some((r) => r.type === "workitem" && r.id === id)) {
      throw new WorkStateError(`subject must reference workitem ${id}`);
    }
  }
  for (const r of ev.subject) {
    if (r.type !== "workitem" || !ids.includes(r.id)) {
      throw new WorkStateError("unexpected subject ref");
    }
  }
}

/**
 * RFC 3339 / ISO-8601 timestamp. Fractional seconds are unbounded (`\d+`) because
 * both standards permit arbitrary precision and injected clocks may emit micro-
 * or nano-second digits — the writer validates against this same pattern, so a
 * timestamp that mints will always verify (no write/read asymmetry).
 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Provenance must be exactly what the write path stamps: `{source: "workstate",
 * method: "event"}` with a well-formed `at` equal to `content.at`. This keeps a
 * key-holder from laundering a hand-minted act as connector-originated (e.g.
 * `source: "github"`), which downstream consumers trust to attribute origin.
 */
function requireProvenance(ev: Evidence, at: string): void {
  if (ev.provenance.source !== "workstate" || ev.provenance.method !== "event") {
    throw new WorkStateError("provenance must be {source: workstate, method: event}");
  }
  if (!ISO_TIMESTAMP.test(at)) {
    throw new WorkStateError("content.at is not an ISO-8601 timestamp");
  }
  if (ev.provenance.at !== at) {
    throw new WorkStateError("content.at disagrees with provenance.at");
  }
}

/**
 * Boolean form of {@link checkAuditTrail}: `true` only if chain, evidence, and
 * binding all hold (and any pinned anchor matches). Verifying a keyed trail
 * requires supplying the same `integritySecret` — a keyed trail fails a
 * secret-less check (fail-closed, so a downgrade to unkeyed cannot pass).
 */
export function verifyAuditTrail(trail: AuditTrail, options: VerifyTrailOptions = {}): boolean {
  return checkAuditTrail(trail, options).ok;
}

// --- small JSON helpers (the writer owns the shapes; readers stay defensive) ---

function ref(id: string): Ref {
  return { type: "workitem", id };
}

function actorJson(a: Actor): JsonValue {
  return {
    id: a.id,
    kind: a.kind,
    ...(a.source !== undefined ? { source: a.source } : {}),
    ...(a.displayName !== undefined ? { displayName: a.displayName } : {}),
  };
}

/** Build an independent, JSON-safe snapshot of an origin (no caller aliasing). */
function decisionLinkJson(o: DecisionLink): JsonValue {
  return {
    originType: o.originType,
    ...(o.ref !== undefined ? { ref: { type: o.ref.type, id: o.ref.id } } : {}),
    ...(o.note !== undefined ? { note: o.note } : {}),
  };
}

/** Normalize caller-supplied evidence refs into a dense, validated, independent array. */
function normalizeEvidenceRefs(
  v: readonly EvidenceRef[] | undefined,
): readonly EvidenceRef[] | undefined {
  if (v === undefined) return undefined;
  const out: EvidenceRef[] = [];
  for (const e of Array.from(v)) {
    if (e === undefined || e === null || typeof e !== "object") {
      throw new WorkStateError("invalid EvidenceRef (expected { evidenceId, kind })");
    }
    out.push({ evidenceId: asString(e.evidenceId), kind: asString(e.kind) });
  }
  return out.length > 0 ? out : undefined;
}

function asRecord(v: JsonValue): Record<string, JsonValue> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new WorkStateError("malformed evidence content: expected an object");
  }
  return v as Record<string, JsonValue>;
}

function asString(v: JsonValue | undefined): string {
  if (typeof v !== "string")
    throw new WorkStateError("malformed evidence content: expected string");
  return v;
}

function asActor(v: JsonValue | undefined): Actor {
  const r = asRecord(v as JsonValue);
  const kind = asString(r["kind"]);
  if (kind !== "human" && kind !== "agent" && kind !== "system") {
    throw new WorkStateError(`unknown actor kind: ${kind}`);
  }
  const source = r["source"];
  const displayName = r["displayName"];
  return {
    id: asString(r["id"]),
    kind,
    ...(typeof source === "string" ? { source } : {}),
    ...(typeof displayName === "string" ? { displayName } : {}),
  };
}

/** Validate + rebuild an origin from content (independent object; rejects garbage). */
function asDecisionLink(v: JsonValue | undefined): DecisionLink {
  const r = asRecord(v as JsonValue);
  const refv = r["ref"];
  const note = r["note"];
  const ref =
    refv !== undefined && typeof refv === "object" && refv !== null && !Array.isArray(refv)
      ? {
          type: asString((refv as Record<string, JsonValue>)["type"]),
          id: asString((refv as Record<string, JsonValue>)["id"]),
        }
      : undefined;
  return {
    originType: asString(r["originType"]) as DecisionLink["originType"],
    ...(ref ? { ref } : {}),
    ...(typeof note === "string" ? { note } : {}),
  };
}

/** Validate + rebuild evidence refs from content (independent, dense array). */
function optEvidenceRefs(v: JsonValue | undefined): readonly EvidenceRef[] | undefined {
  if (v === undefined || !Array.isArray(v) || v.length === 0) return undefined;
  const out: EvidenceRef[] = [];
  for (const e of v) {
    const r = asRecord(e);
    out.push({ evidenceId: asString(r["evidenceId"]), kind: asString(r["kind"]) });
  }
  return out;
}

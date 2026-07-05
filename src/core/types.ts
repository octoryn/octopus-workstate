/**
 * Core contracts for octopus-workstate.
 *
 * A {@link WorkItem} is NOT a to-do. It is a governed node whose *state* is a
 * traceable provenance chain: it came from somewhere ({@link DecisionLink}), it
 * is owned by someone ({@link Actor}), it depends on other work
 * ({@link DependencyEdge}), and every move it makes is a
 * {@link StateTransition} recorded as verifiable Evidence and appended to a
 * tamper-evident audit chain.
 *
 * This package owns the *work object over time* — the question no other Octopus
 * repo answers: "what work exists, where it came from, who owns it, what state
 * is it in, and what is the evidence?" It consumes `octopus-evidence` for the
 * cryptographic spine; it never reinvents hashing or chains.
 *
 *   observation/decision → WorkItem → transitions (evidence chain) → done + proof
 */
import type { Ref } from "octopus-evidence";

/**
 * The lifecycle a work item moves through. Every move between these is an
 * evidence-chained {@link StateTransition}; only legal moves are permitted (see
 * `LEGAL_TRANSITIONS`).
 */
export type WorkState =
  "proposed" | "ready" | "claimed" | "in_progress" | "blocked" | "done" | "failed" | "cancelled";

/** The states from which no further transition is possible. */
export type TerminalState = "done" | "cancelled";

/**
 * Who or what acts on work — a human or an agent. Deliberately shaped to accept
 * an `octopus-runtime` `Principal` (id + source) without a hard dependency on
 * runtime: an authenticated Principal can be passed straight in as the actor.
 */
export interface Actor {
  readonly id: string;
  readonly kind: "human" | "agent" | "system";
  /** Where the identity came from, e.g. `"oidc"`, `"local"`, `"agent-runtime"`. */
  readonly source?: string;
  readonly displayName?: string;
}

/**
 * Where a work item came from — its **work-origin**: the literal, causal link to
 * the observation, decision, or parent item that spawned it (the root of the
 * "来时的路", the path it came by). A WorkItem without an origin is just a to-do;
 * with one, it is accountable. (This origin `ref` is the only place "causal"
 * means work-item lineage — it is not a claim about *knowledge*, which is
 * Experience's domain.)
 */
export interface DecisionLink {
  /** What kind of thing spawned this work. */
  readonly originType: "observation" | "decision" | "dependency" | "manual";
  /**
   * A reference to the originating atom — an `octopus-observe` Observation id, a
   * runtime decision Evidence id, a parent WorkItem id, etc.
   */
  readonly ref?: Ref;
  /** Free-text rationale when there is no structured ref. */
  readonly note?: string;
}

/** A pointer to a piece of evidence supporting a work item or a transition. */
export interface EvidenceRef {
  readonly evidenceId: string;
  readonly kind: string;
}

/** A directed dependency between two work items. */
export interface DependencyEdge {
  /** The dependent item (the one that must wait). */
  readonly from: string;
  /** The dependency (the one that must be satisfied first). */
  readonly to: string;
  /**
   * `"blocks"` — `from` cannot be claimed until `to` is *resolved*: `done`, or
   * `cancelled` (a prerequisite that will never happen stops gating, rather than
   * deadlocking the dependent forever — see {@link UNBLOCKING_STATES}).
   * `"relates"` — a soft link that does not gate readiness.
   */
  readonly kind: "blocks" | "relates";
}

/** A lease-style claim on a finite resource by a work item. */
export interface ResourceClaim {
  readonly resource: string;
  readonly itemId: string;
  /** The actor that took the lease (recorded for audit and release authorization). */
  readonly by: Actor;
  readonly at: string;
}

/**
 * One recorded move of a work item from one state to another. Every transition
 * is minted as an `octopus-evidence` Evidence (`evidenceId`) and committed as a
 * link in the graph's audit chain (`sequence`). This is the atom that makes a
 * task a provenance chain rather than a status flag.
 */
export interface StateTransition {
  readonly itemId: string;
  /** The state before the move; `null` for the creation transition. */
  readonly from: WorkState | null;
  readonly to: WorkState;
  readonly by: Actor;
  readonly at: string;
  readonly reason?: string;
  /** Evidence cited as support for this particular move. */
  readonly evidence?: readonly EvidenceRef[];
  /** The Evidence id this transition was recorded as (the chain's content hash). */
  readonly evidenceId: string;
  /** 0-based position of this transition in the graph's audit chain. */
  readonly sequence: number;
}

/** The governed unit of work: a node whose state is a verifiable provenance chain. */
export interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly state: WorkState;
  readonly origin: DecisionLink;
  readonly assignee?: Actor;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Evidence attached to the item itself (as opposed to a single transition). */
  readonly evidence: readonly EvidenceRef[];
}

/**
 * The legal state machine. A move is permitted only if `to` is listed under the
 * item's current state. Creation is a special move `null → "proposed"`.
 */
export const LEGAL_TRANSITIONS: Readonly<Record<WorkState, readonly WorkState[]>> = {
  proposed: ["ready", "cancelled"],
  ready: ["claimed", "blocked", "cancelled"],
  claimed: ["in_progress", "ready", "cancelled"],
  in_progress: ["done", "failed", "blocked", "cancelled"],
  blocked: ["ready", "cancelled"],
  failed: ["ready", "cancelled"],
  done: [],
  cancelled: [],
};

/** The states an item may occupy while still eligible to enter the ready queue. */
export const ELIGIBLE_STATES: readonly WorkState[] = ["proposed", "ready"];

/** Terminal states — no further transition is possible from these. */
export const TERMINAL_STATES: readonly WorkState[] = ["done", "cancelled"];

/**
 * States in which a `blocks` dependency may still be *added* to an item: it has
 * not yet been claimed and is not finished. You cannot retroactively block work
 * that is already in flight or done — the claim-time gate would be bypassed.
 */
export const BLOCKABLE_STATES: readonly WorkState[] = ["proposed", "ready", "blocked"];

/**
 * The states of a `blocks` dependency that no longer gate the dependent: `done`
 * (the prerequisite succeeded) or `cancelled` (the prerequisite will never
 * happen, so waiting on it forever is worse than proceeding). A `failed` blocker
 * still gates — it can be retried back to `ready`.
 */
export const UNBLOCKING_STATES: readonly WorkState[] = ["done", "cancelled"];

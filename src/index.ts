/**
 * octopus-workstate — the governed state layer where every task is a verifiable
 * state-provenance chain, not a to-do.
 *
 * Part of Octopus Core. Where other repos answer "collect it" (Scout),
 * "observe it" (Observe), "should it run?" (Runtime), or "reproduce it"
 * (Replay), Workstate answers the one question none of them own: *what work
 * exists, where it came from, who owns it, what state is it in, and what is the
 * evidence?* (The *knowledge* "why" — what was concluded and why it's trusted —
 * is Experience's job, not Workstate's.)
 *
 *   Mission: make every task a verifiable provenance chain.
 */
export type {
  Actor,
  DecisionLink,
  DependencyEdge,
  EvidenceRef,
  ResourceClaim,
  StateTransition,
  TerminalState,
  WorkItem,
  WorkState,
} from "./core/types.js";
export {
  ELIGIBLE_STATES,
  LEGAL_TRANSITIONS,
  TERMINAL_STATES,
  UNBLOCKING_STATES,
} from "./core/types.js";

export {
  checkAuditTrail,
  verifyAuditTrail,
  WorkStateError,
  WorkStateGraph,
  type AddItemInput,
  type AuditTrail,
  type TrailAnchor,
  type TransitionOptions,
  type VerifyTrailOptions,
  type WorkStateGraphOptions,
} from "./graph/workstate.js";

export { loadJsonl, parseAuditTrail, saveJsonl, serializeAuditTrail } from "./storage/jsonl.js";

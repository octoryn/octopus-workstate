/**
 * JSONL persistence for a work-state audit trail.
 *
 * The on-disk format is the audit trail and nothing else: one JSON object per
 * line, each `{ evidence, link }` for one committed act, in chain order. Because
 * the file *is* the tamper-evident chain (not a mutable table), it is naturally
 * append-only and diffs cleanly under git — a new act is a new final line, so a
 * pull request shows exactly which work moved state and why it moved.
 *
 * Loading verifies the chain before returning a graph, so an edited or
 * reordered file is rejected rather than silently trusted. Tail *truncation*
 * (dropping the most recent lines) leaves an internally-valid shorter chain — an
 * intrinsic hash-chain property — so it is caught only when the caller pins a
 * retained anchor via `restore`'s `expectedLength` / `expectedHead`.
 */
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import type { ChainLink, Evidence } from "octopus-evidence";
import {
  WorkStateError,
  WorkStateGraph,
  type AuditTrail,
  type WorkStateGraphOptions,
} from "../graph/workstate.js";

interface JsonlRecord {
  readonly evidence: Evidence;
  readonly link: ChainLink;
}

/** Serialize an audit trail to JSONL text (one `{evidence, link}` per line). */
export function serializeAuditTrail(trail: AuditTrail): string {
  if (trail.evidence.length !== trail.chain.length) {
    throw new WorkStateError("cannot serialize: evidence and chain lengths differ");
  }
  const lines: string[] = [];
  for (let i = 0; i < trail.chain.length; i++) {
    const record: JsonlRecord = {
      evidence: trail.evidence[i] as Evidence,
      link: trail.chain[i] as ChainLink,
    };
    lines.push(JSON.stringify(record));
  }
  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}

/** Parse JSONL text back into an audit trail (unverified — the caller verifies). */
export function parseAuditTrail(text: string): AuditTrail {
  const evidence: Evidence[] = [];
  const chain: ChainLink[] = [];
  // Tolerate a UTF-8 BOM and any line-ending convention (LF / CRLF / CR).
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = body.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new WorkStateError(`malformed JSONL at line ${i + 1}`);
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      throw new WorkStateError(`malformed JSONL at line ${i + 1} (not a record object)`);
    }
    const { evidence: ev, link } = record as Partial<JsonlRecord>;
    if (typeof ev !== "object" || ev === null || typeof link !== "object" || link === null) {
      throw new WorkStateError(`incomplete record at line ${i + 1} (need evidence + link objects)`);
    }
    evidence.push(ev);
    chain.push(link);
  }
  return { evidence, chain };
}

/**
 * Write a graph's audit trail to a JSONL file atomically and durably: the store
 * *is* the only copy of the tamper-evident chain, so a torn write would corrupt
 * all history, not just the newest act. Write to a temp sibling, fsync, then
 * rename (atomic on POSIX same-filesystem) — the file is always either the whole
 * old chain or the whole new one.
 */
export function saveJsonl(graph: WorkStateGraph, path: string): void {
  const data = serializeAuditTrail(graph.exportAuditTrail());
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, data, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Load a graph from a JSONL file. The chain is verified during
 * {@link WorkStateGraph.restore}; an edited/reordered file throws. Pass a
 * retained `expectedLength` / `expectedHead` anchor to also reject a truncated
 * file.
 */
export function loadJsonl(
  path: string,
  options: WorkStateGraphOptions & { expectedLength?: number; expectedHead?: string } = {},
): WorkStateGraph {
  const text = readFileSync(path, "utf8");
  return WorkStateGraph.restore(parseAuditTrail(text), options);
}

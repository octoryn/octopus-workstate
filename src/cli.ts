#!/usr/bin/env node
/**
 * octopus-workstate CLI — an agent-friendly interface (no third-party deps) over
 * a JSONL-backed work-state graph.
 *
 * The store is a single JSONL file (default `.workstate/state.jsonl`) that IS
 * the tamper-evident audit chain. Every mutating command appends acts and
 * rewrites the file; `--json` makes any command emit machine-readable output for
 * an agent to consume. Integrity keying is picked up from `WORKSTATE_SECRET`.
 *
 *   workstate add WORK-1 "Review flagged draft" --note "from obs-4821"
 *   workstate ready --json
 *   workstate transition WORK-1 ready --by alice
 *   workstate verify
 *
 * Titles or values that start with `--` must follow a `--` end-of-flags marker:
 *   workstate add WORK-2 -- "--weird title with dashes"
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { flagStr, parseArgs } from "./cli-args.js";
import {
  checkAuditTrail,
  WorkStateError,
  WorkStateGraph,
  type Actor,
  type DecisionLink,
  type VerifyTrailOptions,
  type WorkState,
} from "./index.js";
import { loadJsonl, parseAuditTrail, saveJsonl } from "./storage/jsonl.js";

const ORIGIN_TYPES: readonly string[] = ["observation", "decision", "dependency", "manual"];

const USAGE = `octopus-workstate — governed work-state graph

Usage:
  workstate add <id> <title...> [--origin <type>] [--ref-type <t> --ref-id <id>] [--note <why>]
  workstate link <from> <to> [--kind blocks|relates]
  workstate transition <id> <state> --by <actor> [--by-kind human|agent] [--reason <r>]
  workstate ready
  workstate list
  workstate show <id>
  workstate history <id>
  workstate claim <resource> <id> --by <actor>
  workstate release <resource> <id> --by <actor>
  workstate anchor
  workstate verify [--expect-length <n>] [--expect-head <hash>]
  workstate init

Global flags (must appear BEFORE any -- end-of-flags marker):
  --file <path>   store file (default .workstate/state.jsonl)
  --json          machine-readable output
  --              end of flags (values after it may start with dashes)
Env:
  WORKSTATE_SECRET   HMAC-key the audit chain (must match the store)
`;

function main(argv: readonly string[]): number {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  const json = flags["json"] === true;
  const fileArg = flagStr(flags, "file");
  if (fileArg !== undefined && fileArg.trim() === "") {
    throw new WorkStateError("--file requires a non-empty path");
  }
  const file = fileArg ?? ".workstate/state.jsonl";
  const secret = process.env["WORKSTATE_SECRET"];
  const options = secret !== undefined ? { integritySecret: secret } : {};

  const emit = (human: string, data: unknown): void => {
    process.stdout.write(json ? JSON.stringify(data, null, 2) + "\n" : human + "\n");
  };

  const open = (): WorkStateGraph =>
    existsSync(file) ? loadJsonl(file, options) : new WorkStateGraph(options);

  const persist = (graph: WorkStateGraph): void => {
    mkdirSync(dirname(file), { recursive: true });
    saveJsonl(graph, file);
  };

  const actorFrom = (): Actor => {
    const id = flagStr(flags, "by");
    if (id === undefined || id.trim() === "") {
      throw new WorkStateError("--by <actor> is required (non-empty)");
    }
    const kind = flagStr(flags, "by-kind") ?? "human";
    // Callers act as human or agent; "system" is reserved for the writer itself.
    if (kind !== "human" && kind !== "agent") {
      throw new WorkStateError(`--by-kind must be human or agent (got "${kind}")`);
    }
    return { id, kind };
  };

  if (cmd === undefined || cmd === "help" || flags["help"] === true) {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (cmd) {
    case "init": {
      if (existsSync(file)) {
        emit(`store already exists: ${file}`, { file, created: false });
        return 0;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "", "utf8");
      emit(`initialized empty store: ${file}`, { file, created: true });
      return 0;
    }

    case "add": {
      const id = positionals[1];
      const title = positionals.slice(2).join(" ");
      if (id === undefined || id.trim() === "" || title.trim() === "") {
        throw new WorkStateError("usage: add <id> <title...> (id and title must be non-empty)");
      }
      const graph = open();
      const note = flagStr(flags, "note");
      const originType = flagStr(flags, "origin") ?? "manual";
      if (!ORIGIN_TYPES.includes(originType)) {
        throw new WorkStateError(
          `--origin must be one of ${ORIGIN_TYPES.join(", ")} (got "${originType}")`,
        );
      }
      // A structured work-origin link (the differentiator vs a free-text note):
      // --ref-type + --ref-id point back at the observation/decision it came from.
      const refType = flagStr(flags, "ref-type");
      const refId = flagStr(flags, "ref-id");
      if ((refType === undefined) !== (refId === undefined)) {
        throw new WorkStateError("--ref-type and --ref-id must be given together");
      }
      const origin: DecisionLink = {
        originType: originType as DecisionLink["originType"],
        ...(refType !== undefined && refId !== undefined
          ? { ref: { type: refType, id: refId } }
          : {}),
        ...(note !== undefined ? { note } : {}),
      };
      const item = graph.add({ id, title, origin });
      persist(graph);
      emit(`added ${item.id} [${item.state}]`, item);
      return 0;
    }

    case "link": {
      const from = positionals[1];
      const to = positionals[2];
      if (from === undefined || to === undefined) {
        throw new WorkStateError("usage: link <from> <to>");
      }
      const kind = flagStr(flags, "kind") ?? "blocks";
      if (kind !== "blocks" && kind !== "relates") {
        throw new WorkStateError(`--kind must be blocks or relates (got "${kind}")`);
      }
      const graph = open();
      const edge = graph.link(from, to, kind);
      persist(graph);
      emit(`linked ${from} -${kind}-> ${to}`, edge);
      return 0;
    }

    case "transition": {
      const id = positionals[1];
      const to = positionals[2] as WorkState | undefined;
      if (id === undefined || to === undefined) {
        throw new WorkStateError("usage: transition <id> <state> --by <actor>");
      }
      const graph = open();
      const reason = flagStr(flags, "reason");
      const t = graph.transition(id, to, {
        by: actorFrom(),
        ...(reason !== undefined ? { reason } : {}),
      });
      persist(graph);
      emit(`${id}: ${t.from ?? "*"} -> ${t.to} (#${t.sequence})`, t);
      return 0;
    }

    case "ready": {
      const items = open().ready();
      emit(
        items.map((i) => `${i.id}\t[${i.state}]\t${i.title}`).join("\n") || "(none ready)",
        items,
      );
      return 0;
    }

    case "list": {
      const items = open().items();
      emit(items.map((i) => `${i.id}\t[${i.state}]\t${i.title}`).join("\n") || "(empty)", items);
      return 0;
    }

    case "show": {
      const id = positionals[1];
      if (id === undefined) throw new WorkStateError("usage: show <id>");
      const item = open().get(id);
      if (!item) throw new WorkStateError(`unknown work item: ${id}`);
      emit(
        `${item.id} [${item.state}] ${item.title}\n  origin: ${item.origin.originType}` +
          `${item.origin.note ? ` (${item.origin.note})` : ""}` +
          `${item.assignee ? `\n  assignee: ${item.assignee.id}` : ""}`,
        item,
      );
      return 0;
    }

    case "history": {
      const id = positionals[1];
      if (id === undefined) throw new WorkStateError("usage: history <id>");
      const hist = open().history(id);
      emit(
        hist.map((t) => `#${t.sequence} ${t.from ?? "*"} -> ${t.to} by ${t.by.id}`).join("\n") ||
          "(no history)",
        hist,
      );
      return 0;
    }

    case "claim": {
      const resource = positionals[1];
      const id = positionals[2];
      if (resource === undefined || id === undefined) {
        throw new WorkStateError("usage: claim <resource> <id> --by <actor>");
      }
      const graph = open();
      const claim = graph.claim(resource, id, actorFrom());
      persist(graph);
      emit(`${id} claimed ${resource}`, claim);
      return 0;
    }

    case "release": {
      const resource = positionals[1];
      const id = positionals[2];
      if (resource === undefined || id === undefined) {
        throw new WorkStateError("usage: release <resource> <id> --by <actor>");
      }
      const graph = open();
      graph.release(resource, id, actorFrom());
      persist(graph);
      emit(`released ${resource}`, { resource, itemId: id, released: true });
      return 0;
    }

    case "anchor": {
      // Emit the current retained anchor so it can be pinned later with
      // `verify --expect-length <n> --expect-head <hash>` to detect truncation.
      const a = open().anchor();
      emit(`length=${a.length}\thead=${a.head}`, a);
      return 0;
    }

    case "verify": {
      // Verify the trail directly (do not restore — a tampered/corrupt file must
      // be reported cleanly, not throw). This is the auditor's check over the raw
      // file. Pin a retained anchor with --expect-length / --expect-head to also
      // detect tail truncation (which a self-contained chain cannot reveal).
      if (!existsSync(file)) {
        emit("no store to verify", { ok: true, empty: true });
        return 0;
      }
      const expectLen = flagStr(flags, "expect-length");
      const expectHead = flagStr(flags, "expect-head");
      if (expectHead !== undefined && expectHead.trim() === "") {
        throw new WorkStateError("--expect-head requires a non-empty hash");
      }
      let expectedLength: number | undefined;
      if (expectLen !== undefined) {
        // Strict canonical form only — reject "", " 3 ", "1e2", "0x2", "-1", "03".
        if (!/^(0|[1-9]\d*)$/.test(expectLen) || !Number.isSafeInteger(Number(expectLen))) {
          throw new WorkStateError(
            `--expect-length must be a safe non-negative integer (got "${expectLen}")`,
          );
        }
        expectedLength = Number(expectLen);
      }
      const verifyOpts: VerifyTrailOptions = {
        ...options,
        ...(expectedLength !== undefined ? { expectedLength } : {}),
        ...(expectHead !== undefined ? { expectedHead: expectHead } : {}),
      };
      let result;
      try {
        const trail = parseAuditTrail(readFileSync(file, "utf8"));
        result = checkAuditTrail(trail, verifyOpts);
      } catch (err) {
        // A malformed/corrupt store is a verification failure, not a crash.
        const reason = err instanceof Error ? err.message : String(err);
        emit(`TAMPER: store is corrupt or unreadable (${reason})`, { ok: false, reason });
        return 1;
      }
      emit(
        result.ok ? "audit trail OK" : `TAMPER at #${result.brokenAt}: ${result.reason}`,
        result,
      );
      return result.ok ? 0 : 1;
    }

    default:
      process.stderr.write(`unknown command: ${cmd}\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`error: ${message}\n`);
  process.exit(2);
}

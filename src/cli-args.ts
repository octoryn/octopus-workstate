/**
 * Pure argument parser for the CLI — extracted so it can be unit-tested without
 * executing the command dispatcher.
 *
 * Flags that take a value are known up front (`VALUE_FLAGS`); a value flag with
 * no value is an error rather than a silent boolean. Everything else that starts
 * with `--` must be a known boolean switch, else it is rejected — so a title or
 * value that legitimately starts with `--` cannot be silently swallowed. Use the
 * `--` end-of-flags marker to pass such values positionally.
 */
export class ArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgError";
  }
}

export interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean>;
}

/** Flags that consume the following token as their value. */
export const VALUE_FLAGS = new Set([
  "file",
  "note",
  "origin",
  "ref-type",
  "ref-id",
  "by",
  "by-kind",
  "reason",
  "kind",
  "expect-length",
  "expect-head",
]);

/** Boolean switches (no value). */
export const BOOL_FLAGS = new Set(["json", "help"]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("--")) {
      const key = a.slice(2);
      if (VALUE_FLAGS.has(key)) {
        const next = argv[i + 1];
        // Any `--`-prefixed token (including the `--` end-of-flags marker) is not
        // a value — reject rather than silently consuming it.
        if (next === undefined || next.startsWith("--")) {
          throw new ArgError(`flag --${key} requires a value`);
        }
        flags[key] = next;
        i++;
      } else if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        throw new ArgError(`unknown flag: --${key} (use -- before a value containing dashes)`);
      }
    } else if (!endOfFlags && a.length > 1 && a.startsWith("-")) {
      // A single-dash token (typo'd flag like `-file`, or `-1`) must not be
      // silently swallowed as positional text — reject it like an unknown flag.
      throw new ArgError(`unknown flag: ${a} (use -- before a value starting with a dash)`);
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

export function flagStr(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

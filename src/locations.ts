import type { StaleDetail } from "./events.ts";
import { isRowKey, type RowLocation } from "./row-order.ts";

/** What a source is asked when rows are looked up by their ids. */
export interface LocateRequest {
  /** The ids of the rows: at least one, and each once. */
  readonly keys: readonly string[];
  /** Aborts when nobody waits for the answer any more. */
  readonly signal: AbortSignal;
  /** The id of the list that asks, when it has one: to tell its answer from another list's. */
  readonly hostId?: string;
}

/** Where rows are in the order that `version` names, of a list of `count` rows. */
export interface Locations {
  /** The number of all rows in the list. */
  readonly count: number;
  /** Names the order that the positions are of. Never empty. */
  readonly version: string;
  /** One entry for each key that was asked for, in any order: where it is, or that it is not in the list. */
  readonly positions: readonly RowLocation[];
}

/** Detail of `turbo-virtual:locate-error`. */
export interface LocateErrorDetail {
  /** The ids that were looked up. */
  readonly keys: readonly string[];
  /** What the source threw, or what was wrong with its answer. */
  readonly error: unknown;
}

/** What came of a lookup. */
export type LookupResult =
  /** Every key is where the order now has it, but for those that are `missing` from the list. */
  | { status: "located"; missing: readonly string[] }
  /** The source cannot look rows up. Nothing was asked. */
  | { status: "unsupported" }
  /** The source failed, or its answer was malformed. Nothing was learned. */
  | { status: "failed"; error: unknown }
  /** The answer cannot be of the order that is held. The list is stale, and nothing was learned. */
  | { status: "inconsistent"; reason: StaleDetail["reason"] }
  /** Whoever asked has given up, or the answer is of a source that was replaced. */
  | { status: "obsolete" };

// Registered, so that an error of one build of the package is known to another in the page.
const INCONSISTENT = Symbol.for("turbo-virtual.inconsistent-lookup");

const REASONS: ReadonlySet<unknown> = new Set<StaleDetail["reason"]>(["version", "rows"]);

/**
 * Thrown by the element's own source when the parts of one lookup, each of them well
 * formed, cannot be of one order. Not exported from the package: a source of the
 * application's that cannot put an answer together rejects as it likes, and that is a
 * failure of the lookup like any other.
 */
export class InconsistentLookupError extends Error {
  override readonly name = "InconsistentLookupError";
  readonly [INCONSISTENT] = true;

  /** `version` when the parts name different versions, `rows` when they give different counts or positions under one. */
  readonly reason: StaleDetail["reason"];

  constructor(reason: StaleDetail["reason"]) {
    super(`The parts of a lookup disagree about the ${reason} of the list`);
    this.reason = reason;
  }
}

/**
 * The reason that an {@link InconsistentLookupError} carries, also one of another build
 * of the package. Null for anything else, whatever it is named.
 */
export function inconsistencyOf(error: unknown): StaleDetail["reason"] | null {
  if (typeof error !== "object" || error === null) return null;
  const { [INCONSISTENT]: marked, reason } = error as {
    [INCONSISTENT]?: unknown;
    reason?: unknown;
  };
  return marked === true && REASONS.has(reason) ? (reason as StaleDetail["reason"]) : null;
}

/** Each key once, where it came first. */
export function uniqueKeys(keys: Iterable<string>): string[] {
  return [...new Set(keys)];
}

/**
 * Checks that `value` answers a lookup of `keys` in full: a count, a version, and for
 * each key exactly one entry that says where it is or that it is missing. Knows nothing
 * of the order that is held, nor of how the answer came. Whether what it says can be so
 * is another matter, and comes after: {@link sharesIndex}.
 *
 * @throws TypeError for anything else. Nothing of such an answer may be used.
 */
export function validateLocations(
  value: unknown,
  keys: readonly string[],
): asserts value is Locations {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("A lookup has to answer with an object");
  }
  const { count, version, positions } = value as Record<string, unknown>;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new TypeError("The count of a lookup has to be an unsigned whole number");
  }
  if (typeof version !== "string" || version === "") {
    throw new TypeError("The version of a lookup has to be a string that is not empty");
  }
  if (!Array.isArray(positions))
    throw new TypeError("The positions of a lookup have to be an array");

  const wanted = new Set(keys);
  const seen = new Set<string>();
  for (const entry of positions as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      throw new TypeError("A position has to be an object");
    }
    const { key, index, missing } = entry as Record<string, unknown>;
    if (!isRowKey(key)) throw new TypeError("A position needs the id of its row");
    if (!wanted.has(key)) throw new TypeError(`Row "${key}" was not looked up`);
    if (seen.has(key)) throw new TypeError(`Row "${key}" is answered twice`);
    seen.add(key);
    if (missing !== undefined) {
      if (missing !== true || index !== undefined) {
        throw new TypeError(`Row "${key}" has to have an index, or else be missing`);
      }
      continue;
    }
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= count) {
      throw new TypeError(`Row "${key}" needs an index in a list of ${count}, or to be missing`);
    }
  }
  if (seen.size !== wanted.size) throw new TypeError("A lookup has to answer for every row");
}

/**
 * Whether `locations` has two rows at one index. Each entry is as it has to be then, and
 * the two cannot both be so: under the version that was asked of, the list that answered
 * is not the one that is held. Under another version it is another list in any case,
 * which is to be told first.
 */
export function sharesIndex({ positions }: Locations): boolean {
  const indexes = positions.flatMap((position) => (position.missing ? [] : [position.index]));
  return new Set(indexes).size !== indexes.length;
}

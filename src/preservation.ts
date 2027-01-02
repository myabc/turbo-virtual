import type { ReaderPlace } from "./place.ts";

/** A row that was mounted with content near the reader, and where it was in the order then. */
export interface Neighbor {
  key: string;
  /** Its index in the order that is being left. */
  index: number;
}

/** A {@link Neighbor} of the reader's place, with where it was on the screen. */
export interface PlacedNeighbor extends Neighbor {
  /** Px its top sat above the scroller's top edge; negative below the edge. */
  offset: number;
}

/** What a refresh has to bring over into the new order, as the list is now. */
export interface Candidates {
  /**
   * Where the reader is, with the index in the order that is being left; without a key
   * where nobody knows the row at the top. Null for a reader at the edge where the list
   * opens, who stays there, and in a list that is not the one to move the scroller.
   */
  place: (ReaderPlace & { index: number }) | null;
  /** Rows mounted around the place, the place's own left out. */
  neighbors: readonly PlacedNeighbor[];
  /** The row that has focus, or that focus is on its way to. */
  focus: Neighbor | null;
  /** Rows mounted around that row. */
  focusNeighbors: readonly Neighbor[];
  /** Every row that is pinned, mounted or not. */
  pins: readonly string[];
  /** The row of a reveal that is under way. */
  reveal: string | null;
}

/** What is known of the order that a refresh proposes. */
export interface ProposedOrder {
  /** Number of rows in it. */
  readonly size: number;
  /** Where a row is in it, if that is known. */
  indexOf(key: string): number | undefined;
  /** Whether a row is known not to be in it. */
  isMissing(key: string): boolean;
}

/** How far lookups can still help. */
export interface PreserveOptions {
  /** Whether rows can be looked up at all. */
  canLocate: boolean;
  /** Rows that were asked for already. What is still unknown of them stays so. */
  asked: ReadonlySet<string>;
}

/**
 * What to do about a proposed order: take it over as `ready` says, look `keys` up first, or
 * hold it back, as rows that must not be lost are in `keys` and nobody can tell where.
 */
export type Preservation =
  | {
      status: "ready";
      /** Where the reader goes; null leaves them be. */
      place: ReaderPlace | null;
      /** The row that focus goes to; null gives it up. */
      focus: string | null;
      /** Pinned rows that are gone, and so are no longer pinned. */
      released: string[];
      /** Whether the row of a reveal is in the new order; null without a reveal. */
      reveal: "found" | "missing" | null;
    }
  | { status: "lookup"; keys: string[] }
  | { status: "deferred"; keys: string[] };

/**
 * Works out how the reader's place, focus, pins and a reveal come through a refresh, from
 * what is known of the new order. Guesses nothing: a pin, focus and a reveal stay with
 * their own row or end. Only the place can go to a row beside it, or to an index.
 */
export function preserve(
  order: ProposedOrder,
  candidates: Candidates,
  { canLocate, asked }: PreserveOptions,
): Preservation {
  const { place, neighbors, focus, focusNeighbors, pins, reveal } = candidates;
  const isGone = (key: string) => order.size === 0 || order.isMissing(key);
  const isOpen = (key: string) => order.indexOf(key) === undefined && !isGone(key);
  const canAsk = (key: string) => canLocate && isOpen(key) && !asked.has(key);

  // Rows that have to be found or shown to be gone, then rows that only help.
  const needed = new Set<string>(pins);
  if (focus) needed.add(focus.key);
  const wanted = new Set<string>();
  if (reveal !== null) wanted.add(reveal);
  if (place?.key !== undefined) wanted.add(place.key);
  const asking = [...needed, ...wanted].filter(canAsk);
  // Rows around the place stand in for a row that is gone, which is not known before the
  // answer. Around a placeholder they are asked for only when something else is.
  const placeIsOpen = place !== null && (place.key === undefined || isOpen(place.key));
  const around = [
    ...(placeIsOpen ? neighbors : []),
    ...(focus && isOpen(focus.key) ? focusNeighbors : []),
  ];
  if (asking.length > 0) {
    const keys = new Set(asking);
    for (const { key } of around) if (canAsk(key)) keys.add(key);
    return { status: "lookup", keys: [...keys] };
  }
  const blocking = [...needed].filter(isOpen);
  if (blocking.length > 0) return { status: "deferred", keys: blocking };

  const survives = (neighbor: Neighbor) => order.indexOf(neighbor.key) !== undefined;
  let focused: string | null = null;
  if (focus) {
    focused = isGone(focus.key)
      ? (successorFirst(focusNeighbors, focus.index).find(survives)?.key ?? null)
      : focus.key;
  }
  return {
    status: "ready",
    place: placeIn(order, place, neighbors),
    focus: focused,
    released: [...new Set(pins)].filter(isGone),
    reveal: reveal === null ? null : order.indexOf(reveal) === undefined ? "missing" : "found",
  };
}

/** Where the reader goes in `order`. */
function placeIn(
  order: ProposedOrder,
  place: Candidates["place"],
  neighbors: readonly PlacedNeighbor[],
): ReaderPlace | null {
  if (!place || order.size === 0) return null;
  const survives = (neighbor: Neighbor) => order.indexOf(neighbor.key) !== undefined;
  if (place.key === undefined) {
    // Nobody knows the row: a row that was beside it is put back where it was.
    const nearest = neighbors
      .filter(survives)
      .toSorted(
        (a, b) =>
          Math.abs(a.index - place.index) - Math.abs(b.index - place.index) || b.index - a.index,
      )[0];
    if (nearest) return { key: nearest.key, offset: nearest.offset };
  } else {
    if (order.indexOf(place.key) !== undefined) return { key: place.key, offset: place.offset };
    // The row that follows takes its place, as far past the edge as it was.
    const next = successorFirst(neighbors, place.index).find(survives);
    if (next) return { key: next.key, offset: place.offset };
  }
  return { index: Math.min(place.index, order.size - 1), offset: place.offset };
}

/** The rows after `index` in their order, then those ahead of it, nearest first. */
function successorFirst<T extends Neighbor>(list: readonly T[], index: number): T[] {
  const after = list.filter((row) => row.index > index).toSorted((a, b) => a.index - b.index);
  const before = list.filter((row) => row.index < index).toSorted((a, b) => b.index - a.index);
  return [...after, ...before];
}

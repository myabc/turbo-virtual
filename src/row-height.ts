import { zoomOf } from "./css-zoom.ts";
import { TOLERANCE } from "./place.ts";

/** Where a row was rendered, in px from the top of the scroller's content. */
export interface RenderedRow {
  index: number;
  start: number;
  end: number;
}

/** Measures rows for virtual-core, and says which changes in height move the reader. */
export class RowHeights {
  /** The height each row had when it was last laid out. */
  #heights = new WeakMap<Element, number>();
  /** The row measured last. */
  #last: Element | null = null;
  /** Whether that row had not been measured before. */
  #isFirst = false;
  /** Where the rows were rendered, by index, in px from the top of the list. */
  readonly #rendered = new Map<number, { start: number; end: number }>();
  /** Where the top edge was at the first change since then; null until there is one. */
  #edge: number | null = null;
  /** Indexes of rows that the reader is to stay as far into as they are, for this render. */
  readonly #kept = new Set<number>();
  readonly #readEdge: () => number;

  /** @param readEdge - Answers how far the top edge is below the top of the list. */
  constructor(readEdge: () => number) {
    this.#readEdge = readEdge;
  }

  /**
   * Call when the order of the rows has changed, also at the same count: what was measured
   * at an index was another row, and a row measured before is new to where it is now.
   * Not for a page that arrives or content that changes, which leave rows where they are.
   */
  reset(): void {
    this.#heights = new WeakMap();
    this.#rendered.clear();
    this.#last = null;
    this.#isFirst = false;
    this.#edge = null;
    this.#kept.clear();
  }

  /**
   * Call after {@link RowHeights.rendered}, for a row that has just taken the place of a
   * placeholder nobody knew the row of, with the reader in it. Its first measurement then
   * leaves the reader as far below its top as they are: scrolling along with its height
   * would put them further into it. Holds until rows are rendered again.
   */
  keepOffsetIn(index: number): void {
    this.#kept.add(index);
  }

  /**
   * Call after rows are rendered and before they are measured.
   *
   * @param margin - What the positions of `items` count from the top of the list.
   */
  rendered(items: readonly RenderedRow[], margin: number): void {
    this.#edge = null;
    this.#kept.clear();
    this.#rendered.clear();
    for (const { index, start, end } of items) {
      this.#rendered.set(index, { start: start - margin, end: end - margin });
    }
  }

  /**
   * A row's height with its fraction. virtual-core rounds, which is lost in absolute
   * layout, but in normal flow adds up over the mounted rows to a blank tail.
   */
  measure(row: HTMLElement, fallback: () => number): number {
    const known = this.#heights.get(row);
    this.#last = row;
    this.#isFirst = known === undefined;
    // In a hidden list every row measures 0, which would lose the reader's place. A
    // row hidden by itself really has no height.
    if (row.parentElement?.getClientRects().length === 0) {
      return known ?? fallback();
    }
    const rounded = row.offsetHeight;
    const exact = row.getBoundingClientRect().height / zoomOf(row);
    // Further apart only when the row is transformed, which layout ignores.
    const height = Math.abs(exact - rounded) < 1 ? exact : rounded;
    this.#heights.set(row, height);
    return height;
  }

  /** Whether `action` has measured `row`. */
  isMeasuredBy(action: () => void, row: HTMLElement): boolean {
    this.#last = null;
    action();
    return this.#last === row;
  }

  /**
   * Whether to scroll along with a change in the height of the row measured last.
   * This is virtual-core's own rule, except that it leaves out rows above a reader
   * who scrolls up, or whom a correction has just moved up. In normal flow those
   * push the reader away like any other.
   *
   * All rows that change together are judged by where they and the edge were before the
   * first of them changed. The corrections in between are rounded by the scroller, and
   * change nothing about which row the reader has at the top.
   */
  movesReader(index: number): boolean {
    this.#edge ??= this.#readEdge();
    const row = this.#rendered.get(index);
    if (!row) return false;
    // As `readPlace` has it.
    if (row.end <= this.#edge + TOLERANCE) return true;
    // Until a row is measured, its estimated height is what the reader scrolled past.
    return this.#isFirst && row.start < this.#edge - TOLERANCE && !this.#kept.has(index);
  }
}

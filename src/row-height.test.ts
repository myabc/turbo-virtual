import { describe, expect, test } from "vitest";
import { type RenderedRow, RowHeights } from "./row-height.ts";

const HEIGHT = 100;
/** Where the list starts in its scroller. */
const MARGIN = 21.25;

/** Rows that start at `starts` from the top of the list, in the form of virtual-core. */
const itemsAt = (...starts: number[]): RenderedRow[] =>
  starts.map((start, index) => ({
    index,
    start: MARGIN + start,
    end: MARGIN + start + HEIGHT,
  }));

const createRow = () =>
  ({
    parentElement: null,
    offsetHeight: HEIGHT,
    getBoundingClientRect: () => ({ height: HEIGHT }),
  }) as unknown as HTMLElement;

const fallback = () => HEIGHT;

describe("RowHeights.movesReader", () => {
  // The start of the row, whether it moves the reader when first measured, and later.
  test.each([
    ["ends well above the edge", 800, true, true],
    ["ends a fraction above the edge", 899.75, true, true],
    ["ends at the edge", 900, true, true],
    ["ends half a pixel below the edge", 900.5, true, true],
    ["ends further below the edge", 900.75, true, false],
    ["starts more than half a pixel above the edge", 999.25, true, false],
    ["starts half a pixel above the edge", 999.5, false, false],
    ["starts at the edge", 1000, false, false],
    ["starts a fraction below the edge", 1000.25, false, false],
  ])("a row that %s", (_, start, first, later) => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(itemsAt(start), MARGIN);
    const row = createRow();
    heights.measure(row, fallback);
    expect(heights.movesReader(0)).toBe(first);
    heights.measure(row, fallback);
    expect(heights.movesReader(0)).toBe(later);
  });

  test("corrections do not count until the rows are rendered again", () => {
    let edge = 1000;
    const heights = new RowHeights(() => edge);
    heights.rendered(itemsAt(899.75, 999.75), MARGIN);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(0)).toBe(true);
    // For a row 50.375 px lower, by a scroller that rounds; and for one much higher.
    for (edge of [950, 1300]) expect(heights.movesReader(1)).toBe(false);

    heights.rendered(itemsAt(899.75, 999.75), MARGIN);
    expect(heights.movesReader(1)).toBe(true);
  });

  test("a row that is not rendered does not move the reader", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(itemsAt(0), MARGIN);
    expect(heights.movesReader(1)).toBe(false);
  });
});

describe("RowHeights.reset", () => {
  /** A row that starts 50 px above the edge: it moves the reader only when first measured. */
  const straddling = () => itemsAt(950);

  test("the first measurement in a new order counts as one", () => {
    const heights = new RowHeights(() => 1000);
    const row = createRow();
    heights.rendered(straddling(), MARGIN);
    heights.measure(row, fallback);
    expect(heights.movesReader(0)).toBe(true);

    heights.reset();
    heights.rendered(straddling(), MARGIN);
    heights.measure(row, fallback);
    expect(heights.movesReader(0)).toBe(true);
  });

  test("without it, a row measured again is one whose content has changed", () => {
    const heights = new RowHeights(() => 1000);
    const row = createRow();
    heights.rendered(straddling(), MARGIN);
    heights.measure(row, fallback);
    heights.rendered(straddling(), MARGIN);
    heights.measure(row, fallback);
    expect(heights.movesReader(0)).toBe(false);
  });

  test("a hidden row falls back to the estimate again", () => {
    const heights = new RowHeights(() => 1000);
    let shown = true;
    const row = {
      parentElement: { getClientRects: () => (shown ? [{}] : []) },
      offsetHeight: HEIGHT,
      getBoundingClientRect: () => ({ height: HEIGHT }),
    } as unknown as HTMLElement;
    const estimate = () => 88;
    // Without a document there is no zoom to read.
    Object.assign(row, { currentCSSZoom: 1 });
    expect(heights.measure(row, estimate)).toBe(HEIGHT);
    shown = false;
    expect(heights.measure(row, estimate)).toBe(HEIGHT);

    heights.reset();
    expect(heights.measure(row, estimate)).toBe(88);
  });

  test("forgets where rows were rendered and where the edge was", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(itemsAt(800), MARGIN);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(0)).toBe(true);

    heights.reset();
    expect(heights.movesReader(0)).toBe(false);
  });
});

describe("RowHeights.keepOffsetIn", () => {
  /** The reader is 12 px into the second row; the first is wholly above. */
  const rendered = (): RenderedRow[] => [
    { index: 450, start: MARGIN + 900, end: MARGIN + 988 },
    { index: 451, start: MARGIN + 988, end: MARGIN + 1076 },
  ];

  test("a row that takes the place of a placeholder under the reader does not push them on", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(rendered(), MARGIN);
    heights.keepOffsetIn(451);
    heights.measure(createRow(), fallback);
    // It grows from 88 to 320 px, and the reader stays 12 px into it.
    expect(heights.movesReader(451)).toBe(false);
    // A row above that changes with it still moves the reader by all it changes.
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(450)).toBe(true);
  });

  test("without it the first measurement moves the reader as before", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(rendered(), MARGIN);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(451)).toBe(true);
  });

  test("holds for one render", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(rendered(), MARGIN);
    heights.keepOffsetIn(451);
    heights.rendered(rendered(), MARGIN);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(451)).toBe(true);
  });

  test("is dropped with the order", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(rendered(), MARGIN);
    heights.keepOffsetIn(451);
    heights.reset();
    heights.rendered(rendered(), MARGIN);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(451)).toBe(true);
  });

  test("leaves a row alone that the reader is not in", () => {
    const heights = new RowHeights(() => 1000);
    heights.rendered(rendered(), MARGIN);
    heights.keepOffsetIn(450);
    heights.measure(createRow(), fallback);
    expect(heights.movesReader(450)).toBe(true);
  });
});

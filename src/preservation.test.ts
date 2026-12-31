import { describe, expect, test } from "vitest";
import { type Candidates, preserve, type ProposedOrder } from "./preservation.ts";

/** A proposed order of `size` rows that knows where `found` are, and that `missing` are gone. */
function proposed(
  size: number,
  found: Record<string, number> = {},
  missing: readonly string[] = [],
): ProposedOrder {
  return {
    size,
    indexOf: (key) => found[key],
    isMissing: (key) => size === 0 || missing.includes(key),
  };
}

const nobody: Candidates = {
  place: null,
  neighbors: [],
  focus: null,
  focusNeighbors: [],
  pins: [],
  reveal: null,
};

/** The mounted run `a b c d e` from index 40 on, the reader 12 px into `b`. */
const run: Candidates = {
  ...nobody,
  place: { key: "b", index: 41, offset: 12 },
  neighbors: [
    { key: "a", index: 40, offset: 100 },
    { key: "c", index: 42, offset: -76 },
    { key: "d", index: 43, offset: -164 },
    { key: "e", index: 44, offset: -252 },
  ],
};

const lookup = { canLocate: true, asked: new Set<string>() };
const none = { canLocate: false, asked: new Set<string>() };

test("reader 12 px into b survives deletion", () => {
  const order = proposed(9500, { z: 9000, e: 41, a: 40 }, ["b", "c", "d"]);
  const result = preserve(order, { ...run, focus: { key: "z", index: 9000 }, pins: ["z"] }, lookup);
  expect(result).toEqual({
    status: "ready",
    place: { key: "e", offset: 12 },
    focus: "z",
    released: [],
    reveal: null,
  });
});

describe("the reader's place", () => {
  test("stays on its row when that is still in the list", () => {
    const result = preserve(proposed(100, { b: 7 }), run, none);
    expect(result).toMatchObject({ status: "ready", place: { key: "b", offset: 12 } });
  });

  test("is nobody's at the edge where the list opens", () => {
    expect(preserve(proposed(100), nobody, lookup)).toEqual({
      status: "ready",
      place: null,
      focus: null,
      released: [],
      reveal: null,
    });
  });

  test("goes to the rows after it before those ahead of it, nearest first", () => {
    const gone = ["b", "c"];
    expect(preserve(proposed(100, { a: 3, d: 9, e: 10 }, gone), run, none)).toMatchObject({
      place: { key: "d", offset: 12 },
    });
    expect(preserve(proposed(100, { a: 3 }, [...gone, "d", "e"]), run, none)).toMatchObject({
      place: { key: "a", offset: 12 },
    });
  });

  test("falls back to where it was, within the list, when no row around it is known", () => {
    expect(preserve(proposed(100), run, none)).toMatchObject({
      status: "ready",
      place: { index: 41, offset: 12 },
    });
    expect(preserve(proposed(30), run, none)).toMatchObject({ place: { index: 29, offset: 12 } });
    expect(preserve(proposed(0), run, none)).toMatchObject({ status: "ready", place: null });
  });

  test("is looked up with the rows around it, in one batch", () => {
    expect(preserve(proposed(100, { c: 5 }), run, lookup)).toEqual({
      status: "lookup",
      keys: ["b", "a", "d", "e"],
    });
  });

  test("is not asked for twice", () => {
    const asked = new Set(["b", "a", "c", "d", "e"]);
    expect(preserve(proposed(100), run, { canLocate: true, asked })).toMatchObject({
      status: "ready",
      place: { index: 41, offset: 12 },
    });
  });
});

describe("a place in a placeholder that nobody knows the row of", () => {
  const unidentified = (neighbors: Candidates["neighbors"]): Candidates => ({
    ...nobody,
    place: { index: 440, offset: 12 },
    neighbors,
  });
  const above = { key: "up", index: 439, offset: 332 };
  const below = { key: "down", index: 441, offset: -76 };
  const further = { key: "far", index: 437, offset: 600 };

  test("takes the nearest row above that is confirmed, at that row's own distance", () => {
    const result = preserve(
      proposed(900, { up: 438, far: 436 }),
      unidentified([above, further]),
      none,
    );
    expect(result).toMatchObject({ status: "ready", place: { key: "up", offset: 332 } });
  });

  test("takes the nearest row below, also one that is below the edge", () => {
    const result = preserve(proposed(900, { down: 500 }), unidentified([further, below]), none);
    expect(result).toMatchObject({ place: { key: "down", offset: -76 } });
  });

  test("takes the row after it when one on either side is as near", () => {
    const order = proposed(900, { up: 438, down: 500 });
    expect(preserve(order, unidentified([above, below]), none)).toMatchObject({
      place: { key: "down", offset: -76 },
    });
    expect(preserve(order, unidentified([below, above]), none)).toMatchObject({
      place: { key: "down", offset: -76 },
    });
  });

  test("passes over the nearest row when that is gone", () => {
    const order = proposed(900, { far: 436 }, ["up"]);
    expect(preserve(order, unidentified([above, further]), none)).toMatchObject({
      place: { key: "far", offset: 600 },
    });
  });

  test("stays at its index, within the list, when no row around it is confirmed", () => {
    expect(preserve(proposed(900), unidentified([above]), none)).toMatchObject({
      status: "ready",
      place: { index: 440, offset: 12 },
    });
    expect(preserve(proposed(100), unidentified([]), none)).toMatchObject({
      place: { index: 99, offset: 12 },
    });
    expect(preserve(proposed(0), unidentified([above]), none)).toMatchObject({ place: null });
  });

  test("is never a reason to look rows up", () => {
    expect(preserve(proposed(900), unidentified([above, below]), lookup)).toMatchObject({
      status: "ready",
      place: { index: 440, offset: 12 },
    });
  });

  test("has the rows around it asked for in a batch that is made anyway", () => {
    const candidates = { ...unidentified([above, below]), pins: ["z"] };
    expect(preserve(proposed(900), candidates, lookup)).toEqual({
      status: "lookup",
      keys: ["z", "up", "down"],
    });
  });
});

describe("pins", () => {
  test("are kept where the row is confirmed, and let go of where it is gone", () => {
    const order = proposed(100, { p: 4 }, ["q"]);
    expect(preserve(order, { ...nobody, pins: ["p", "q"] }, none)).toEqual({
      status: "ready",
      place: null,
      focus: null,
      released: ["q"],
      reveal: null,
    });
  });

  test("are looked up where nobody knows", () => {
    expect(preserve(proposed(100), { ...nobody, pins: ["p", "q", "p"] }, lookup)).toEqual({
      status: "lookup",
      keys: ["p", "q"],
    });
  });

  test("hold the new order back while nobody can tell where their rows are", () => {
    expect(preserve(proposed(100, { p: 1 }), { ...nobody, pins: ["p", "q"] }, none)).toEqual({
      status: "deferred",
      keys: ["q"],
    });
    const asked = new Set(["q"]);
    expect(preserve(proposed(100), { ...nobody, pins: ["q"] }, { canLocate: true, asked })).toEqual(
      { status: "deferred", keys: ["q"] },
    );
  });

  test("are all gone from a list without rows", () => {
    expect(preserve(proposed(0), { ...run, pins: ["p"], reveal: "r" }, lookup)).toEqual({
      status: "ready",
      place: null,
      focus: null,
      released: ["p"],
      reveal: "missing",
    });
  });
});

describe("focus", () => {
  const focused: Candidates = {
    ...nobody,
    focus: { key: "c", index: 42 },
    focusNeighbors: [
      { key: "b", index: 41 },
      { key: "d", index: 43 },
      { key: "a", index: 40 },
      { key: "e", index: 44 },
    ],
    pins: ["c"],
  };

  test("stays in its row", () => {
    expect(preserve(proposed(100, { c: 9 }), focused, none)).toMatchObject({
      status: "ready",
      focus: "c",
      released: [],
    });
  });

  test("goes to the row after it, or else the one ahead, when its row is gone", () => {
    expect(preserve(proposed(100, { b: 1, e: 2 }, ["c", "d"]), focused, none)).toMatchObject({
      status: "ready",
      focus: "e",
      released: ["c"],
    });
    expect(preserve(proposed(100, { a: 1 }, ["c", "d", "e", "b"]), focused, none)).toMatchObject({
      focus: "a",
    });
  });

  test("is given up when no row around it is known to be there", () => {
    expect(preserve(proposed(100, {}, ["c"]), focused, none)).toMatchObject({
      status: "ready",
      focus: null,
    });
  });

  test("holds the new order back while nobody can tell where its row is", () => {
    expect(preserve(proposed(100), { ...focused, pins: [] }, none)).toEqual({
      status: "deferred",
      keys: ["c"],
    });
  });

  test("is looked up together with the rows around it", () => {
    expect(preserve(proposed(100), focused, lookup)).toEqual({
      status: "lookup",
      keys: ["c", "b", "d", "a", "e"],
    });
  });
});

describe("a reveal that is under way", () => {
  test("goes on for a row that is in the new order", () => {
    expect(preserve(proposed(100, { r: 3 }), { ...nobody, reveal: "r" }, none)).toMatchObject({
      status: "ready",
      reveal: "found",
    });
  });

  test("ends for a row that is gone, or that nobody can find", () => {
    expect(preserve(proposed(100, {}, ["r"]), { ...nobody, reveal: "r" }, lookup)).toMatchObject({
      status: "ready",
      reveal: "missing",
    });
    expect(preserve(proposed(100), { ...nobody, reveal: "r" }, none)).toMatchObject({
      status: "ready",
      reveal: "missing",
    });
  });

  test("is looked up, and never passed on to a row beside it", () => {
    expect(preserve(proposed(100, { b: 1 }), { ...run, reveal: "r" }, lookup)).toEqual({
      status: "lookup",
      keys: ["r"],
    });
  });
});

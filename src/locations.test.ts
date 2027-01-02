import { describe, expect, test, vi } from "vitest";
import {
  InconsistentLookupError,
  inconsistencyOf,
  type LocateRequest,
  type Locations,
  sharesIndex,
  uniqueKeys,
  validateLocations,
} from "./locations.ts";
import type { Page } from "./page-loader.ts";
import { RowPages } from "./row-pages.ts";

const answer = (positions: unknown, changes: Record<string, unknown> = {}): unknown => ({
  count: 10_003,
  version: "v7",
  positions,
  ...changes,
});

describe("uniqueKeys", () => {
  test("keeps each key once, where it came first", () => {
    expect(uniqueKeys(["b", "a", "b", "c", "a"])).toEqual(["b", "a", "c"]);
    expect(uniqueKeys([])).toEqual([]);
  });
});

describe("validateLocations", () => {
  test("takes hits in any order, index zero and an explicit miss", () => {
    const value = answer([
      { key: "b", index: 0 },
      { key: "c", missing: true },
      { key: "a", index: 10_002 },
    ]);
    expect(() => validateLocations(value, ["a", "b", "c"])).not.toThrow();
  });

  test.each([
    ["no object", null],
    ["no positions", { count: 3, version: "v7" }],
    ["positions that are no array", answer({ length: 0 })],
    ["no count", answer([], { count: undefined })],
    ["a count as text", answer([], { count: "3" })],
    ["a negative count", answer([], { count: -1 })],
    ["no version", answer([], { version: undefined })],
    ["an empty version", answer([], { version: "" })],
    ["an entry that is no object", answer(["a"])],
    ["a key alone", answer([{ key: "a" }])],
    ["an index and a miss at once", answer([{ key: "a", index: 1, missing: true }])],
    ["a miss that is not true", answer([{ key: "a", missing: false }])],
    ["an index as text", answer([{ key: "a", index: "1" }])],
    ["a fraction for an index", answer([{ key: "a", index: 1.5 }])],
    ["a negative index", answer([{ key: "a", index: -1 }])],
    ["an index at the count", answer([{ key: "a", index: 10_003 }])],
    ["a key with a space", answer([{ key: "a b", index: 1 }])],
  ])("refuses %s", (_, value) => {
    expect(() => validateLocations(value, ["a"])).toThrow(TypeError);
  });

  test.each([
    [
      "a key twice",
      [
        { key: "a", index: 1 },
        { key: "a", index: 1 },
        { key: "b", index: 2 },
      ],
    ],
    [
      "a key that was not asked for",
      [
        { key: "a", index: 1 },
        { key: "b", index: 2 },
        { key: "c", index: 3 },
      ],
    ],
    ["a key left out", [{ key: "a", index: 1 }]],
    ["a malformed last entry", [{ key: "a", index: 1 }, { key: "b" }]],
  ])("refuses %s", (_, positions) => {
    expect(() => validateLocations(answer(positions), ["a", "b"])).toThrow(TypeError);
  });

  test("two keys at one index are well formed, and share an index", () => {
    const locations = answer([
      { key: "a", index: 1 },
      { key: "b", index: 1 },
    ]) as Locations;
    expect(() => validateLocations(locations, ["a", "b"])).not.toThrow();
    expect(sharesIndex(locations)).toBe(true);
    const apart = answer([
      { key: "a", index: 1 },
      { key: "b", missing: true },
    ]) as Locations;
    expect(sharesIndex(apart)).toBe(false);
  });

  test("two keys at one index with a third left out are not well formed", () => {
    const positions = [
      { key: "a", index: 1 },
      { key: "b", index: 1 },
    ];
    expect(() => validateLocations(answer(positions), ["a", "b", "c"])).toThrow(TypeError);
  });

  test("a hit in an empty list cannot be", () => {
    expect(() => validateLocations(answer([{ key: "a", index: 0 }], { count: 0 }), ["a"])).toThrow(
      TypeError,
    );
    expect(() =>
      validateLocations(answer([{ key: "a", missing: true }], { count: 0 }), ["a"]),
    ).not.toThrow();
  });
});

describe("InconsistentLookupError", () => {
  test("is recognized with its reason", () => {
    expect(inconsistencyOf(new InconsistentLookupError("version"))).toBe("version");
    expect(inconsistencyOf(new InconsistentLookupError("rows"))).toBe("rows");
  });

  test("is recognized when another copy of the package made it", () => {
    const marker = Symbol.for("turbo-virtual.inconsistent-lookup");
    const foreign = Object.assign(new Error("parts disagree"), { [marker]: true, reason: "rows" });
    expect(inconsistencyOf(foreign)).toBe("rows");
  });

  test("nothing else is taken for one", () => {
    class Lookalike extends Error {
      override name = "InconsistentLookupError";
      reason = "version";
    }
    const marker = Symbol.for("turbo-virtual.inconsistent-lookup");
    expect(inconsistencyOf(new Lookalike())).toBeNull();
    expect(
      inconsistencyOf(Object.assign(new Error("x"), { [marker]: true, reason: "other" })),
    ).toBeNull();
    expect(inconsistencyOf(Object.assign(new Error("x"), { [marker]: true }))).toBeNull();
    expect(inconsistencyOf({ [marker]: true, reason: "rows" })).toBe("rows");
    expect(inconsistencyOf(null)).toBeNull();
    expect(inconsistencyOf("rows")).toBeNull();
  });
});

/** A list of 10003 rows at v7 whose source answers lookups as the test says. */
function setup(locate?: (request: LocateRequest) => Promise<unknown>) {
  const onStale = vi.fn();
  const onLocateError = vi.fn();
  const protectedKeys = new Set<string>();
  const requests: LocateRequest[] = [];
  const pages = new RowPages({
    source: {
      load: () => new Promise<Page>(() => {}),
      ...(locate && {
        locate: (request: LocateRequest) => {
          requests.push(request);
          return locate(request) as Promise<Locations>;
        },
      }),
    },
    pageSize: 20,
    count: 10_003,
    version: "v7",
    protectedKeys: () => protectedKeys,
    onChange: vi.fn(),
    onStale,
    onError: vi.fn(),
    onLocateError,
  });
  /** Protects the keys as an operation that wants them does, then looks them up. */
  const locateKeys = (keys: string[], signal?: AbortSignal) => {
    for (const key of keys) protectedKeys.add(key);
    return pages.locate(keys, signal);
  };
  return { pages, onStale, onLocateError, requests, locateKeys, protectedKeys };
}

describe("a batch teaches all positions or none", () => {
  test("hits and misses, in another order than they were asked for", async () => {
    const { pages, locateKeys, requests, onStale } = setup(() =>
      Promise.resolve(
        answer([
          { key: "c", missing: true },
          { key: "b", index: 0 },
          { key: "a", index: 9000 },
        ]),
      ),
    );
    const result = await locateKeys(["a", "b", "a", "c", "b"]);
    expect(result).toEqual({ status: "located", missing: ["c"] });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.keys).toEqual(["a", "b", "c"]);
    expect(requests[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(pages.order.indexOf("a")).toBe(9000);
    expect(pages.order.at(0)).toBe("b");
    expect(pages.order.indexOf("c")).toBeUndefined();
    expect(onStale).not.toHaveBeenCalled();
  });

  test("keys that are known already are not asked for, nor is an empty batch", async () => {
    const { pages, locateKeys, requests } = setup(() =>
      Promise.resolve(answer([{ key: "b", index: 5 }])),
    );
    pages.opened([{ key: "a", html: '<li id="a"></li>' }], 3);
    expect(await locateKeys(["a"])).toEqual({ status: "located", missing: [] });
    expect(await locateKeys([])).toEqual({ status: "located", missing: [] });
    expect(requests).toHaveLength(0);
    expect(await locateKeys(["a", "b"])).toEqual({ status: "located", missing: [] });
    expect(requests.map((request) => request.keys)).toEqual([["b"]]);
  });

  test("a source that cannot look up says so, and nothing is asked", async () => {
    const { pages, locateKeys } = setup();
    expect(await locateKeys(["a"])).toEqual({ status: "unsupported" });
    expect(pages.order.indexOf("a")).toBeUndefined();
  });

  test.each([
    [
      "a key twice",
      [
        { key: "a", index: 1 },
        { key: "a", index: 1 },
        { key: "b", index: 2 },
      ],
    ],
    [
      "a key that was not asked for",
      [
        { key: "a", index: 1 },
        { key: "b", index: 2 },
        { key: "x", index: 3 },
      ],
    ],
    ["a key left out", [{ key: "a", index: 1 }]],
    [
      "an index past the end",
      [
        { key: "a", index: 1 },
        { key: "b", index: 10_003 },
      ],
    ],
    [
      "an entry that is hit and miss",
      [
        { key: "a", index: 1 },
        { key: "b", index: 2, missing: true },
      ],
    ],
    ["a malformed last entry", [{ key: "a", index: 1 }, { key: "b" }]],
  ])("an answer with %s fails, and teaches nothing", async (_, positions) => {
    const { pages, locateKeys, onLocateError, onStale } = setup(() =>
      Promise.resolve(answer(positions)),
    );
    const result = await locateKeys(["a", "b"]);
    expect(result).toMatchObject({ status: "failed" });
    expect((result as { error: unknown }).error).toBeInstanceOf(TypeError);
    expect(pages.order.indexOf("a")).toBeUndefined();
    expect(pages.order.at(1)).toBeUndefined();
    expect(pages.known).toBe(0);
    expect(onLocateError).toHaveBeenCalledOnce();
    expect(onLocateError.mock.calls[0]![0]).toEqual(["a", "b"]);
    expect(onStale).not.toHaveBeenCalled();
  });

  test("an answer with two keys at one index makes the list stale, and teaches nothing", async () => {
    const { pages, locateKeys, onLocateError, onStale } = setup(() =>
      Promise.resolve(
        answer([
          { key: "a", index: 1 },
          { key: "b", index: 1 },
        ]),
      ),
    );
    expect(await locateKeys(["a", "b"])).toEqual({ status: "inconsistent", reason: "rows" });
    expect(pages.order.at(1)).toBeUndefined();
    expect(pages.known).toBe(0);
    expect(onStale.mock.calls).toEqual([["rows"]]);
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("two keys at one index under another version are of another version first", async () => {
    const both = [
      { key: "a", index: 1 },
      { key: "b", index: 1 },
    ];
    const { locateKeys, onStale } = setup(() => Promise.resolve(answer(both, { version: "v8" })));
    expect(await locateKeys(["a", "b"])).toEqual({ status: "inconsistent", reason: "version" });
    expect(onStale.mock.calls).toEqual([["version"]]);
  });

  test("two keys at one index with a third left out fail the lookup", async () => {
    const both = [
      { key: "a", index: 1 },
      { key: "b", index: 1 },
    ];
    const { pages, locateKeys, onLocateError, onStale } = setup(() =>
      Promise.resolve(answer(both)),
    );
    expect((await locateKeys(["a", "b", "c"])).status).toBe("failed");
    expect(onLocateError).toHaveBeenCalledOnce();
    expect(onStale).not.toHaveBeenCalled();
    expect(pages.isStale).toBe(false);
  });

  test.each([
    ["another version", answer([{ key: "a", index: 1 }], { version: "v8" }), "version"],
    [
      "another version and another count",
      answer([{ key: "a", index: 1 }], { version: "v8", count: 5 }),
      "version",
    ],
    ["another count", answer([{ key: "a", index: 1 }], { count: 10_004 }), "rows"],
    ["a row where another is known to be", answer([{ key: "a", index: 450 }]), "rows"],
  ])(
    "an answer with %s contradicts what is held: stale, and nothing learned",
    async (_, value, reason) => {
      const { pages, locateKeys, onStale, onLocateError } = setup(() => Promise.resolve(value));
      pages.opened([{ key: "row-451", html: '<li id="row-451"></li>' }], 450);
      expect(await locateKeys(["a"])).toEqual({ status: "inconsistent", reason });
      expect(onStale.mock.calls).toEqual([[reason]]);
      expect(pages.isStale).toBe(true);
      expect(pages.order.indexOf("a")).toBeUndefined();
      expect(pages.order.at(450)).toBe("row-451");
      expect(onLocateError).not.toHaveBeenCalled();
    },
  );

  test("a known row that the source now says is elsewhere contradicts too", async () => {
    const { pages, onStale } = setup(() =>
      Promise.resolve(
        answer([
          { key: "a", index: 7 },
          { key: "b", index: 3 },
        ]),
      ),
    );
    pages.opened([{ key: "b", html: '<li id="b"></li>' }], 9);
    // Asked for again, as a refresh asks for what it holds.
    expect(await pages.locate(["a", "b"], undefined, { includeKnown: true })).toEqual({
      status: "inconsistent",
      reason: "rows",
    });
    expect(pages.order.indexOf("a")).toBeUndefined();
    expect(onStale).toHaveBeenCalledOnce();
  });

  test("a rejection is a failure of the lookup, whatever it is called", async () => {
    class Lookalike extends Error {
      override name = "InconsistentLookupError";
      reason = "version";
    }
    const error = new Lookalike("my own trouble");
    const { pages, locateKeys, onStale, onLocateError } = setup(() => Promise.reject(error));
    expect(await locateKeys(["a"])).toEqual({ status: "failed", error });
    expect(onLocateError.mock.calls).toEqual([[["a"], error]]);
    expect(onStale).not.toHaveBeenCalled();
    expect(pages.isStale).toBe(false);
  });

  test.each(["version", "rows"] as const)(
    "parts of one lookup that disagree about %s make the list stale",
    async (reason) => {
      const { locateKeys, onStale, onLocateError, pages } = setup(() =>
        Promise.reject(new InconsistentLookupError(reason)),
      );
      expect(await locateKeys(["a"])).toEqual({ status: "inconsistent", reason });
      expect(onStale.mock.calls).toEqual([[reason]]);
      expect(onLocateError).not.toHaveBeenCalled();
      expect(pages.known).toBe(0);
    },
  );

  test("an answer that comes after its lookup was given up is ignored", async () => {
    let resolve!: (value: unknown) => void;
    const { pages, locateKeys, onStale, onLocateError, requests } = setup(
      () => new Promise((settle) => (resolve = settle)),
    );
    const controller = new AbortController();
    const pending = locateKeys(["a"], controller.signal);
    controller.abort();
    expect(requests[0]!.signal.aborted).toBe(true);
    // A source that does not heed the signal, with an answer that would make the list stale.
    resolve(answer([{ key: "a", index: 1 }], { version: "v8" }));
    expect(await pending).toEqual({ status: "obsolete" });
    expect(pages.known).toBe(0);
    expect(onStale).not.toHaveBeenCalled();
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("an answer of a source that has been replaced is ignored, also when it fails", async () => {
    const settle: Array<{ resolve(value: unknown): void; reject(error: unknown): void }> = [];
    const { pages, locateKeys, onLocateError, requests } = setup(
      () => new Promise((resolve, reject) => settle.push({ resolve, reject })),
    );
    const first = locateKeys(["a"]);
    const second = locateKeys(["b"]);
    pages.sourceChanged();
    expect(requests.every((request) => request.signal.aborted)).toBe(true);
    settle[0]!.resolve(answer([{ key: "a", index: 1 }]));
    settle[1]!.reject(new Error("down"));
    expect(await first).toEqual({ status: "obsolete" });
    expect(await second).toEqual({ status: "obsolete" });
    expect(pages.known).toBe(0);
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("what was learned stays as long as someone protects it", async () => {
    const { pages, locateKeys, protectedKeys } = setup(() =>
      Promise.resolve(answer([{ key: "a", index: 9000 }])),
    );
    await locateKeys(["a"]);
    pages.prune();
    expect(pages.order.indexOf("a")).toBe(9000);
    protectedKeys.clear();
    pages.prune();
    expect(pages.order.indexOf("a")).toBeUndefined();
  });
});

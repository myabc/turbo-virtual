import { describe, expect, test, vi } from "vitest";
import type { Locations } from "./locations.ts";
import {
  checkedSource,
  type Page,
  type PageRequest,
  type PageRow,
  type PageSource,
} from "./page-loader.ts";
import { OrderConflict, SparseOrder } from "./row-order.ts";
import { RowPages } from "./row-pages.ts";

const PAGE_SIZE = 20;
const COUNT = 10003;

const row = (n: number): PageRow => ({ key: `row-${n}`, html: `<li id="row-${n}"></li>` });

/** Rows `from` to `to` by number; the row numbered n is at index n - 1. */
const rows = (from: number, to: number): PageRow[] =>
  Array.from({ length: to - from + 1 }, (_, at) => row(from + at));

/** The page at `offset` of a list of `count` rows in their first order. */
const page = (offset: number, changes: Partial<Page> = {}, count = COUNT): Page => ({
  rows: rows(offset + 1, Math.min(offset + PAGE_SIZE, count)),
  count,
  offset,
  version: "v7",
  ...changes,
});

function setup(count = COUNT) {
  /** Answers for requests in the order they are made; without one a request waits. */
  const answers: Array<Page | Error> = [];
  const requests: PageRequest[] = [];
  const pending: Array<{ offset: number; resolve: (page: Page) => void }> = [];
  const load = vi.fn((request: PageRequest) => {
    requests.push(request);
    const answer = answers.shift();
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer) return Promise.resolve(answer);
    return new Promise<Page>((resolve) => pending.push({ offset: request.offset, resolve }));
  });
  const onStale = vi.fn();
  const onChange = vi.fn();
  const onError = vi.fn();
  const onLocateError = vi.fn();
  const onChecked = vi.fn();
  const protectedKeys = new Set<string>();
  /** Looks nothing up until a test gives it a `locate`. */
  const source: PageSource = checkedSource(
    () => ({ load }),
    () => {},
  );
  const pages = new RowPages({
    source,
    pageSize: PAGE_SIZE,
    count,
    version: "v7",
    protectedKeys: () => protectedKeys,
    onChange,
    onStale,
    onError,
    onLocateError,
    onChecked,
  });
  const settled = async () => {
    for (let turn = 0; pages.loading; turn++) {
      if (turn > 100) throw new Error("a page is still on its way");
      await Promise.resolve();
    }
  };
  /** Has the page that holds `index` asked for and answered with `answer`. */
  const arrive = async (index: number, answer: Page | Error) => {
    answers.push(answer);
    pages.want([index]);
    await settled();
  };
  const offsets = () => requests.map((request) => request.offset);
  return {
    pages,
    source,
    answers,
    requests,
    pending,
    load,
    onStale,
    onChange,
    onError,
    onLocateError,
    onChecked,
    protectedKeys,
    settled,
    arrive,
    offsets,
  };
}

describe("RowPages demand", () => {
  test("request unknown 450 once", async () => {
    const { pages, answers, offsets, settled } = setup();
    answers.push(page(440));
    pages.want([450, 451, 450]);
    pages.want([450, 451]);
    await settled();
    expect(offsets()).toEqual([440]);
    expect(pages.order.at(450)).toBe("row-451");
    expect(pages.order.indexOf("row-441")).toBe(440);
    expect(pages.get("row-451")).toBe('<li id="row-451"></li>');

    pages.want([450, 451]);
    expect(offsets()).toEqual([440]);
  });

  test("an inline slice is known and fresh, and nothing of it is asked for", () => {
    const { pages, offsets } = setup();
    pages.opened(rows(451, 452), 450);
    expect(pages.order.at(450)).toBe("row-451");
    expect(pages.order.at(451)).toBe("row-452");
    expect(pages.order.indexOf("row-452")).toBe(451);
    pages.want([450, 451]);
    expect(offsets()).toEqual([]);
  });

  test("a page that the inline slice covers in part is asked for once", async () => {
    const { pages, answers, offsets, settled } = setup();
    // Indexes 450 to 469: the end of one page and the start of the next.
    pages.opened(rows(451, 470), 450);
    answers.push(page(440));
    pages.want([449, 450, 459, 460, 469]);
    await settled();
    expect(offsets()).toEqual([440]);
    expect(pages.order.at(449)).toBe("row-450");
  });

  test("the last page is short", async () => {
    const { pages, arrive, onStale } = setup();
    await arrive(10002, page(10000));
    expect(pages.order.at(10002)).toBe("row-10003");
    expect(onStale).not.toHaveBeenCalled();
  });

  test("a list without rows asks for nothing", () => {
    const { pages, offsets } = setup(0);
    pages.want([]);
    pages.want([0]);
    expect(offsets()).toEqual([]);
    expect(pages.order.size).toBe(0);
  });

  test("restored rows are known only where confirmed, shown at once and asked for again", async () => {
    const { pages, answers, offsets, settled } = setup();
    pages.restored(
      [row(9001), row(451)],
      [
        { key: "row-9001", index: 9000 },
        { key: "row-451", index: 450 },
      ],
    );
    expect(pages.order.at(9000)).toBe("row-9001");
    expect(pages.order.indexOf("row-451")).toBe(450);
    // Next to each other in the DOM is not next to each other in the list.
    expect(pages.order.at(451)).toBeUndefined();
    expect(pages.order.at(9001)).toBeUndefined();
    expect(pages.get("row-9001")).toBe('<li id="row-9001"></li>');

    answers.push(page(440));
    pages.want([450]);
    await settled();
    expect(offsets()).toEqual([440]);
  });

  test("a malformed page waits for retry", async () => {
    for (const malformed of [page(0, { count: -1 }), page(0, { offset: 20 })]) {
      const { pages, answers, offsets, settled, onError, onStale } = setup();
      answers.push(malformed);
      pages.want([0]);
      await settled();
      pages.want([0]);
      pages.want([0]);
      expect(offsets()).toEqual([0]);
      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0]![0]).toBe(0);
      expect(onError.mock.calls[0]![1]).toBeInstanceOf(TypeError);
      expect(onStale).not.toHaveBeenCalled();
      expect(pages.isStale).toBe(false);
      expect(pages.order.at(0)).toBeUndefined();

      pages.retry();
      answers.push(page(0));
      pages.want([0]);
      await settled();
      expect(offsets()).toEqual([0, 0]);
      expect(pages.order.at(0)).toBe("row-1");
      expect(onError).toHaveBeenCalledOnce();
    }
  });

  test("a row that the source's validator rejects fails its page", async () => {
    const onError = vi.fn();
    const validate = vi.fn(() => {
      throw new TypeError("two elements");
    });
    const pages = new RowPages({
      source: checkedSource(() => ({ load: () => Promise.resolve(page(0)) }), validate),
      pageSize: PAGE_SIZE,
      count: COUNT,
      version: "v7",
      onChange: vi.fn(),
      onStale: vi.fn(),
      onError,
    });
    pages.want([0]);
    await vi.waitFor(() => expect(pages.loading).toBe(false));
    expect(validate).toHaveBeenCalledWith(page(0).rows);
    expect(onError).toHaveBeenCalledOnce();
    expect(pages.order.at(0)).toBeUndefined();
    expect(pages.unavailable("row-1")).toBe(true);
  });
});

describe("RowPages evidence", () => {
  test.each([
    ["another version", page(440, { version: "v8" }), "version"],
    [
      "another version and fewer rows",
      page(440, { version: "v8", rows: rows(441, 443) }),
      "version",
    ],
    [
      "another version and another count",
      page(440, { version: "v8", count: COUNT + 5 }),
      "version",
    ],
    ["another count under the same version", page(440, { count: COUNT + 1 }), "rows"],
    ["a row too few", page(440, { rows: rows(441, 459) }), "rows"],
    ["a row too many", page(440, { rows: rows(441, 461) }), "rows"],
    ["no rows before the end", page(440, { rows: [] }), "rows"],
    ["a row twice", page(440, { rows: [...rows(441, 459), row(441)] }), "rows"],
  ])("a page with %s makes the list stale and teaches nothing", async (_, answer, reason) => {
    const { pages, arrive, onStale, offsets } = setup();
    await arrive(450, answer);
    expect(onStale.mock.calls).toEqual([[reason]]);
    expect(pages.isStale).toBe(true);
    expect(pages.order.at(440)).toBeUndefined();
    expect(pages.order.indexOf("row-441")).toBeUndefined();
    expect(pages.get("row-441")).toBeUndefined();
    expect(pages.known).toBe(0);
    // Asking again would bring the same.
    pages.want([450]);
    expect(offsets()).toEqual([440]);
  });

  test("two pages that disagree: the second is refused", async () => {
    const { pages, arrive, onStale } = setup();
    await arrive(440, page(440));
    // The row at 450 again, where another page has it.
    await arrive(460, page(460, { rows: [row(451), ...rows(462, 480)] }));
    expect(onStale.mock.calls).toEqual([["rows"]]);
    expect(pages.order.at(460)).toBeUndefined();
    expect(pages.order.indexOf("row-451")).toBe(450);

    const other = setup();
    await other.arrive(440, page(440));
    // Another row where one is known: the same page again, in another order.
    other.pages.invalidate("row-441");
    await other.arrive(440, page(440, { rows: rows(441, 460).toReversed() }));
    expect(other.onStale.mock.calls).toEqual([["rows"]]);
    expect(other.pages.order.at(440)).toBe("row-441");
  });

  test("reports a stale list once", async () => {
    const { arrive, onStale, pages } = setup();
    await arrive(440, page(440, { version: "v8" }));
    await arrive(460, page(460, { version: "v8" }));
    expect(onStale).toHaveBeenCalledOnce();
    expect(pages.isConfirmed("row-441")).toBe(false);
  });

  test("confirms a row once its page has fit, and none in a stale list", async () => {
    const { pages, arrive } = setup();
    expect(pages.isConfirmed("row-441")).toBe(false);
    await arrive(440, page(440));
    expect(pages.isConfirmed("row-441")).toBe(true);
    await arrive(460, page(460, { version: "v8" }));
    expect(pages.isConfirmed("row-441")).toBe(false);
    expect(pages.get("row-441")).toBeDefined();
  });

  test("only the page that was in dispute shows the list to be up to date, asked anew", async () => {
    const { pages, arrive, answers, offsets, onStale, onChange } = setup();
    await arrive(440, page(440, { version: "v8" }));
    expect(pages.isStale).toBe(true);
    await arrive(460, page(460));
    // No other page can tell, before a refresh or after it.
    expect(pages.isStale).toBe(true);

    // Elsewhere by now, where nothing is to be asked for.
    pages.want([]);
    const before = offsets().length;
    answers.push(page(440));
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    // Asked for at once, wherever the reader is.
    expect(offsets().slice(before)).toEqual([440]);
    expect(pages.isRefuted).toBe(false);
    await arrive(460, page(460));
    expect(pages.isStale).toBe(false);
    expect(pages.isConfirmed("row-441")).toBe(true);
    expect(onChange).toHaveBeenCalled();
    await arrive(480, page(480, { version: "v8" }));
    expect(onStale).toHaveBeenCalledTimes(2);
  });

  test("a page in dispute that contradicts again leaves the list stale, and nobody is told twice", async () => {
    const { pages, arrive, answers, onStale, settled } = setup();
    await arrive(440, page(440, { version: "v8" }));
    answers.push(page(440, { version: "v8" }));
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    await settled();
    await Promise.resolve();
    expect(pages.isStale).toBe(true);
    expect(pages.isRefuted).toBe(true);
    expect(onStale).toHaveBeenCalledTimes(1);
    // Nor does `retry()` ask for what has been answered.
    const before = answers.length;
    pages.retry();
    expect(answers).toHaveLength(before);
    expect(pages.isRefuted).toBe(true);
  });

  test("a page in dispute that fails to load is asked for again by retry()", async () => {
    const { pages, arrive, answers, onError, offsets } = setup();
    await arrive(440, page(440, { version: "v8" }));
    answers.push(new Error("down"));
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(440, expect.any(Error)));
    expect(pages.isStale).toBe(true);
    const before = offsets().length;
    answers.push(page(440));
    pages.retry();
    expect(offsets().slice(before)).toEqual([440]);
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("a lookup in dispute is made again whole, and shows the list to be up to date", async () => {
    const { pages, source } = setup();
    const locate = vi
      .fn<NonNullable<PageSource["locate"]>>()
      .mockResolvedValueOnce({
        count: COUNT,
        version: "v8",
        positions: [{ key: "row-700", index: 5 }],
      })
      .mockResolvedValueOnce({
        count: COUNT,
        version: "v7",
        positions: [{ key: "row-700", index: 699 }],
      });
    source.locate = locate;
    expect(await pages.locate(["row-700"])).toEqual({ status: "inconsistent", reason: "version" });
    expect(pages.isStale).toBe(true);
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
    expect(locate).toHaveBeenCalledTimes(2);
    expect(locate.mock.calls[1]![0].keys).toEqual(["row-700"]);
    expect(pages.order.indexOf("row-700")).toBe(699);
  });

  test("what the host stated wrongly is put right by the host stating what fits", () => {
    const { pages } = setup();
    expect(pages.stage(COUNT - 1, "v7", [], 0)).toBeNull();
    expect(pages.isStale).toBe(true);
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    expect(pages.isStale).toBe(false);
  });

  test("another source is asked for what was in dispute", async () => {
    const { pages, arrive, answers, offsets } = setup();
    await arrive(440, page(440, { version: "v8" }));
    const before = offsets().length;
    answers.push(page(440));
    pages.sourceChanged();
    expect(offsets().slice(before)).toEqual([440]);
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("a page that never fits is reported once, although others do", async () => {
    const { pages, arrive, onStale, answers, settled } = setup();
    await arrive(440, page(440, { version: "v8" }));
    answers.push(page(440, { version: "v8" }));
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    await settled();
    await arrive(460, page(460));
    expect(pages.isStale).toBe(true);
    expect(onStale).toHaveBeenCalledOnce();
  });

  test("a refresh that leaves the order alone keeps rows for display and asks again", async () => {
    const { pages, arrive, answers, offsets, settled } = setup();
    await arrive(440, page(440));
    const order = pages.stage(COUNT, "v7", [], 0)!;
    order.learn(rows(1, 2).map(({ key }, index) => ({ key, index })));
    pages.commitOrder(order, "v7", rows(1, 2));
    expect(pages.get("row-441")).toBeDefined();
    expect(pages.order.at(0)).toBe("row-1");
    pages.want([0, 1]);
    expect(offsets()).toEqual([440]);
    answers.push(page(440));
    pages.want([440]);
    await settled();
    expect(offsets()).toEqual([440, 440]);
  });

  test("another source keeps the order, and has every page asked for again", async () => {
    const { pages, arrive, answers, offsets, settled } = setup();
    await arrive(440, page(440));
    pages.sourceChanged();
    expect(pages.order.at(440)).toBe("row-441");
    answers.push(page(440));
    pages.want([440]);
    await settled();
    expect(offsets()).toEqual([440, 440]);
  });

  test("positions that were looked up are taken all or none", () => {
    const { pages } = setup();
    pages.located([
      { key: "row-9000", index: 8999 },
      { key: "gone", missing: true },
    ]);
    expect(pages.order.at(8999)).toBe("row-9000");
    expect(() =>
      pages.located([
        { key: "row-1", index: 0 },
        { key: "row-9000", index: 5 },
      ]),
    ).toThrow(OrderConflict);
    expect(pages.order.at(0)).toBeUndefined();
  });
});

describe("RowPages retention", () => {
  /** Mounts page after page, 100 of them, none next to the other. */
  async function traverse({ pages, answers, settled }: ReturnType<typeof setup>) {
    for (let n = 0; n < 100; n++) {
      const offset = 40 * n;
      answers.push(page(offset));
      pages.want(Array.from({ length: PAGE_SIZE }, (_, at) => offset + at));
      await settled();
    }
  }

  test("holds positions for the rows mounted and held, and no others", async () => {
    const context = setup();
    await traverse(context);
    const { pages } = context;
    const mounted = PAGE_SIZE;
    const budget = mounted + 10 * PAGE_SIZE;
    expect(pages.known).toBeLessThanOrEqual(mounted + budget);
    expect(pages.known).toBeGreaterThanOrEqual(mounted);
    // The first page is long gone, both ways.
    expect(pages.order.at(0)).toBeUndefined();
    expect(pages.order.indexOf("row-1")).toBeUndefined();
    expect(pages.get("row-1")).toBeUndefined();
    // The last one is there.
    expect(pages.order.at(3960)).toBe("row-3961");
  });

  test("a located key survives eviction before mount", async () => {
    const context = setup();
    const { pages, protectedKeys, arrive } = context;
    protectedKeys.add("row-9000");
    pages.located([{ key: "row-9000", index: 8999 }]);
    await arrive(5000, page(5000));
    await traverse(context);
    expect(pages.order.at(8999)).toBe("row-9000");
    expect(pages.order.indexOf("row-9000")).toBe(8999);
    expect(pages.get("row-9000")).toBeUndefined();
    expect(pages.order.at(5000)).toBeUndefined();

    protectedKeys.delete("row-9000");
    pages.prune();
    expect(pages.order.at(8999)).toBeUndefined();
    expect(pages.order.indexOf("row-9000")).toBeUndefined();
  });

  test("a key with two reasons stays until the last one ends", () => {
    const reasons = { reveal: new Set(["row-9000"]), pin: new Set(["row-9000"]) };
    const pages = new RowPages({
      source: { load: () => new Promise<Page>(() => {}) },
      pageSize: PAGE_SIZE,
      count: COUNT,
      version: "v7",
      protectedKeys: () => [...reasons.reveal, ...reasons.pin],
      onChange: vi.fn(),
      onStale: vi.fn(),
      onError: vi.fn(),
    });
    pages.located([{ key: "row-9000", index: 8999 }]);
    reasons.reveal.clear();
    pages.prune();
    expect(pages.order.at(8999)).toBe("row-9000");
    reasons.pin.clear();
    pages.prune();
    expect(pages.order.at(8999)).toBeUndefined();
  });
});

describe("RowPages invalidation", () => {
  test("a row that is known gives up its page, and keeps its position", async () => {
    const { pages, arrive, pending, requests } = setup();
    await arrive(440, page(440));
    pages.invalidate("row-441");
    pages.want([440, 460]);
    expect(pending.map(({ offset }) => offset)).toEqual([440, 460]);
    pages.invalidate("row-442");
    expect(requests[1]!.signal.aborted).toBe(true);
    expect(requests[2]!.signal.aborted).toBe(false);
    expect(pages.order.indexOf("row-441")).toBe(440);
    expect(pages.get("row-441")).toBeUndefined();
  });

  test("invalidating an unknown key filters only earlier responses", async () => {
    const { pages, arrive, pending, requests, offsets, settled, onStale, onError } = setup();
    await arrive(0, new Error("down"));
    // Both pages in view, all of their rows.
    pages.want(Array.from({ length: 40 }, (_, at) => 20 + at));
    pages.invalidate("row-24");
    expect(requests.slice(1).map((request) => request.signal.aborted)).toEqual([false, false]);
    expect(offsets()).toEqual([0, 20, 40]);
    for (const { offset, resolve } of pending.splice(0)) resolve(page(offset));
    await settled();
    // Where it is is learned; what it said then is not taken.
    expect(pages.order.indexOf("row-24")).toBe(23);
    expect(pages.get("row-24")).toBeUndefined();
    expect(pages.get("row-23")).toBeDefined();
    expect(pages.get("row-41")).toBeDefined();
    // The gap is asked for, and the next page brings it fresh.
    pages.want(Array.from({ length: 40 }, (_, at) => 20 + at));
    expect(offsets()).toEqual([0, 20, 40, 20]);
    pending.splice(0)[0]!.resolve(page(20));
    await settled();
    expect(pages.get("row-24")).toBeDefined();
    // The page that failed stays failed.
    pages.want([0]);
    expect(offsets()).toEqual([0, 20, 40, 20]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onStale).not.toHaveBeenCalled();
  });

  test("unrelated invalidations cannot starve cold pages", async () => {
    const { pages, pending, requests, offsets, settled } = setup();
    pages.want([440, 460]);
    for (let n = 0; n < 50; n++) {
      pages.invalidate(`other-${n}`);
      pages.want([440, 460]);
    }
    expect(offsets()).toEqual([440, 460]);
    expect(requests.map((request) => request.signal.aborted)).toEqual([false, false]);
    pending.shift()!.resolve(page(440));
    await Promise.resolve();
    await Promise.resolve();
    pages.invalidate("other-again");
    pages.invalidate("row-461");
    pending.shift()!.resolve(page(460));
    await settled();
    expect(pages.get("row-441")).toBeDefined();
    expect(pages.get("row-462")).toBeDefined();
    // Only the row that was named is still to come.
    expect(pages.get("row-461")).toBeUndefined();
    expect(pages.order.indexOf("row-461")).toBe(460);
    expect(offsets()).toEqual([440, 460]);
  });

  test("a row that nobody knows gives up no request", () => {
    const { pages, requests } = setup();
    pages.want([440, 460]);
    pages.invalidate("row-999999");
    expect(requests.map((request) => request.signal.aborted)).toEqual([false, false]);
  });

  test("of every row forgets the HTML, the requests and the failures", async () => {
    const { pages, arrive, offsets, answers, settled } = setup();
    await arrive(440, page(440));
    await arrive(460, new Error("down"));
    pages.invalidateAll();
    expect(pages.get("row-441")).toBeUndefined();
    answers.push(page(460));
    pages.want([460]);
    await settled();
    expect(offsets()).toEqual([440, 460, 460]);
  });

  test("a row whose page has failed cannot be had until a retry", async () => {
    const { pages, arrive } = setup();
    await arrive(440, page(440));
    pages.invalidate("row-441");
    await arrive(440, new Error("down"));
    expect(pages.unavailable("row-441")).toBe(true);
    expect(pages.unavailable("row-442")).toBe(false);
    pages.retry();
    expect(pages.unavailable("row-441")).toBe(false);
  });
});

describe("RowPages.commitOrder", () => {
  test("installs another order with its rows, and hands over the requests of the old one", async () => {
    const { pages, pending, requests, arrive, onChange } = setup();
    await arrive(0, page(0));
    pages.want([0, 440]);
    expect(pending.map(({ offset }) => offset)).toEqual([440]);
    const old = requests.at(-1)!;

    const order = new SparseOrder(900);
    order.learn([
      { key: "row-3", index: 0 },
      { key: "new-1", index: 1 },
    ]);
    const detached = pages.commitOrder(order, "v8", [
      { key: "row-3", html: '<li id="row-3">new</li>' },
      { key: "new-1", html: '<li id="new-1"></li>' },
    ]);
    expect(pages.order).toBe(order);
    expect(pages.version).toBe("v8");
    expect(pages.loading).toBe(false);
    // Not aborted here: whoever listens is to find the new order in place.
    expect(old.signal.aborted).toBe(false);
    expect(detached).toHaveLength(2);
    expect(pages.get("row-3")).toBe('<li id="row-3">new</li>');
    expect(pages.isConfirmed("new-1")).toBe(true);
    // Kept for display, should a page of the new order place it.
    expect(pages.get("row-1")).toBe('<li id="row-1"></li>');
    expect(pages.isConfirmed("row-1")).toBe(false);

    // The page that was asked for under the old order arrives, and counts for nothing.
    onChange.mockClear();
    pending[0]!.resolve(page(440));
    await Promise.resolve();
    await Promise.resolve();
    expect(pages.order.at(440)).toBeUndefined();
    expect(pages.isStale).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    for (const controller of detached) controller.abort();
    expect(old.signal.aborted).toBe(true);
  });

  test("the rows that came with it are fresh, and all others are asked for again", async () => {
    const { pages, arrive, offsets } = setup();
    await arrive(0, page(0));
    await arrive(20, page(20));
    const order = new SparseOrder(COUNT);
    order.learn(rows(1, 40).map(({ key }, index) => ({ key, index })));
    pages.commitOrder(order, "v8", rows(1, 20));
    const before = offsets().length;
    pages.want([0, 5, 25]);
    expect(offsets().slice(before)).toEqual([20]);
  });

  test("another version ends what made the list stale", async () => {
    const { pages, arrive, onStale } = setup();
    await arrive(0, page(0, { version: "v8" }));
    expect(pages.isStale).toBe(true);
    pages.commitOrder(new SparseOrder(COUNT), "v8", []);
    expect(pages.isStale).toBe(false);
    await arrive(0, page(0, { version: "v9" }));
    expect(onStale).toHaveBeenCalledTimes(2);
  });

  test("the same order keeps what is known, and a stale list stays stale until its dispute is settled", async () => {
    const { pages, arrive, offsets } = setup();
    await arrive(0, page(0));
    await arrive(20, page(20, { version: "v8" }));
    expect(pages.isStale).toBe(true);
    const order = pages.stage(COUNT, "v7", [], 0)!;
    const detached = pages.commitOrder(order, "v7", rows(1, 20));
    expect(detached).toHaveLength(0);
    expect(pages.order).toBe(order);
    expect(pages.order.indexOf("row-7")).toBe(6);
    // Also the rows that came with it: the response can be from before the change.
    expect(offsets().at(-1)).toBe(20);
    expect(pages.isStale).toBe(true);
    const before = offsets().length;
    await arrive(0, page(0));
    expect(offsets().slice(before)).toEqual([0]);
    // The page that was in dispute has yet to answer: this one cannot stand in for it.
    expect(pages.isStale).toBe(true);
  });

  test("gives up the lookups of an order that is left, and not those of one that stays", async () => {
    const signals: AbortSignal[] = [];
    const { pages, source } = setup();
    source.locate = ({ signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    };
    void pages.locate(["row-900"]);
    expect(pages.commitOrder(pages.stage(COUNT, "v7", [], 0)!, "v7", [])).toHaveLength(0);
    expect(signals[0]!.aborted).toBe(false);
    const detached = pages.commitOrder(new SparseOrder(5), "v8", []);
    expect(signals[0]!.aborted).toBe(false);
    for (const controller of detached) controller.abort();
    expect(signals[0]!.aborted).toBe(true);
  });
});

describe("RowPages check of what is in dispute", () => {
  /** The page at 20 with the row of index 0 in it, where row-21 is. */
  const wrong = () => page(20, { rows: [row(1), ...rows(22, 40)] });
  const restate = (pages: RowPages, origin: "host" | "direct" = "host") =>
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0, origin)!, "v7", [], origin);

  test("asks nobody until the commit is on record, and then through the loader, once", async () => {
    const { pages, arrive, offsets, pending } = setup();
    await arrive(20, page(20, { version: "v8" }));
    const before = offsets().length;
    pages.want([20]);
    restate(pages);
    expect(offsets()).toHaveLength(before);
    expect(pages.isRefuted).toBe(false);
    pages.startChecks();
    // In view as well: the one request serves both.
    pages.want([20, 21]);
    pages.startChecks();
    expect(offsets().slice(before)).toEqual([20]);
    pending[0]!.resolve(page(20));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("is not settled by what contradicted before, when the rows it contradicted have gone from view", async () => {
    const { pages, arrive, answers, settled } = setup();
    await arrive(0, page(0));
    pages.want([]);
    await arrive(20, wrong());
    expect(pages.isStale).toBe(true);
    // Far away, for long enough that nothing near the start is held.
    for (let offset = 400; offset < 1000; offset += 20) await arrive(offset, page(offset));
    pages.want([]);
    expect(pages.get("row-1")).toBeUndefined();
    answers.push(wrong());
    restate(pages);
    pages.startChecks();
    await settled();
    expect(pages.isStale).toBe(true);
    expect(pages.isRefuted).toBe(true);
    expect(pages.order.indexOf("row-1")).toBe(0);
  });

  test("leaves out the HTML of a row that was invalidated while its page was asked again", async () => {
    const { pages, arrive, pending, offsets } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    pages.startChecks();
    pages.invalidate("row-900");
    pending[0]!.resolve(page(20, { rows: [...rows(21, 39), row(900)] }));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
    expect(pages.get("row-21")).toBeDefined();
    expect(pages.get("row-900")).toBeUndefined();
    expect(offsets().filter((offset) => offset === 20)).toHaveLength(2);
  });

  test("is given up when another order is about to take over, and made again when that comes to nothing", async () => {
    const { pages, arrive, requests, pending } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    pages.startChecks();
    const first = requests.at(-1)!;
    pages.pause();
    expect(first.signal.aborted).toBe(true);
    pending[0]!.resolve(page(20));
    await Promise.resolve();
    expect(pages.isStale).toBe(true);
    expect(pages.isRefuted).toBe(false);
    pages.resume();
    expect(requests.at(-1)).not.toBe(first);
    expect(requests.at(-1)!.offset).toBe(20);
    pending[1]!.resolve(page(20));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("of a page that the list was opened with another size for asks for all of it", async () => {
    const { source, load, answers } = setup();
    const pages = new RowPages({
      source,
      pageSize: PAGE_SIZE,
      count: COUNT,
      version: "v7",
      stale: { reason: "rows", dispute: { kind: "page", offset: 30, limit: 30, known: [] } },
      onChange: () => {},
      onStale: () => {},
      onError: () => {},
    });
    answers.push(page(20), page(40));
    pages.sourceChanged();
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
    expect(load.mock.calls.map(([request]) => request.offset)).toEqual([20, 40]);
  });

  test("what the host stated wrongly is put right by the host alone", async () => {
    const { pages, arrive, offsets } = setup();
    await arrive(0, page(0));
    expect(pages.stage(COUNT - 1, "v7", [], 0)).toBeNull();
    expect(pages.isStale).toBe(true);
    const before = offsets().length;
    pages.sourceChanged();
    pages.retry();
    restate(pages, "direct");
    pages.startChecks();
    expect(pages.isStale).toBe(true);
    expect(pages.isRefuted).toBe(true);
    restate(pages);
    expect(pages.isStale).toBe(false);
    // Nothing was asked to find that out: only the rows in view, again.
    expect(
      offsets()
        .slice(before)
        .every((offset) => offset === 0),
    ).toBe(true);
  });

  test("what a page of refresh() stated wrongly is asked of that page again, whoever states the order next", async () => {
    const { pages, arrive, answers, offsets, settled } = setup();
    await arrive(0, page(0));
    pages.want([]);
    expect(pages.stage(COUNT - 1, "v7", rows(441, 460), 440, "direct")).toBeNull();
    restate(pages);
    expect(pages.isStale).toBe(true);
    answers.push(page(440));
    const before = offsets().length;
    pages.startChecks();
    await settled();
    expect(offsets().slice(before)).toEqual([440]);
    expect(pages.isStale).toBe(false);
  });

  test("a reveal has something to wait for while it is under way, and nothing after it has failed", async () => {
    const { pages, arrive, answers, settled } = setup();
    await arrive(20, page(20, { version: "v8" }));
    expect(pages.isHopeless("row-900", false)).toBe(true);
    restate(pages);
    expect(pages.isHopeless("row-900", false)).toBe(false);
    answers.push(new Error("down"));
    pages.startChecks();
    await settled();
    await Promise.resolve();
    expect(pages.isHopeless("row-900", false)).toBe(true);
  });

  test("tells when it has ended, however it has", async () => {
    const { pages, arrive, answers, settled, onChecked } = setup();
    await arrive(20, page(20, { version: "v8" }));
    for (const answer of [new Error("down"), page(20, { version: "v8" }), page(20)]) {
      answers.push(answer);
      restate(pages);
      pages.startChecks();
      // oxlint-disable-next-line no-await-in-loop -- one check after the other
      await settled();
    }
    expect(onChecked).toHaveBeenCalledTimes(3);
    expect(pages.isStale).toBe(false);
  });
});

describe("RowPages check that something else gets in the way of", () => {
  const restate = (pages: RowPages, origin: "host" | "direct" = "host") =>
    pages.commitOrder(pages.stage(COUNT, "v7", [], 0, origin)!, "v7", [], origin);
  /** A list that a page at 20 has shown to be out of date, with that page asked again. */
  const checking = async () => {
    const all = setup();
    const { pages, arrive } = all;
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    pages.startChecks();
    return all;
  };

  test("a check that is held back is not made until whoever holds it lets go", async () => {
    const { pages, requests } = await checking();
    const holder = {};
    pages.holdChecks(holder);
    const asked = requests.length;
    pages.startChecks();
    pages.retry();
    expect(requests).toHaveLength(asked);
    pages.releaseChecks(holder);
    pages.startChecks();
    expect(requests.slice(asked).map(({ offset }) => offset)).toEqual([20]);
  });

  test("a check that two hold back is made when both have let go", async () => {
    const { pages, requests } = await checking();
    const [first, second] = [{}, {}];
    pages.holdChecks(first);
    pages.holdChecks(second);
    const asked = requests.length;
    pages.releaseChecks(first);
    pages.startChecks();
    expect(requests).toHaveLength(asked);
    // Letting go twice counts once.
    pages.releaseChecks(first);
    pages.startChecks();
    expect(requests).toHaveLength(asked);
    pages.releaseChecks(second);
    pages.startChecks();
    expect(requests).toHaveLength(asked + 1);
  });

  test("a check that failed is asked for with retry() once nobody holds it back", async () => {
    const { pages, requests, answers, arrive, settled } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    answers.push(new Error("no page"));
    pages.startChecks();
    await settled();
    expect(pages.staleness?.isOwed).toBe(true);
    const holder = {};
    pages.holdChecks(holder);
    const asked = requests.length;
    pages.retry();
    expect(requests).toHaveLength(asked);
    pages.releaseChecks(holder);
    pages.startChecks();
    expect(requests.slice(asked).map(({ offset }) => offset)).toEqual([20]);
  });

  test("a page that contradicts while a check is held back leaves nothing to ask", async () => {
    const { pages, requests, arrive, onChecked } = await checking();
    const holder = {};
    pages.holdChecks(holder);
    // For the reader, who scrolls on while a refresh reads.
    await arrive(40, page(40, { version: "v8" }));
    expect(onChecked).toHaveBeenCalledOnce();
    pages.releaseChecks(holder);
    const asked = requests.length;
    pages.startChecks();
    pages.retry();
    // The source has shown once more that the list is not as it is held.
    expect(requests).toHaveLength(asked);
    expect(pages.isStale).toBe(true);
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("a call that read while a page contradicted does not have the check made by stating the same order", async () => {
    const { pages, requests, arrive } = await checking();
    const reading = {};
    pages.holdChecks(reading);
    // For the reader, who scrolls on while the call reads: its answer can be from before.
    await arrive(40, page(40, { version: "v8" }));
    restate(pages, "direct");
    pages.releaseChecks(reading);
    const asked = requests.length;
    pages.startChecks();
    expect(requests).toHaveLength(asked);
    expect(pages.isStale).toBe(true);
    // A call that began after it is another refresh, which has the page asked again.
    const later = {};
    pages.holdChecks(later);
    restate(pages, "direct");
    pages.releaseChecks(later);
    pages.startChecks();
    expect(requests.slice(asked).map(({ offset }) => offset)).toContain(20);
  });

  test("a call made as the list is told to be stale has the check made by stating the same order", async () => {
    const { pages, requests, arrive, onStale } = setup();
    const call = {};
    // Whoever hears that the list is out of date calls `refresh()` for it.
    onStale.mockImplementationOnce(() => pages.holdChecks(call));
    await arrive(20, page(20, { version: "v8" }));
    const asked = requests.length;
    restate(pages, "direct");
    pages.releaseChecks(call);
    pages.startChecks();
    // The contradiction is what the call answers: it was not reading when that came.
    expect(requests.slice(asked).map(({ offset }) => offset)).toContain(20);
  });

  test("what a refresh brings that cannot be leaves nothing to ask of a check held back", async () => {
    const { pages, requests } = await checking();
    const holder = {};
    pages.holdChecks(holder);
    // The same version with another count, say.
    pages.dispute("rows", "direct", 0);
    pages.releaseChecks(holder);
    const asked = requests.length;
    pages.startChecks();
    expect(requests).toHaveLength(asked);
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("a page that contradicts after a check has failed leaves nothing for retry()", async () => {
    const { pages, answers, arrive, settled } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    answers.push(new Error("no page"));
    pages.startChecks();
    await settled();
    expect(pages.staleness?.isOwed).toBe(true);
    await arrive(40, page(40, { version: "v8" }));
    expect(pages.staleness?.isOwed).toBe(false);
    pages.retry();
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("a check asks for a page that had failed for the reader", async () => {
    const { pages, requests, arrive } = setup();
    await arrive(20, page(20, { version: "v8" }));
    const holder = {};
    pages.holdChecks(holder);
    restate(pages);
    // While a refresh reads elsewhere, the reader's request for the page fails.
    await arrive(20, new Error("no page"));
    pages.releaseChecks(holder);
    const asked = requests.length;
    pages.startChecks();
    // Not left out as a page that has failed is: nobody may call `retry()`.
    expect(requests.slice(asked).map(({ offset }) => offset)).toEqual([20]);
  });

  test("nothing is asked again once the list is closed", async () => {
    const { pages, requests } = await checking();
    const holder = {};
    pages.holdChecks(holder);
    // Another order waits for a lookup as the element is taken out.
    pages.pause();
    pages.close();
    const asked = requests.length;
    pages.resume();
    pages.releaseChecks(holder);
    pages.startChecks();
    expect(requests).toHaveLength(asked);
    // Still to be asked, by the run that takes the list up again.
    expect(pages.staleness?.isOwed).toBe(true);
  });

  test("what a refresh brings that cannot be is held against what was known where it says", async () => {
    const { pages, arrive } = setup();
    await arrive(0, page(0));
    // A page of `refresh()` that has a row twice, under the version that is held.
    pages.dispute("rows", "direct", 0, [
      { key: "row-2", index: 0 },
      { key: "row-2", index: 1 },
    ]);
    // Kept, whatever is pruned: an answer is to agree with it before the list is up to date.
    expect(pages.staleness?.dispute).toEqual({
      kind: "page",
      offset: 0,
      limit: PAGE_SIZE,
      known: [
        { key: "row-2", index: 1 },
        { key: "row-1", index: 0 },
      ],
    });
  });

  test("a check that is held back is owed by the time its request is given up", async () => {
    const { pages, requests } = await checking();
    const owed: Array<boolean | undefined> = [];
    requests.at(-1)!.signal.addEventListener("abort", () => owed.push(pages.staleness?.isOwed));
    pages.holdChecks({});
    // Whoever is told can end the run, and the one that follows is to ask again.
    expect(owed).toEqual([true]);
  });

  test("a check of two pages that ends leaves what a listener has asked of another source", async () => {
    const calls: Array<{ request: PageRequest; fail: (error: Error) => void }> = [];
    const pages = new RowPages({
      source: {
        load: (request) =>
          new Promise<Page>((_resolve, fail) => {
            calls.push({ request, fail });
          }),
      },
      pageSize: PAGE_SIZE,
      count: COUNT,
      version: "v7",
      stale: { reason: "rows", dispute: { kind: "page", offset: 30, limit: 30, known: [] } },
      onChange: () => {},
      onStale: () => {},
      onError: () => {},
    });
    pages.sourceChanged();
    expect(calls.map(({ request }) => request.offset)).toEqual([20, 40]);
    // Whoever hears that the first is given up has the pages come from elsewhere.
    calls[0]!.request.signal.addEventListener("abort", () => pages.sourceChanged());
    calls[1]!.fail(new Error("no page"));
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(2));
    const asked = calls.slice(2);
    expect(asked.map(({ request }) => request.offset)).toEqual([20, 40]);
    expect(asked.map(({ request }) => request.signal.aborted)).toEqual([false, false]);
    expect(pages.staleness?.isOwed).toBe(true);
    expect(pages.isRefuted).toBe(false);
    // On its way, and not a check that has failed: `retry()` asks nothing over it.
    pages.retry();
    expect(calls).toHaveLength(4);
    expect(asked.map(({ request }) => request.signal.aborted)).toEqual([false, false]);
  });

  test("another count under the version that is held leaves nothing to ask of a check held back", async () => {
    const { pages, requests } = await checking();
    const holder = {};
    pages.holdChecks(holder);
    // As `refresh()` finds it in the page that it reads.
    expect(pages.stage(COUNT + 1, "v7", [], 0, "direct")).toBeNull();
    pages.releaseChecks(holder);
    const asked = requests.length;
    pages.startChecks();
    pages.retry();
    expect(requests).toHaveLength(asked);
    expect(pages.isStale).toBe(true);
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("what the host states that cannot be ends a check that is on its way", async () => {
    const { pages, requests, onChecked } = await checking();
    const check = requests.at(-1)!;
    expect(pages.stage(COUNT + 1, "v7", [], 0)).toBeNull();
    expect(check.signal.aborted).toBe(true);
    expect(onChecked).toHaveBeenCalledOnce();
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("a row elsewhere than it is known to be leaves nothing for retry() of a check that failed", async () => {
    const { pages, answers, arrive, settled, requests } = setup();
    await arrive(0, page(0));
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    answers.push(new Error("no page"));
    pages.startChecks();
    await settled();
    expect(pages.staleness?.isOwed).toBe(true);
    expect(pages.stage(COUNT, "v7", [{ key: "row-9", html: "" }], 0, "direct")).toBeNull();
    const asked = requests.length;
    pages.retry();
    expect(requests).toHaveLength(asked);
    expect(pages.staleness?.isOwed).toBe(false);
  });

  test("another source that a listener brings while the source changes is asked, and answers", async () => {
    const { pages, source, requests, pending, arrive, settled } = setup();
    const lookups: AbortSignal[] = [];
    source.locate = ({ signal }) => {
      lookups.push(signal);
      return new Promise(() => {});
    };
    void pages.locate(["row-700"]);
    await arrive(20, page(20, { version: "v8" }));
    // Whoever hears that the lookup is given up has the pages come from elsewhere again.
    let heard = 0;
    let between = 0;
    lookups[0]!.addEventListener(
      "abort",
      () => {
        heard++;
        between = requests.length;
        pages.sourceChanged();
      },
      { once: true },
    );
    const asked = requests.length;
    pages.sourceChanged();
    expect(heard).toBe(1);
    expect(lookups[0]!.aborted).toBe(true);
    // What the first of the two was asked is given up, and what the second was is not.
    const [first, second] = [requests.slice(asked, between), requests.slice(between)];
    expect(first.map(({ offset, signal }) => [offset, signal.aborted])).toEqual([[20, true]]);
    expect(second.map(({ offset, signal }) => [offset, signal.aborted])).toEqual([[20, false]]);
    expect(pages.isRefuted).toBe(false);
    pending.at(-1)!.resolve(page(20));
    await settled();
    expect(pages.isStale).toBe(false);
  });

  test("a page that contradicts does not end the check that a listener has begun", async () => {
    const { pages, requests, answers, onStale } = setup();
    // Told that the list is stale, the application has the rows come from elsewhere.
    onStale.mockImplementationOnce(() => pages.sourceChanged());
    answers.push(page(20, { version: "v8" }));
    pages.want([20]);
    await vi.waitFor(() => expect(pages.isStale).toBe(true));
    // The page is asked again of the new source, and that asking goes on.
    const last = requests.at(-1)!;
    expect(requests).toHaveLength(2);
    expect(last.offset).toBe(20);
    expect(last.signal.aborted).toBe(false);
    expect(pages.isRefuted).toBe(false);
  });

  test("a lookup that contradicts does not end the check that a listener has begun", async () => {
    const { pages, source, onStale } = setup();
    const asked: AbortSignal[] = [];
    source.locate = ({ signal }) => {
      asked.push(signal);
      if (asked.length > 1) return new Promise(() => {});
      return Promise.resolve({
        count: COUNT,
        version: "v8",
        positions: [{ key: "row-700", index: 5 }],
      });
    };
    // Told that the list is stale, the application has the rows come from elsewhere.
    onStale.mockImplementation(() => pages.sourceChanged());
    await pages.locate(["row-700"]);
    expect(pages.isStale).toBe(true);
    // The lookup is asked again of the new source, and that asking goes on.
    expect(asked).toHaveLength(2);
    expect(asked[1]!.aborted).toBe(false);
    expect(pages.isRefuted).toBe(false);
  });

  test("a lookup that is asked again is given up by the caller, once the next order is in place", async () => {
    const { pages, source } = setup();
    source.locate = vi.fn<NonNullable<PageSource["locate"]>>().mockResolvedValue({
      count: COUNT,
      version: "v8",
      positions: [{ key: "row-700", index: 5 }],
    });
    await pages.locate(["row-700"]);
    expect(pages.isStale).toBe(true);
    let asked: AbortSignal | null = null;
    source.locate = ({ signal }) => {
      asked = signal;
      return new Promise(() => {});
    };
    restate(pages);
    pages.startChecks();
    expect(asked).not.toBeNull();
    const detached = restate(pages);
    // Whoever listens for it to be given up is told when the caller is done.
    expect(asked!.aborted).toBe(false);
    for (const controller of detached) controller.abort();
    expect(asked!.aborted).toBe(true);
  });

  test("is asked for once more when all content is invalidated, with nobody to want a row", async () => {
    const { pages, requests, pending, offsets } = await checking();
    const first = requests.at(-1)!;
    const before = offsets().length;
    // As in a list that is hidden: nothing renders, so nothing states what is wanted.
    pages.invalidateAll();
    expect(first.signal.aborted).toBe(true);
    expect(offsets().slice(before)).toEqual([20]);
    pending.at(-1)!.resolve(page(20));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("is asked for once more when a row of its page is invalidated, with nobody to want a row", async () => {
    const { pages, arrive, requests, pending, offsets } = setup();
    await arrive(20, page(20));
    pages.invalidate("row-21");
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    pages.want([]);
    pages.startChecks();
    const first = requests.at(-1)!;
    const before = offsets().length;
    pages.invalidate("row-22");
    expect(first.signal.aborted).toBe(true);
    expect(offsets().slice(before)).toEqual([20]);
    pending.at(-1)!.resolve(page(20));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("ends for another page that does not fit, which a fitting answer cannot make up for", async () => {
    const { pages, arrive, pending, onChecked, offsets } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    pages.want([0]);
    pages.startChecks();
    expect(offsets().slice(-2)).toEqual([0, 20]);
    const [start, disputed] = pending.slice(-2);
    start!.resolve(page(0, { version: "v9" }));
    await vi.waitFor(() => expect(pages.isRefuted).toBe(true));
    disputed!.resolve(page(20));
    await Promise.resolve();
    await Promise.resolve();
    expect(pages.isStale).toBe(true);
    expect(pages.isRefuted).toBe(true);
    expect(onChecked).toHaveBeenCalledOnce();
  });

  test("ends for a lookup that does not fit", async () => {
    const { pages, source, pending, onChecked } = await checking();
    source.locate = vi.fn<NonNullable<PageSource["locate"]>>().mockResolvedValue({
      count: COUNT,
      version: "v9",
      positions: [{ key: "row-700", index: 5 }],
    });
    expect((await pages.locate(["row-700"])).status).toBe("inconsistent");
    expect(pages.isRefuted).toBe(true);
    pending.at(-1)!.resolve(page(20));
    await Promise.resolve();
    await Promise.resolve();
    expect(pages.isStale).toBe(true);
    expect(onChecked).toHaveBeenCalledOnce();
  });

  test("is held for a refresh that reads the list anew, and made again when told to", async () => {
    const { pages, requests, pending } = await checking();
    const first = requests.at(-1)!;
    const holder = {};
    pages.holdChecks(holder);
    expect(first.signal.aborted).toBe(true);
    pending.at(-1)!.resolve(page(20));
    await Promise.resolve();
    await Promise.resolve();
    expect(pages.isStale).toBe(true);
    // Not refuted: it is still to be asked.
    expect(pages.isRefuted).toBe(false);
    pages.releaseChecks(holder);
    pages.startChecks();
    expect(requests.at(-1)).not.toBe(first);
    pending.at(-1)!.resolve(page(20));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("of a list without rows asks for the page that the count was in dispute of", async () => {
    const { pages, offsets, pending } = setup(0);
    // A page that `refresh()` read says one row, under the version that has none.
    expect(pages.stage(1, "v7", [row(1)], 0, "direct")).toBeNull();
    expect(pages.isStale).toBe(true);
    pages.commitOrder(pages.stage(0, "v7", [], 0)!, "v7", []);
    pages.startChecks();
    expect(pages.isStale).toBe(true);
    expect(offsets()).toEqual([0]);
    pending.at(-1)!.resolve(page(0, { rows: [] }, 0));
    await vi.waitFor(() => expect(pages.isStale).toBe(false));
  });

  test("that has failed can be made again by a run that takes the list up", async () => {
    const { pages, source, answers, settled, load, arrive } = setup();
    await arrive(20, page(20, { version: "v8" }));
    restate(pages);
    answers.push(new Error("down"));
    pages.startChecks();
    await settled();
    await Promise.resolve();
    expect(pages.isRefuted).toBe(true);
    const next = new RowPages({
      source,
      pageSize: PAGE_SIZE,
      count: COUNT,
      version: "v7",
      stale: pages.staleness,
      onChange: () => {},
      onStale: () => {},
      onError: () => {},
    });
    const before = load.mock.calls.length;
    next.retry();
    expect(load.mock.calls.slice(before).map(([request]) => request.offset)).toEqual([20]);
  });

  test("what the host stated wrongly stays wrong when the row that it contradicted is let go of", async () => {
    const { pages, arrive } = setup();
    await arrive(0, page(0));
    const wrong = [row(999)];
    expect(pages.stage(COUNT, "v7", wrong, 0)).toBeNull();
    expect(pages.isStale).toBe(true);
    pages.invalidateAll();
    pages.want([]);
    // The same again is as wrong as it was.
    expect(pages.stage(COUNT, "v7", wrong, 0)).toBeNull();
    expect(pages.order.indexOf("row-1")).toBe(0);
    expect(pages.isStale).toBe(true);
  });
});

describe("RowPages.locate in a proposed order", () => {
  const proposal = () => ({ order: new SparseOrder(900), version: "v8" });

  test("learns into that order alone, and tells what is missing", async () => {
    const { pages, source } = setup();
    source.locate = () =>
      Promise.resolve({
        count: 900,
        version: "v8",
        positions: [
          { key: "row-5", index: 700 },
          { key: "gone", missing: true },
        ],
      });
    const target = proposal();
    const result = await pages.locate(["row-5", "gone"], undefined, { target });
    expect(result).toEqual({ status: "located", missing: ["gone"] });
    expect(target.order.indexOf("row-5")).toBe(700);
    expect(pages.order.indexOf("row-5")).toBeUndefined();
    expect(pages.isStale).toBe(false);
  });

  test("asks also for rows that the list knows, and not for those the proposal knows", async () => {
    const { pages, source, arrive } = setup();
    await arrive(0, page(0));
    const asked: string[][] = [];
    source.locate = ({ keys }) => {
      asked.push([...keys]);
      return Promise.resolve({
        count: 900,
        version: "v8",
        positions: keys.map((key, index) => ({ key, index })),
      });
    };
    const target = proposal();
    target.order.learn([{ key: "row-2", index: 80 }]);
    await pages.locate(["row-1", "row-2"], undefined, { target });
    expect(asked).toEqual([["row-1"]]);
  });

  test("an answer of another order than the proposed one makes the list stale", async () => {
    const { pages, source, onStale } = setup();
    source.locate = () =>
      Promise.resolve({ count: 900, version: "v7", positions: [{ key: "a", index: 1 }] });
    const target = proposal();
    expect(await pages.locate(["a"], undefined, { target })).toEqual({
      status: "inconsistent",
      reason: "version",
    });
    expect(target.order.indexOf("a")).toBeUndefined();
    expect(onStale).toHaveBeenCalledWith("version");
  });

  test("stays good when the list learns a page meanwhile, and ends with its signal", async () => {
    const { pages, source, arrive } = setup();
    let answer!: (value: Locations) => void;
    source.locate = () => new Promise((resolve) => (answer = resolve));
    const target = proposal();
    const ending = new AbortController();
    const first = pages.locate(["a"], ending.signal, { target });
    await arrive(0, page(0));
    answer({ count: 900, version: "v8", positions: [{ key: "a", index: 1 }] });
    expect(await first).toEqual({ status: "located", missing: [] });

    const second = pages.locate(["b"], ending.signal, { target });
    ending.abort();
    answer({ count: 900, version: "v8", positions: [{ key: "b", index: 2 }] });
    expect(await second).toEqual({ status: "obsolete" });
    expect(target.order.indexOf("b")).toBeUndefined();
  });
});

describe("RowPages reservation for a refresh", () => {
  test("a reserved page is not asked for by rendering, and its request is given up", () => {
    const { pages, requests, offsets } = setup();
    pages.want([440, 460]);
    expect(offsets()).toEqual([440, 460]);
    pages.reserve(440);
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(requests[1]!.signal.aborted).toBe(false);
    pages.want([440, 460]);
    pages.want([440, 460]);
    expect(offsets()).toEqual([440, 460]);
  });

  test("a page that is released is asked for again when it is wanted", () => {
    const { pages, offsets } = setup();
    pages.reserve(440);
    pages.want([440]);
    expect(offsets()).toEqual([]);
    pages.release(440);
    pages.want([440]);
    expect(offsets()).toEqual([440]);
  });

  test("releasing another offset than the reserved one leaves the reservation", () => {
    const { pages, offsets } = setup();
    pages.reserve(440);
    pages.release(460);
    pages.want([440]);
    expect(offsets()).toEqual([]);
  });

  test("the read of a refresh asks as scrolling does, and is not taken for a page", async () => {
    const { pages, requests, answers, onChange, onStale } = setup();
    answers.push(page(440, { version: "v8" }));
    const signal = new AbortController().signal;
    const read = await pages.read(440, signal);
    expect(read.version).toBe("v8");
    expect(Object.keys(requests[0]!).toSorted()).toEqual(["limit", "offset", "signal"]);
    expect(requests[0]).toMatchObject({ offset: 440, limit: PAGE_SIZE, signal });
    // Nothing of it counts by itself: the refresh decides.
    expect(pages.version).toBe("v7");
    expect(pages.order.at(440)).toBeUndefined();
    expect(onStale).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  test("a read that fails is no failed page: the page is asked for when wanted", async () => {
    const { pages, answers, offsets, onError } = setup();
    answers.push(new Error("down"));
    await expect(pages.read(440, new AbortController().signal)).rejects.toThrow("down");
    expect(onError).not.toHaveBeenCalled();
    pages.want([440]);
    expect(offsets()).toEqual([440, 440]);
  });

  test("a read of a page with too few rows for its count is rejected", async () => {
    const { pages, answers } = setup();
    answers.push(page(440, { rows: rows(441, 450), version: "v8" }));
    await expect(pages.read(440, new AbortController().signal)).rejects.toThrow(TypeError);
  });

  test("a read beyond the end of what the list has become brings no rows", async () => {
    const { pages, answers } = setup();
    answers.push({ rows: [], count: 100, offset: 440, version: "v8" });
    await expect(pages.read(440, new AbortController().signal)).resolves.toMatchObject({
      count: 100,
      rows: [],
    });
  });
});

describe("RowPages.stage for a list that is stale", () => {
  test("what cannot be under the version that is held makes the list stale, and is not taken", () => {
    const { pages, onStale } = setup();
    expect(pages.stage(COUNT - 1, "v7", [], 0)).toBeNull();
    expect(onStale).toHaveBeenCalledExactlyOnceWith("rows");
    expect(pages.isStale).toBe(true);
  });

  test("once stale, the same version with another count is no more of an order than before", () => {
    const { pages, onStale } = setup();
    pages.stage(COUNT - 1, "v7", [], 0);
    expect(pages.stage(COUNT - 1, "v7", rows(1, 20), 0)).toBeNull();
    expect(pages.isStale).toBe(true);
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  test("once stale, rows elsewhere than they are known to be are refused again", async () => {
    const { pages, arrive } = setup();
    await arrive(0, page(0));
    expect(pages.stage(COUNT, "v7", rows(2, 21), 0)).toBeNull();
    expect(pages.stage(COUNT, "v7", rows(2, 21), 0)).toBeNull();
    expect(pages.order.indexOf("row-2")).toBe(1);
  });

  test("once stale, another version is an order to take over", () => {
    const { pages } = setup();
    pages.stage(COUNT - 1, "v7", [], 0);
    const order = pages.stage(COUNT - 1, "v8", rows(1, 20), 0);
    expect(order).not.toBe(pages.order);
    expect(order!.size).toBe(COUNT - 1);
  });
});

describe("RowPages.locate of a row that is known", () => {
  test("an answer that says it is missing contradicts the order, and teaches nothing", async () => {
    const { pages, source, arrive, onStale } = setup();
    await arrive(0, page(0));
    source.locate = vi.fn<NonNullable<PageSource["locate"]>>().mockResolvedValue({
      count: COUNT,
      version: "v7",
      positions: [
        { key: "row-1", missing: true },
        { key: "row-700", index: 699 },
      ],
    });
    const result = await pages.locate(["row-1", "row-700"], undefined, { includeKnown: true });
    expect(result).toEqual({ status: "inconsistent", reason: "rows" });
    expect(pages.order.indexOf("row-700")).toBeUndefined();
    expect(pages.isStale).toBe(true);
    expect(onStale).toHaveBeenCalledExactlyOnceWith("rows");
  });
});

describe("RowPages.locate of two rows", () => {
  test("an answer that has both at one index contradicts itself, and makes the list stale", async () => {
    const { pages, source, arrive, onStale, onLocateError } = setup();
    await arrive(0, page(0));
    source.locate = vi.fn<NonNullable<PageSource["locate"]>>().mockResolvedValue({
      count: COUNT,
      version: "v7",
      positions: [
        { key: "row-700", index: 699 },
        { key: "row-701", index: 699 },
      ],
    });
    const result = await pages.locate(["row-700", "row-701"]);
    expect(result).toEqual({ status: "inconsistent", reason: "rows" });
    expect(pages.order.indexOf("row-700")).toBeUndefined();
    expect(pages.isStale).toBe(true);
    expect(onStale).toHaveBeenCalledExactlyOnceWith("rows");
    expect(onLocateError).not.toHaveBeenCalled();
  });
});

describe("RowPages.locate that is tried again", () => {
  const answer = { count: 900, version: "v8", positions: [{ key: "row-5", index: 700 }] };
  const target = () => ({ order: new SparseOrder(900), version: "v8" });

  test("a lookup that fails once is made again, and nobody is told of the failure", async () => {
    const { pages, source, onLocateError } = setup();
    const locate = vi
      .fn<NonNullable<PageSource["locate"]>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(answer);
    source.locate = locate;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result).toEqual({ status: "located", missing: [] });
    expect(locate).toHaveBeenCalledTimes(2);
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("a lookup that is made again asks whoever looks rows up by then", async () => {
    const { pages, source } = setup();
    const later = vi.fn<NonNullable<PageSource["locate"]>>().mockResolvedValue(answer);
    const first = vi.fn<NonNullable<PageSource["locate"]>>().mockImplementation(() => {
      source.locate = later;
      return Promise.reject(new Error("down"));
    });
    source.locate = first;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result).toEqual({ status: "located", missing: [] });
    expect(first).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(1);
  });

  test("a lookup that would be made again with nobody left to ask is not made", async () => {
    const { pages, source, onLocateError } = setup();
    const first = vi.fn<NonNullable<PageSource["locate"]>>().mockImplementation(() => {
      delete source.locate;
      return Promise.reject(new Error("down"));
    });
    source.locate = first;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result).toEqual({ status: "unsupported" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("a lookup that fails again has failed, and is told of once", async () => {
    const { pages, source, onLocateError } = setup();
    const locate = vi.fn<NonNullable<PageSource["locate"]>>().mockRejectedValue(new Error("down"));
    source.locate = locate;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result.status).toBe("failed");
    expect(locate).toHaveBeenCalledTimes(2);
    expect(onLocateError).toHaveBeenCalledTimes(1);
  });

  test("an answer of another order is never asked for again", async () => {
    const { pages, source, onStale, onLocateError } = setup();
    const locate = vi
      .fn<NonNullable<PageSource["locate"]>>()
      .mockResolvedValue({ ...answer, version: "v9" });
    source.locate = locate;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result.status).toBe("inconsistent");
    expect(locate).toHaveBeenCalledTimes(1);
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(onLocateError).not.toHaveBeenCalled();
  });

  test("an answer that is not well formed is not asked for again", async () => {
    const { pages, source, onLocateError } = setup();
    const locate = vi
      .fn<NonNullable<PageSource["locate"]>>()
      .mockResolvedValue({ count: 900, version: "v8", positions: [] });
    source.locate = locate;
    const result = await pages.locate(["row-5"], undefined, { target: target(), retries: 1 });
    expect(result.status).toBe("failed");
    expect(locate).toHaveBeenCalledTimes(1);
    expect(onLocateError).toHaveBeenCalledTimes(1);
  });

  test("a lookup that is given up between its tries is not made again", async () => {
    const { pages, source } = setup();
    const abort = new AbortController();
    const locate = vi.fn<NonNullable<PageSource["locate"]>>(() => {
      abort.abort();
      return Promise.reject(new Error("down"));
    });
    source.locate = locate;
    const result = await pages.locate(["row-5"], abort.signal, { target: target(), retries: 1 });
    expect(result.status).toBe("obsolete");
    expect(locate).toHaveBeenCalledTimes(1);
  });
});

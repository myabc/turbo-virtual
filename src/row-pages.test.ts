import { describe, expect, test, vi } from "vitest";
import { checkedSource, type Page, type PageRequest, type PageRow } from "./page-loader.ts";
import { OrderConflict } from "./row-order.ts";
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
  const protectedKeys = new Set<string>();
  const pages = new RowPages({
    source: checkedSource(
      () => ({ load }),
      () => {},
    ),
    pageSize: PAGE_SIZE,
    count,
    version: "v7",
    protectedKeys: () => protectedKeys,
    onChange,
    onStale,
    onError,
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
    answers,
    requests,
    pending,
    load,
    onStale,
    onChange,
    onError,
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

  test("a page that fits after a refresh shows the list to be up to date", async () => {
    const { pages, arrive, onStale } = setup();
    await arrive(440, page(440, { version: "v8" }));
    expect(pages.isStale).toBe(true);
    await arrive(460, page(460));
    // From before a refresh it can be an answer from before the change.
    expect(pages.isStale).toBe(true);

    pages.refreshed([], 0);
    await arrive(460, page(460));
    expect(pages.isStale).toBe(false);
    await arrive(480, page(480, { version: "v8" }));
    expect(onStale).toHaveBeenCalledTimes(2);
  });

  test("a page that never fits is reported once, although others do", async () => {
    const { pages, arrive, onStale } = setup();
    await arrive(440, page(440, { version: "v8" }));
    pages.refreshed([], 0);
    await arrive(460, page(460));
    await arrive(440, page(440, { version: "v8" }));
    expect(pages.isStale).toBe(true);
    expect(onStale).toHaveBeenCalledOnce();
  });

  test("a refresh that leaves the order alone keeps rows for display and asks again", async () => {
    const { pages, arrive, answers, offsets, settled } = setup();
    await arrive(440, page(440));
    pages.refreshed(rows(1, 2), 0);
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

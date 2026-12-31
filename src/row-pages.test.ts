import { describe, expect, test, vi } from "vitest";
import { KeyList } from "./key-list.ts";
import type { Page, PageRequest } from "./page-loader.ts";
import { RowPages } from "./row-pages.ts";

const PAGE_SIZE = 2;

/** Pages of a list with keys a, b, c, d and version 1, whose source answers `answer`. */
function setup() {
  const answer = vi.fn<(request: PageRequest) => Promise<Page>>();
  const onStale = vi.fn();
  const onChange = vi.fn();
  const pages = new RowPages({
    source: { load: answer },
    pageSize: PAGE_SIZE,
    keys: new KeyList(["a", "b", "c", "d"]),
    version: "1",
    onChange,
    onStale,
    onError: vi.fn(),
  });
  /** Has the page at `offset` loaded with this answer. */
  const load = async (offset: number, page: Page) => {
    // Fresh rows would not be requested. As at a start from a snapshot: all are stale.
    pages.opened([], true);
    answer.mockResolvedValueOnce(page);
    pages.want([offset]);
    expect(pages.loading).toBe(true);
    await vi.waitFor(() => expect(pages.loading).toBe(false));
  };
  /** Applies a refresh that brings the same keys and version again. */
  const refreshUnchanged = () => {
    pages.refreshed(new KeyList(["a", "b", "c", "d"]), "1", []);
  };
  return { pages, answer, onStale, onChange, load, refreshUnchanged };
}

const page = (keys: string, version: string | null = "1"): Page => ({
  rows: keys.split("").map((key) => ({ key, html: `<li id="${key}"></li>` })),
  version,
});

describe("RowPages", () => {
  test.each([
    ["fits", page("ab"), []],
    ["has another version", page("ab", "2"), [["version"]]],
    ["has another version and other rows", page("bc", "2"), [["version"]]],
    ["has no version", page("ab", null), []],
    ["has no version and other rows", page("bc", null), [["rows"]]],
    ["lacks a row", page("a"), [["rows"]]],
    ["has a row too many", page("abc"), [["rows"]]],
    ["has its rows in another order", page("ba"), [["rows"]]],
    ["is empty", page(""), [["rows"]]],
    [
      "has a key with whitespace",
      { rows: [{ key: "a b", html: '<li id="a b"></li>' }], version: "1" },
      [["rows"]],
    ],
  ])("checks a page that %s", async (_name, answer, reasons) => {
    const { load, onStale } = setup();
    await load(0, answer);
    expect(onStale.mock.calls).toEqual(reasons);
  });

  test("answers the keys of the last refresh", () => {
    const { pages } = setup();
    expect(pages.keys.keys).toEqual(["a", "b", "c", "d"]);
    pages.refreshed(new KeyList(["b", "a"]), "2", []);
    expect(pages.keys.keys).toEqual(["b", "a"]);
  });

  test("reports a stale list once, until it has other keys or another version", async () => {
    const { pages, load, onStale } = setup();
    await load(0, page("ab", "2"));
    await load(2, page("cd", "2"));
    pages.refreshed(new KeyList(["a", "b", "c", "d"]), "1", []);
    await load(0, page("ab", "2"));
    expect(onStale).toHaveBeenCalledTimes(1);

    pages.refreshed(new KeyList(["a", "b", "c", "d"]), "2", []);
    await load(0, page("ab", "3"));
    expect(onStale).toHaveBeenCalledTimes(2);

    pages.refreshed(new KeyList(["b", "a", "c", "d"]), "2", []);
    await load(0, page("ab", "2"));
    expect(onStale).toHaveBeenCalledTimes(3);
  });

  test("reports a change again after one that was undone", async () => {
    const { load, onStale, refreshUnchanged } = setup();
    await load(0, page("ab", "2"));
    // The change was undone before the refresh was served.
    refreshUnchanged();
    await load(0, page("ab"));
    await load(2, page("cd", "3"));
    expect(onStale).toHaveBeenCalledTimes(2);
    refreshUnchanged();
    await load(0, page("ab"));
    // The first change once more, seen in the same page as before.
    await load(2, page("cd"));
    refreshUnchanged();
    await load(0, page("ab", "2"));
    expect(onStale).toHaveBeenCalledTimes(3);
  });

  test("does not take a page from before the refresh for a sign that all is well", async () => {
    const { load, onStale } = setup();
    await load(0, page("ab", "2"));
    await load(2, page("cd"));
    await load(2, page("cd", "2"));
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  test("does not take a page without a version for a sign that all is well", async () => {
    const { load, onStale, refreshUnchanged } = setup();
    await load(0, page("bc", null));
    refreshUnchanged();
    await load(2, page("cd", null));
    await load(2, page("da", null));
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  test("reports a page that never fits once, although others do", async () => {
    const { load, onStale, refreshUnchanged } = setup();
    for (let refresh = 0; refresh < 5; refresh++) {
      await load(0, page("ab"));
      await load(2, page("c"));
      refreshUnchanged();
    }
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  test("keeps the rows it knows of a page that does not fit", async () => {
    const { pages, load } = setup();
    await load(0, page("xb", "2"));
    expect(pages.get("b")).toBe('<li id="b"></li>');
    expect(pages.get("x")).toBeUndefined();
    expect(pages.unavailable("a")).toBe(true);
  });

  test("confirms the rows of a page only once it is known to fit", async () => {
    const { pages, load, onStale, onChange } = setup();
    await load(0, page("ab", "2"));
    expect(onStale.mock.invocationCallOrder[0]).toBeLessThan(onChange.mock.invocationCallOrder[0]!);
    expect(pages.isConfirmed("a")).toBe(false);
    expect(pages.unavailable("a")).toBe(true);

    pages.refreshed(new KeyList(["b", "a", "c", "d"]), "2", []);
    // Not confirmed yet, but its page is about to be requested.
    expect(pages.isConfirmed("a")).toBe(false);
    expect(pages.unavailable("a")).toBe(false);
    await load(0, page("ba", "2"));
    expect(pages.isConfirmed("a")).toBe(true);
  });

  test("confirms no row once any page has shown the keys to be out of date", async () => {
    const { pages, load } = setup();
    await load(0, page("ab"));
    expect(pages.isConfirmed("b")).toBe(true);
    await load(2, page("cd", "2"));
    expect(pages.isConfirmed("b")).toBe(false);
    expect(pages.isRefuted).toBe(true);

    pages.refreshed(new KeyList(["a", "c", "d"]), "2", []);
    expect(pages.isRefuted).toBe(false);
    expect(pages.isConfirmed("a")).toBe(true);
  });

  test("leaves it open after a refresh that brings the same, until a page has come", async () => {
    const { pages, answer, load, onStale, refreshUnchanged } = setup();
    await load(0, page("ab", "2"));
    refreshUnchanged();
    expect(pages.isRefuted).toBe(true);
    answer.mockResolvedValueOnce(page("ab"));
    pages.want([0]);
    expect(pages.isRefuted).toBe(false);
    expect(pages.isConfirmed("a")).toBe(false);
    await vi.waitFor(() => expect(pages.isConfirmed("a")).toBe(true));

    await load(2, page("cd", "3"));
    refreshUnchanged();
    await load(0, page("ab"));
    // Not reported again, but no less a sign of a change.
    await load(2, page("cd", "3"));
    expect(onStale).toHaveBeenCalledTimes(2);
    expect(pages.isConfirmed("a")).toBe(false);
    expect(pages.isRefuted).toBe(true);
  });

  test("requests the rows of a refresh that may be from before the change", async () => {
    const { pages, answer, load } = setup();
    await load(0, page("ab", "2"));
    // The same keys and version again: the list stays stale, and these rows prove nothing.
    pages.refreshed(new KeyList(["a", "b", "c", "d"]), "1", page("ab").rows);
    expect(pages.get("a")).toBe('<li id="a"></li>');
    answer.mockResolvedValueOnce(page("ab"));
    pages.want([0]);
    expect(pages.loading).toBe(true);
    await vi.waitFor(() => expect(pages.loading).toBe(false));
  });

  test("takes the rows of a refresh that brings other keys as they are", () => {
    const { pages } = setup();
    pages.refreshed(new KeyList(["b", "a", "c", "d"]), "2", page("ba").rows);
    expect(pages.isConfirmed("a")).toBe(true);
    pages.want([0]);
    expect(pages.loading).toBe(false);
  });

  test("takes a page of another source for a sign that all is well", async () => {
    const { pages, load } = setup();
    await load(0, page("ab", "2"));
    pages.sourceChanged();
    await load(0, page("ab"));
    expect(pages.isConfirmed("a")).toBe(true);
  });

  type Setup = ReturnType<typeof setup>;
  const never = () => new Promise<Page>(() => {});
  /** Has the page of "a" fail, while any other page wanted stays on its way. */
  const fail = async ({ pages, answer, onChange }: Setup, offsets = [0]) => {
    onChange.mockClear();
    answer.mockImplementation(({ offset }) =>
      offset === 0 ? Promise.reject(new Error()) : never(),
    );
    pages.want(offsets);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
  };
  /** A list found stale by a page without "a", and still so after a refresh. */
  const staleAfterRefresh = async ({ load, refreshUnchanged }: Setup) => {
    await load(0, page("b", "2"));
    refreshUnchanged();
  };

  type Arrange = (list: Setup) => void | Promise<void>;
  type Prospect = "confirmed" | "hopeless" | "may still come";

  test.each<[row: string, arrange: Arrange, prospect: Prospect]>([
    ["held, from a page that fits", ({ load }) => load(0, page("ab")), "confirmed"],
    [
      // As it is today: https://github.com/myabc/turbo-virtual/issues/46
      "held, and on its way again after a refresh",
      async ({ pages, answer, load, refreshUnchanged }) => {
        await load(0, page("ab"));
        refreshUnchanged();
        answer.mockImplementation(never);
        pages.want([0]);
      },
      "confirmed",
    ],
    [
      "held, but its page failed when requested again",
      async (list) => {
        await list.load(0, page("ab"));
        list.refreshUnchanged();
        await fail(list);
      },
      "confirmed",
    ],
    ["not held, and never requested", () => {}, "may still come"],
    ["not held, as its page failed", (list) => fail(list), "hopeless"],
    ["not held, as its page came without it", ({ load }) => load(0, page("b")), "hopeless"],
    ["held from a page that did not fit", ({ load }) => load(0, page("ab", "2")), "hopeless"],
    [
      "held, but in a list that another page has shown to be stale",
      async ({ load }) => {
        await load(0, page("ab"));
        await load(2, page("cd", "2"));
      },
      "hopeless",
    ],
    [
      "on its way, in a list still stale after a refresh",
      async (list) => {
        await staleAfterRefresh(list);
        list.answer.mockImplementation(never);
        list.pages.want([0]);
      },
      "may still come",
    ],
    [
      "failed, in a list still stale after a refresh, with another page on its way",
      async (list) => {
        await staleAfterRefresh(list);
        await fail(list, [0, 2]);
        expect(list.pages.loading).toBe(true);
      },
      "hopeless",
    ],
    [
      "missing from its page, in a list still stale after a refresh, with another page on its way",
      async (list) => {
        await staleAfterRefresh(list);
        list.onChange.mockClear();
        list.answer.mockImplementation(({ offset }) =>
          offset === 0 ? Promise.resolve(page("b")) : never(),
        );
        list.pages.want([0, 2]);
        await vi.waitFor(() => expect(list.onChange).toHaveBeenCalled());
        expect(list.pages.loading).toBe(true);
        expect(list.pages.isRefuted).toBe(false);
      },
      "hopeless",
    ],
    ["not on its way, in a list still stale after a refresh", staleAfterRefresh, "hopeless"],
  ])("tells what a reveal can expect of a row that is %s", async (_name, arrange, prospect) => {
    const list = setup();
    await arrange(list);
    expect(list.pages.isConfirmed("a")).toBe(prospect === "confirmed");
    expect(list.pages.isHopeless("a", false)).toBe(prospect === "hopeless");
    expect(list.pages.isHopeless("a", true)).toBe(false);
  });

  test("has no row that is not in the list, whether the first page has failed or not", async () => {
    const list = setup();
    expect(list.pages.unavailable("x")).toBe(true);
    await fail(list);
    expect(list.pages.unavailable("x")).toBe(true);
  });

  test.each<[when: string, answered: string, isBeingRefreshed: boolean]>([
    // The refresh decides, whatever the list is like.
    ["while a refresh is to come", "1", true],
    // That the list is out of date decides, whatever can be had of the row.
    ["in a list known to be stale", "2", false],
  ])("does not keep a row for being asked about %s", async (_name, answered, isBeingRefreshed) => {
    const keys = Array.from({ length: 26 }, (_, index) => `k${index}`);
    const rows = keys.map((key) => ({ key, html: `<li id="${key}"></li>` }));
    const pages = new RowPages({
      source: {
        load: async ({ offset }) => ({ rows: rows.slice(offset, offset + 2), version: answered }),
      },
      pageSize: 2,
      keys: new KeyList(keys),
      version: "1",
      onChange: vi.fn(),
      onStale: vi.fn(),
      onError: vi.fn(),
    });
    const load = async (index: number) => {
      pages.want([index]);
      await vi.waitFor(() => expect(pages.loading).toBe(false));
    };
    // With the page that comes next, as many as are kept beside one mounted row: ten
    // pages, and that row.
    pages.opened(rows.slice(0, 19), false);
    await load(22);
    expect(pages.isStale).toBe(answered !== "1");
    expect(pages.isHopeless("k0", isBeingRefreshed)).toBe(!isBeingRefreshed);
    await load(24);
    expect(pages.get("k24")).toBeDefined();
    expect(pages.get("k0")).toBeUndefined();
  });

  test("ignores the invalidation of a row it does not have", () => {
    const { pages, answer } = setup();
    answer.mockReturnValue(new Promise(() => {}));
    pages.want([0]);
    pages.invalidate("x");
    pages.want([0]);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  test("invalidating the first row supersedes only its page", () => {
    const { pages, answer } = setup();
    answer.mockReturnValue(new Promise(() => {}));
    pages.want([0, 2]);
    const [first, second] = answer.mock.calls.map(([request]) => request);

    pages.invalidate("a");
    expect(first!.signal.aborted).toBe(true);
    expect(second!.signal.aborted).toBe(false);

    pages.want([0, 2]);
    expect(answer.mock.calls.map(([request]) => request.offset)).toEqual([0, 2, 0]);
  });
});

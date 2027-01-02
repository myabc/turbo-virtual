import { expect, type Page, test } from "@playwright/test";
import type {
  Page as RowsPage,
  PageSource,
  RefreshResult,
  TurboVirtualListElement,
} from "../../src/index.ts";
import { expectPlace, type Fixture, goTo, type ListOptions, openList } from "./helpers.ts";

const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform", locate: true };

declare global {
  interface Window {
    /** Events of the lists since {@link watchEvents}: name, id of the host, and detail. */
    refreshEvents: Array<[name: string, host: string, detail: unknown]>;
    /** How calls of `refresh()` ended, in the order they were made; null until then. */
    refreshResults: Array<RefreshResult["status"] | null>;
    refreshLog: string[];
    /** Whether a source of a test holds every page from now on. */
    holdsLoads?: boolean;
    inner?: Promise<RefreshResult>;
    /** The page that {@link disputeNextPage} has answer wrongly once, and its requests. */
    disputed: {
      offset: number | null;
      /** Requests for it since the wrong answer, but for the one that `refresh()` reads. */
      asked: number;
      open: number;
      mostOpen: number;
      isHeld: boolean;
      release(): void;
      /** Called as each of those requests is made, with its number. */
      onAsked(nth: number): void;
      /** Set before a call of `refresh()`: its first page is the one that it reads. */
      skipsNext: boolean;
      /** Whether the next page that is asked for is the one to answer wrongly. */
      isArmed: boolean;
    };
  }
}

/** Notes every event of the lists from now on, as it arrives at the document. */
const watchEvents = (page: Page) =>
  page.evaluate(() => {
    window.refreshEvents = [];
    window.refreshResults = [];
    for (const name of ["refreshed", "stale", "error", "locate-error"]) {
      document.addEventListener(`turbo-virtual:${name}`, (event) => {
        const detail = { ...(event as CustomEvent<Record<string, unknown>>).detail };
        // An error does not cross to the test as it is.
        if ("error" in detail) detail["error"] = String(detail["error"]);
        window.refreshEvents.push([name, (event.target as Element).id, detail]);
      });
    }
  });

const events = (page: Page) => page.evaluate(() => window.refreshEvents);
const eventNames = async (page: Page) => (await events(page)).map(([name]) => name);
const results = (page: Page) => page.evaluate(() => window.refreshResults);

/** Calls `refresh()` and waits for how it ends. */
const refreshed = (list: Fixture["list"]) =>
  list.evaluate(async (host: TurboVirtualListElement) => (await host.refresh()).status);

/** Calls `refresh()` without waiting: how it ends is in {@link results}. */
const startRefresh = (list: Fixture["list"]) =>
  list.evaluate((host: TurboVirtualListElement) => {
    const at = window.refreshResults.push(null) - 1;
    void (async () => {
      window.refreshResults[at] = (await host.refresh()).status;
    })();
  });

const frames = (page: Page, count = 3) =>
  page.evaluate(async (count) => {
    for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
  }, count);

const committed = (list: Fixture["list"]) =>
  list.evaluate((host: TurboVirtualListElement) => ({
    count: host.count,
    version: host.version,
    attributes: [host.getAttribute("count"), host.getAttribute("version")],
  }));

/** Requests to the fixture for pages and for lookups from now on. */
function watch(page: Page): { pages: number[]; lookups: URL[] } {
  const seen = { pages: [] as number[], lookups: [] as URL[] };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("locate")) seen.lookups.push(url);
    else if (url.pathname === "/rows") seen.pages.push(Number(url.searchParams.get("offset")));
  });
  return seen;
}

const held = async ({ admin }: Fixture) => (await admin("state")).held;

test.describe("a refresh of the list alone", () => {
  for (const turbo of [true, false]) {
    test(`brings new content with one request, ${turbo ? "with" : "without"} Turbo`, async ({
      page,
    }) => {
      const seen = watch(page);
      const fixture = await openList(page, { ...cards, turbo });
      const { admin, list, row } = fixture;
      await goTo(page, "row-500", 25);
      await watchEvents(page);
      const { count, version } = await admin("bump", { id: "row-501" });
      seen.pages.length = 0;
      seen.lookups.length = 0;

      expect(await refreshed(list)).toBe("committed");
      await expect(row("row-501").locator(".t")).toHaveText("cards row-501 rev 1");
      await expectPlace(page, "row-500", 25);
      // The page where the reader is, and then the rest of what is in view.
      expect(seen.pages[0]).toBe(480);
      expect(seen.pages.every((offset) => offset >= 480 && offset <= 520)).toBe(true);
      expect(seen.lookups).toEqual([]);
      expect(await events(page)).toEqual([["refreshed", "list", { count, version }]]);
      expect(await committed(list)).toEqual({
        count,
        version,
        attributes: [String(count), version],
      });
    });
  }

  test("takes another order over, with the reader and a draft where they were", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, cards);
    const { admin, list, row } = fixture;
    await goTo(page, "row-9000");
    const input = row("row-9000").locator("input");
    await input.fill("unsent draft");
    const draft = await input.elementHandle();
    await goTo(page, "row-300", 15);
    await expect(input).toBeFocused();
    await watchEvents(page);
    const before = await committed(list);
    seen.lookups.length = 0;
    seen.pages.length = 0;

    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    expect(next.version).not.toBe(before.version);
    expect(await refreshed(list)).toBe("committed");

    await expectPlace(page, "row-300", 15);
    await expect(row("row-300")).toHaveAttribute("data-index", "298");
    expect(await input.evaluate((element, old) => element === old, draft)).toBe(true);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("unsent draft");
    // The page of the reader, then one batch for what was not in it.
    expect(seen.pages[0]).toBe(280);
    expect(seen.lookups).toHaveLength(1);
    expect(seen.lookups[0]!.searchParams.get("locate")!.split(" ")).toContain("row-9000");
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
    // The host says what the list has, and saying so proposes nothing.
    await frames(page);
    expect(await committed(list)).toEqual({
      count: next.count,
      version: next.version,
      attributes: [String(next.count), next.version],
    });
    expect(await eventNames(page)).toEqual(["refreshed"]);
    await fixture.expectKeysMatchServer();
  });

  test("never shows the old rows against the new order", async ({ page }) => {
    const fixture = await openList(page, {
      n: 2000,
      pageSize: 32,
      heightProfile: "variable",
      locate: true,
    });
    const { admin, list, row } = fixture;
    await goTo(page, "row-201", 20);
    await admin("move", { from: 200, to: 1800 });
    const samples = await list.evaluate(async (host: TurboVirtualListElement) => {
      const seen: Array<[index: string | null, above: number]> = [];
      let isDone = false;
      const sample = () => {
        const row = document.getElementById("row-201");
        if (row) {
          const edge = host.getBoundingClientRect().top + host.clientTop;
          seen.push([
            row.getAttribute("data-index"),
            Math.round(edge - row.getBoundingClientRect().top),
          ]);
        } else seen.push([null, Number.NaN]);
        if (!isDone) requestAnimationFrame(sample);
      };
      sample();
      await host.refresh();
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      isDone = true;
      return seen;
    });
    // In every frame the row is where the reader had it: under its old index, then its new.
    expect(samples.every(([, above]) => above === 20)).toBe(true);
    expect(new Set(samples.map(([index]) => index))).toEqual(new Set(["200", "1800"]));
    await expect(row("row-201")).toHaveAttribute("data-index", "1800");
    await expectPlace(page, "row-201", 20);
    await fixture.expectKeysMatchServer();
  });

  test("follows a list to nothing and back", async ({ page }) => {
    const fixture = await openList(page, { ...cards, n: 2000 });
    const { admin, list, row } = fixture;
    await goTo(page, "row-1900");
    await watchEvents(page);
    await admin("empty");
    expect(await refreshed(list)).toBe("committed");
    expect(await committed(list)).toMatchObject({
      count: 0,
      attributes: ["0", expect.any(String)],
    });
    await expect(list.locator("[data-turbo-virtual-list] > *")).toHaveCount(0);

    const next = await admin("reset", { n: 300 });
    expect(await refreshed(list)).toBe("committed");
    expect(await committed(list)).toMatchObject({ count: 300, version: next.version });
    await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
    expect(await eventNames(page)).toEqual(["refreshed", "refreshed"]);
    await fixture.expectKeysMatchServer();
  });

  test("lands in what is left of a list that has shrunk past the reader", async ({ page }) => {
    const fixture = await openList(page, { ...cards, n: 2000 });
    const { admin, list } = fixture;
    await goTo(page, "row-1900");
    await watchEvents(page);
    const next = await admin("reset", { n: 300 });
    expect(await refreshed(list)).toBe("committed");
    expect(await committed(list)).toMatchObject({ count: 300, version: next.version });
    await expect(fixture.row("row-300").locator(".t")).toHaveText("cards row-300 rev 0");
    expect(await eventNames(page)).toEqual(["refreshed"]);
    await fixture.expectKeysMatchServer();
  });

  test("asks a source of the application as scrolling does, and takes its order", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await goTo(page, "row-300", 15);
    const control = await list.evaluateHandle((host: TurboVirtualListElement) => {
      const http = host.source!;
      const requests: string[] = [];
      const source: PageSource = {
        load(request) {
          requests.push(Object.keys(request).toSorted().join(","));
          return http.load(request);
        },
      };
      host.source = source;
      return requests;
    });
    await expect(fixture.row("row-300").locator(".t")).toBeAttached();
    await frames(page, 5);
    await watchEvents(page);
    const scrolled = await control.evaluate((requests) => requests.splice(0));
    expect(new Set(scrolled)).toEqual(new Set(["hostId,limit,offset,signal"]));

    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    expect(await refreshed(list)).toBe("committed");
    expect(await committed(list)).toMatchObject({ count: next.count, version: next.version });
    await expectPlace(page, "row-300", 15);
    expect(new Set(await control.evaluate((requests) => requests))).toEqual(
      new Set(["hostId,limit,offset,signal"]),
    );
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });
});

test.describe("how a call of refresh() ends", () => {
  test("disconnected, on an element that is not in the document", async ({ page }) => {
    const { list } = await openList(page, cards);
    await watchEvents(page);
    const status = await list.evaluate(async (host: TurboVirtualListElement) => {
      const parent = host.parentElement!;
      host.remove();
      const result = await host.refresh();
      parent.append(host);
      return result.status;
    });
    expect(status).toBe("disconnected");
    expect(await eventNames(page)).toEqual([]);
  });

  test("disconnected, when the element leaves while the page is read; a late answer counts for nothing", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, list, row } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    await admin("bump", { id: "row-501" });
    await admin("hold");
    await startRefresh(list);
    await expect.poll(() => held(fixture)).toBe(1);
    await list.evaluate((host) => {
      const parent = host.parentElement!;
      const next = host.nextSibling;
      host.remove();
      parent.insertBefore(host, next);
    });
    expect(await results(page)).toEqual(["disconnected"]);
    await admin("release");
    await frames(page, 5);
    expect(await results(page)).toEqual(["disconnected"]);
    expect(await eventNames(page)).toEqual([]);
    // The list is on its own way again, and takes a refresh of its own.
    expect(await refreshed(list)).toBe("committed");
    await goTo(page, "row-501");
    await expect(row("row-501").locator(".t")).toHaveText("cards row-501 rev 1");
  });

  test("disconnected still, when who hears of it puts the element back", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    await list.evaluate((host: TurboVirtualListElement) => {
      const http = host.source!;
      const parent = host.parentElement!;
      host.source = {
        load(request) {
          request.signal.addEventListener("abort", () => {
            if (!host.isConnected) parent.append(host);
          });
          return http.load(request);
        },
        locate: (request) => http.locate!(request),
      };
    });
    await frames(page, 5);
    await admin("hold");
    await startRefresh(list);
    await expect.poll(() => held(fixture)).toBeGreaterThan(0);
    await list.evaluate((host) => host.remove());
    expect(await results(page)).toEqual(["disconnected"]);
    await admin("release");
    await expect(list).toBeAttached();
    // The run that began with the element put back is whole, and takes a refresh of its own.
    expect(await refreshed(list)).toBe("committed");
    expect(await results(page)).toEqual(["disconnected"]);
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("superseded by a later call, which is the one that counts", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list, row } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    const { count, version } = await admin("bump", { id: "row-501" });
    await admin("hold");
    await startRefresh(list);
    await expect.poll(() => held(fixture)).toBe(1);
    await startRefresh(list);
    expect(await results(page)).toEqual(["superseded", null]);
    await admin("release");
    await expect.poll(() => results(page)).toEqual(["superseded", "committed"]);
    await expect(row("row-501").locator(".t")).toHaveText("cards row-501 rev 1");
    expect(await events(page)).toEqual([["refreshed", "list", { count, version }]]);
  });

  test("superseded still, when the later call fails", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    const before = await committed(list);
    await admin("move", { from: 100, to: 6000 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    await page.route(
      (url) => url.pathname === "/rows" && url.searchParams.get("offset") === "480",
      async (route) => {
        if (++reads === 1) {
          await gate;
          await route.fallback();
        } else await route.fulfill({ status: 500 });
      },
      { times: 2 },
    );
    await startRefresh(list);
    await expect.poll(() => reads).toBe(1);
    await startRefresh(list);
    await expect.poll(() => results(page)).toEqual(["superseded", "failed"]);
    release();
    await frames(page, 5);
    expect(await results(page)).toEqual(["superseded", "failed"]);
    expect(await committed(list)).toEqual(before);
    expect(await eventNames(page)).toEqual(["error"]);
  });

  test("superseded by a morph that starts later", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list, refresh } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    await admin("hold");
    await startRefresh(list);
    await expect.poll(() => held(fixture)).toBe(1);
    await refresh();
    expect(await results(page)).toEqual(["superseded"]);
    await admin("release");
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expectPlace(page, "row-500", 25);
    expect(await results(page)).toEqual(["superseded"]);
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
  });

  test("committed, when it is called in the middle of a morph: the morph counts for nothing", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, list, refresh } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    await list.evaluate((host: TurboVirtualListElement) => {
      // As Turbo is about to change the host: the element has heard of the morph by then.
      host.addEventListener(
        "turbo:before-morph-attribute",
        () => {
          const at = window.refreshResults.push(null) - 1;
          void (async () => {
            window.refreshResults[at] = (await host.refresh()).status;
          })();
        },
        { once: true },
      );
    });
    await refresh();
    await expect.poll(() => results(page)).toEqual(["committed"]);
    expect(await committed(list)).toEqual({
      count: next.count,
      version: next.version,
      attributes: [String(next.count), next.version],
    });
    await expectPlace(page, "row-500", 25);
    await frames(page, 5);
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
  });

  for (const [what, act] of [
    [
      "another source",
      (host: TurboVirtualListElement) => {
        const http = host.source!;
        host.source = {
          load: (request) => http.load(request),
          locate: (request) => http.locate!(request),
        };
      },
    ],
    [
      "another src",
      (host: TurboVirtualListElement) =>
        host.setAttribute("src", `${host.getAttribute("src")}&again=1`),
    ],
    [
      "another list in the element",
      (host: TurboVirtualListElement) => {
        const list = host.querySelector("[data-turbo-virtual-list]")!;
        list.replaceWith(list.cloneNode(true));
      },
    ],
  ] as const) {
    test(`superseded by ${what}`, async ({ page }) => {
      const fixture = await openList(page, cards);
      const { admin, list } = fixture;
      await goTo(page, "row-500", 25);
      await watchEvents(page);
      await admin("bump", { id: "row-501" });
      await admin("hold");
      await startRefresh(list);
      await expect.poll(() => held(fixture)).toBe(1);
      await list.evaluate(act);
      await expect.poll(() => results(page)).toEqual(["superseded"]);
      await admin("release");
      await frames(page, 5);
      expect(await results(page)).toEqual(["superseded"]);
      expect(await eventNames(page)).toEqual([]);
      // Nothing is kept from asking for the page that the refresh read.
      await goTo(page, "row-501");
      await expect(fixture.row("row-501").locator(".t")).toHaveText("cards row-501 rev 1");
      expect(await refreshed(list)).toBe("committed");
    });
  }

  test("failed, with one error; the next call works without a retry", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list, row } = fixture;
    await goTo(page, "row-500", 25);
    await watchEvents(page);
    const before = await committed(list);
    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    await admin("fail", { count: 1 });
    expect(await refreshed(list)).toBe("failed");
    expect(await events(page)).toEqual([
      ["error", "list", { offset: 480, error: expect.stringContaining("500") }],
    ]);
    expect(await committed(list)).toEqual(before);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);
    await expectPlace(page, "row-500", 25);

    expect(await refreshed(list)).toBe("committed");
    expect(await committed(list)).toMatchObject({ version: next.version });
    await expect(row("row-500")).toHaveAttribute("data-index", "498");
    expect(await eventNames(page)).toEqual(["error", "refreshed"]);
  });

  test("failed, for a page that a source of the application has wrong", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await goTo(page, "row-500", 25);
    const before = await committed(list);
    await list.evaluate((host: TurboVirtualListElement) => {
      const http = host.source!;
      let isRefreshing = false;
      const refresh = host.refresh.bind(host);
      host.refresh = () => {
        isRefreshing = true;
        return refresh();
      };
      host.source = {
        async load(request) {
          const page = await http.load(request);
          if (!isRefreshing) return page;
          isRefreshing = false;
          // Another order, with fewer rows than its count calls for.
          return { ...page, version: "v-short", rows: page.rows.slice(0, 5) };
        },
      };
    });
    await expect(fixture.row("row-500").locator(".t")).toBeAttached();
    await frames(page, 5);
    await watchEvents(page);
    expect(await refreshed(list)).toBe("failed");
    expect(await committed(list)).toEqual(before);
    expect(await eventNames(page)).toEqual(["error"]);
    await expectPlace(page, "row-500", 25);
  });

  test("failed, when it supersedes a morph that waits: the host says again what the list has", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, list, refresh, row } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    const before = await committed(list);
    await admin("holdlookups");
    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(async () => (await admin("state")).heldLookups).toBe(1);
    expect(await committed(list)).toEqual({
      count: before.count,
      version: before.version,
      attributes: [String(next.count), next.version],
    });

    await admin("fail", { count: 1 });
    expect(await refreshed(list)).toBe("failed");
    expect(await committed(list)).toEqual(before);
    await admin("releaselookups");
    await frames(page, 5);
    // The morph stays given up, though what came first after it has failed.
    expect(await committed(list)).toEqual(before);
    expect(await eventNames(page)).toEqual(["error"]);
    await expectPlace(page, "row-300", 15);
    await expect(row("row-9000").locator("input")).toHaveValue("unsent");
  });
});

test.describe("the page that a refresh reads", () => {
  /** A source that holds every page until it is let through, and notes what happens to each. */
  async function openGated(page: Page) {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await watchEvents(page);
    const control = await list.evaluateHandle((host: TurboVirtualListElement) => {
      const http = host.source!;
      const state = {
        log: [] as string[],
        /** Lets the nth load of all through, with the page as the server has it then. */
        open: [] as Array<() => void>,
        fail: [] as Array<() => void>,
        /** The offset of the nth load of all, whatever has been taken out of the log. */
        offsets: [] as number[],
        /** Set by {@link openAll}: whatever is asked for from then on is not held. */
        isOpen: false,
      };
      window.refreshLog = state.log;
      const source: PageSource = {
        async load(request) {
          const at = state.open.length;
          state.offsets[at] = request.offset;
          state.log.push(`load ${request.offset}`);
          request.signal.addEventListener("abort", () => state.log.push(`abort ${request.offset}`));
          // Whether or not it is still wanted: this source does not heed the signal.
          await new Promise<void>((resolve, reject) => {
            state.open[at] = resolve;
            state.fail[at] = () => reject(new Error("down"));
            if (state.isOpen) resolve();
          });
          return http.load({ ...request, signal: new AbortController().signal });
        },
        locate: (request) => http.locate!(request),
      };
      host.source = source;
      return state;
    });
    const log = () => control.evaluate((state) => [...state.log]);
    /**
     * Lets every load through, and those that are yet to be asked for: a commit gives up
     * what scrolling had asked for and asks again, at a time that is the browser's.
     */
    const openAll = () =>
      control.evaluate((state) => {
        state.isOpen = true;
        for (const open of state.open) open();
      });
    return { ...fixture, control, log, openAll };
  }

  test("refresh takes over offset 440", async ({ page }) => {
    const { list, control, log, openAll, row } = await openGated(page);
    await control.evaluate((state) => state.log.splice(0));
    // Rows 441 to 460 and on: two pages are wanted, and neither comes.
    await list.evaluate((host) => {
      host.scrollTop = 452 * 88;
    });
    await expect.poll(log).toEqual(expect.arrayContaining(["load 440", "load 460"]));
    await frames(page, 5);
    const first = (await log()).filter((line) => /4[46]0$/.test(line));
    expect(first).toEqual(["load 440", "load 460"]);

    await startRefresh(list);
    await frames(page, 5);
    // The request of scrolling is given up before the refresh asks, and nobody asks beside it.
    expect((await log()).filter((line) => /4[46]0$/.test(line))).toEqual([
      "load 440",
      "load 460",
      "abort 440",
      "load 440",
    ]);
    // The page that was given up comes all the same, and counts for nothing.
    const opened = await control.evaluate((state) => {
      // The first of the two for that page: the one that scrolling asked for.
      const at = state.offsets.indexOf(440);
      state.open[at]!();
      return [at, state.offsets.lastIndexOf(440)];
    });
    expect(opened[0]).toBeLessThan(opened[1]!);
    await frames(page, 5);
    await expect(row("row-441").locator(".t")).toHaveCount(0);
    expect(await results(page)).toEqual([null]);

    await openAll();
    await expect.poll(() => results(page)).toEqual(["committed"]);
    await expect(row("row-453").locator(".t")).toHaveText("cards row-453 rev 0");
    await expect(row("row-461").locator(".t")).toHaveText("cards row-461 rev 0");
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("is asked for by scrolling again, once a refresh has failed to read it", async ({
    page,
  }) => {
    const { list, control, log, openAll, row } = await openGated(page);
    await list.evaluate((host) => {
      host.scrollTop = 452 * 88;
    });
    await expect.poll(log).toEqual(expect.arrayContaining(["load 440", "load 460"]));
    await control.evaluate((state) => state.log.splice(0));
    await startRefresh(list);
    await expect.poll(log).toContain("load 440");
    const loads = async () => (await log()).filter((line) => line === "load 440").length;
    expect(await loads()).toBe(1);
    // The read of the refresh is the last load so far.
    await control.evaluate((state) => state.fail.at(-1)!());
    await expect.poll(() => results(page)).toEqual(["failed"]);
    // Without anything from the reader: one request, which is not the failed one again.
    await expect.poll(loads).toBe(2);
    await frames(page, 5);
    expect(await loads()).toBe(2);
    expect(await events(page)).toEqual([["error", "list", { offset: 440, error: "Error: down" }]]);
    await openAll();
    await expect(row("row-453").locator(".t")).toHaveText("cards row-453 rev 0");
    expect(await eventNames(page)).toEqual(["error"]);
  });
});

test("a refresh that follows the end over to another page keeps what the first page showed", async ({
  page,
}) => {
  // Without lookup: only the pages can tell that a pinned row is still in the list.
  const fixture = await openList(page, { kind: "thread", n: 20, pageSize: 20 });
  const { admin, list } = fixture;
  const pinned = await list.evaluate((host) => {
    const rows = host.querySelectorAll("[data-turbo-virtual-list] > [id]");
    const last = rows[rows.length - 1]!;
    last.setAttribute("data-turbo-virtual-pin", "");
    return last.id;
  });
  const { count, version, keys } = await admin("append");
  expect(count).toBe(21);
  const status = await list.evaluate(async (host: TurboVirtualListElement) => {
    const late = new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 3000));
    return Promise.race([host.refresh().then(({ status }) => status), late]);
  });
  expect(status).toBe("committed");
  expect(await committed(list)).toMatchObject({ count, version });
  await expect(fixture.row(pinned)).toHaveAttribute("data-index", String(keys.indexOf(pinned)));
  await expect(fixture.row(keys.at(-1)!)).toBeVisible();
});

test("a refresh whose pages state one version with two counts takes nothing over", async ({
  page,
}) => {
  const fixture = await openList(page, { kind: "thread", n: 20, pageSize: 20 });
  const { admin, list } = fixture;
  const before = await committed(list);
  const pinned = await list.evaluate((host) => {
    const rows = host.querySelectorAll("[data-turbo-virtual-list] > [id]");
    const last = rows[rows.length - 1]!;
    last.setAttribute("data-turbo-virtual-pin", "");
    return last.id;
  });
  const draft = fixture.row(pinned).locator("input");
  await draft.fill("unsent");
  const field = await draft.elementHandle();
  // In place before the list changes, and left to read what the list asks of it: a
  // render that asks for a page between the reads of the refresh would be counted.
  await list.evaluate(async (host: TurboVirtualListElement) => {
    const server = host.source!;
    const probe = { isCounting: false, reads: 0, version: "" };
    Object.assign(host, { probe });
    let asked = 0;
    let answered = 0;
    host.source = {
      async load(request) {
        // By when it is asked: what was asked before the refresh is not of it.
        const isCounted = probe.isCounting;
        asked++;
        const first = await server.load(request).finally(() => answered++);
        if (!isCounted) return first;
        // Each is a page as a page has to be. The first has 21 rows under its version,
        // and those after it have none under the same.
        if (++probe.reads === 1) return first;
        probe.version = first.version;
        return { count: 0, version: probe.version, offset: request.offset, rows: [] };
      },
      // And a lookup that goes by the last of them: no row is in a list of none.
      locate: ({ keys }) =>
        Promise.resolve({
          count: 0,
          version: probe.version,
          positions: keys.map((key) => ({ key, missing: true as const })),
        }),
    };
    // Until the list has what it wanted of the new source, and wants no more.
    for (let quiet = 0; quiet < 5;) {
      // oxlint-disable-next-line no-await-in-loop -- one frame after the other
      await new Promise(requestAnimationFrame);
      quiet = asked > 0 && asked === answered ? quiet + 1 : 0;
    }
  });
  await admin("append");
  await watchEvents(page);
  const result = await list.evaluate(async (host: TurboVirtualListElement) => {
    const { probe } = host as unknown as { probe: { isCounting: boolean; reads: number } };
    probe.isCounting = true;
    const { status } = await host.refresh();
    return { status, reads: probe.reads, stale: host.stale };
  });
  expect(result).toEqual({ status: "failed", reads: 3, stale: true });
  expect(await eventNames(page)).toEqual(["stale"]);
  expect(await committed(list)).toEqual(before);
  // The very field, with what was typed in it.
  expect(await draft.evaluate((input, field) => input === field, field)).toBe(true);
  await expect(draft).toHaveValue("unsent");
});

for (const { name, reads, later } of [
  {
    name: "and then another version",
    reads: 3,
    // The second page has none under the version of the first, the third none under another.
    later: (reads: number, first: RowsPage, offset: number): RowsPage => ({
      count: 0,
      version: reads === 2 ? first.version : "another",
      offset,
      rows: [],
    }),
  },
  {
    name: "with one row in two places",
    reads: 2,
    later: (_reads: number, first: RowsPage, offset: number): RowsPage => ({
      count: first.count,
      version: first.version,
      offset,
      rows: [first.rows[0]!],
    }),
  },
]) {
  test(`a refresh whose pages contradict each other under one version, ${name}, takes nothing over`, async ({
    page,
  }) => {
    const fixture = await openList(page, { kind: "thread", n: 20, pageSize: 20 });
    const { admin, list } = fixture;
    const before = await committed(list);
    const pinned = await list.evaluate((host) => {
      const rows = host.querySelectorAll("[data-turbo-virtual-list] > [id]");
      const last = rows[rows.length - 1]!;
      last.setAttribute("data-turbo-virtual-pin", "");
      return last.id;
    });
    const draft = fixture.row(pinned).locator("input");
    await draft.fill("unsent");
    const field = await draft.elementHandle();
    await admin("append");
    await watchEvents(page);
    const result = await list.evaluate(async (host: TurboVirtualListElement, later) => {
      const server = host.source!;
      // oxlint-disable-next-line no-implied-eval -- a function of the test, brought over as text
      const answer = new Function(`return (${later})`)() as (
        reads: number,
        first: RowsPage,
        offset: number,
      ) => RowsPage;
      let reads = 0;
      let isRefreshing = false;
      host.source = {
        async load(request) {
          // Whatever the list asks for as its source is set is as it is, and so is the
          // first page of the refresh. Those after it go by the page that starts the list.
          if (!isRefreshing || ++reads === 1) return server.load(request);
          return answer(reads, await server.load({ ...request, offset: 0 }), request.offset);
        },
        // Whatever is asked: gone, by the version that is stated last.
        locate: ({ keys }) =>
          Promise.resolve({
            count: 0,
            version: "another",
            positions: keys.map((key) => ({ key, missing: true as const })),
          }),
      };
      for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
      isRefreshing = true;
      const { status } = await host.refresh();
      return { status, stale: host.stale, reads };
    }, later.toString());
    expect(result).toEqual({ status: "failed", stale: true, reads });
    expect(await eventNames(page)).toEqual(["stale"]);
    expect(await committed(list)).toEqual(before);
    expect(await draft.evaluate((input, field) => input === field, field)).toBe(true);
    await expect(draft).toHaveValue("unsent");
  });
}

test("a refresh whose first page cannot be of the list as it is held takes nothing over", async ({
  page,
}) => {
  const fixture = await openList(page, { kind: "thread", n: 40, pageSize: 20 });
  const { list } = fixture;
  const before = await committed(list);
  const pinned = await list.evaluate((host) => {
    const rows = host.querySelectorAll("[data-turbo-virtual-list] > [id]");
    const last = rows[rows.length - 1]!;
    last.setAttribute("data-turbo-virtual-pin", "");
    return last.id;
  });
  const draft = fixture.row(pinned).locator("input");
  await draft.fill("unsent");
  const field = await draft.elementHandle();
  await watchEvents(page);
  const result = await list.evaluate(async (host: TurboVirtualListElement) => {
    const server = host.source!;
    const held = host.version!;
    let reads = 0;
    let isRefreshing = false;
    host.source = {
      async load(request) {
        if (!isRefreshing) return server.load(request);
        // The page at the end has half the rows under the version that is held, so the
        // end is sought anew; the page there has none, under another version.
        if (++reads === 1) return { count: 20, version: held, offset: request.offset, rows: [] };
        return { count: 0, version: "another", offset: request.offset, rows: [] };
      },
      // Whatever is asked: gone, by the version that is stated last.
      locate: ({ keys }) =>
        Promise.resolve({
          count: 0,
          version: "another",
          positions: keys.map((key) => ({ key, missing: true as const })),
        }),
    };
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
    const wasStale = host.stale;
    isRefreshing = true;
    const { status } = await host.refresh();
    return { wasStale, status, stale: host.stale, reads };
  });
  // It ends with the page that does not fit: nothing that comes after can make up for it.
  expect(result).toEqual({ wasStale: false, status: "failed", stale: true, reads: 1 });
  expect(await eventNames(page)).toEqual(["stale"]);
  expect(await committed(list)).toEqual(before);
  await expect(fixture.row(pinned)).toHaveCount(1);
  expect(await draft.evaluate((input, field) => input === field, field)).toBe(true);
  await expect(draft).toHaveValue("unsent");
});

test("a refresh whose page has a row twice under the version that is held leaves the list stale", async ({
  page,
}) => {
  const fixture = await openList(page, { kind: "thread", n: 40, pageSize: 20 });
  const { list } = fixture;
  const before = await committed(list);
  await watchEvents(page);
  const result = await list.evaluate(async (host: TurboVirtualListElement) => {
    const server = host.source!;
    let isRefreshing = false;
    host.source = {
      async load(request) {
        const answer = await server.load(request);
        if (!isRefreshing) return answer;
        // As many rows as its count calls for, the first of them in the place of the second.
        return {
          ...answer,
          rows: answer.rows.map((row, at) => (at === 1 ? answer.rows[0]! : row)),
        };
      },
    };
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
    const wasStale = host.stale;
    isRefreshing = true;
    const { status } = await host.refresh();
    return { wasStale, status, stale: host.stale };
  });
  expect(result).toEqual({ wasStale: false, status: "failed", stale: true });
  // As for such a page that is scrolled to: the list is stale, and no page has failed.
  expect(await eventNames(page)).toEqual(["stale"]);
  expect(await committed(list)).toEqual(before);
});

test.describe("a reveal and a refresh() that is under way", () => {
  test("a reveal in a stale list waits for the refresh() that is reading, and goes by what it brings", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list, row } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const isPending = async (promise: Promise<unknown>) => {
        let isSettled = false;
        void promise.then(() => (isSettled = true));
        await frames(5);
        return !isSettled;
      };
      let isNewer = false;
      let isHeld = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // From its first lookup on the source is of a list at another version.
      host.source = {
        async load(request) {
          const answer = await server.load(request);
          if (isHeld) await held;
          return isNewer ? { ...answer, version: "newer" } : answer;
        },
        async locate(request) {
          isNewer = true;
          return { ...(await server.locate!(request)), version: "newer" };
        },
      };
      await frames(5);
      // Nothing refreshes the list: the reveal that finds it stale has nothing to wait for.
      const first = await host.reveal("row-900");
      const before = { first: first?.id ?? null, stale: host.stale };
      isHeld = true;
      const refreshed = host.refresh();
      const revealed = host.reveal("row-900");
      const wasPending = await isPending(revealed);
      release();
      const { status } = await refreshed;
      const found = await revealed;
      return { before, wasPending, status, found: found?.id ?? null, stale: host.stale };
    });
    expect(result).toEqual({
      before: { first: null, stale: true },
      wasPending: true,
      status: "committed",
      found: "row-900",
      stale: false,
    });
    await expect(row("row-900")).toBeInViewport();
  });

  test("a reveal in a stale list waits for an order that the host states, and goes by what it brings", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list, row } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      let version = "newer";
      let isHeld = false;
      const lookups: string[][] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = host.version!;
      let isNewer = false;
      // From its first lookup on the source is of a list at another version.
      host.source = {
        async load(request) {
          const answer = await server.load(request);
          return isNewer ? { ...answer, version } : answer;
        },
        async locate(request) {
          isNewer = true;
          lookups.push([...request.keys]);
          if (isHeld) await held;
          return { ...(await server.locate!(request)), version };
        },
      };
      await frames(5);
      // Nothing refreshes the list: the reveal that finds it stale has nothing to wait for.
      const first = await host.reveal("row-900");
      const before = { first: first?.id ?? null, stale: host.stale, version: host.version };
      // A script states the order that the source is of by now. No `recover`, no `refresh()`.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      const asked = lookups.length;
      isHeld = true;
      version = "b";
      host.setAttribute("version", "b");
      while (lookups.length === asked) await frames(1);
      const revealed = host.reveal("row-900");
      let isSettled = false;
      void revealed.then(() => (isSettled = true));
      await frames(5);
      const wasPending = !isSettled;
      release();
      const found = await revealed;
      return {
        before: { ...before, version: before.version === original },
        wasPending,
        found: found?.id ?? null,
        stale: host.stale,
        version: host.version,
      };
    });
    expect(result).toEqual({
      before: { first: null, stale: true, version: true },
      wasPending: true,
      found: "row-900",
      stale: false,
      version: "b",
    });
    await expect(row("row-900")).toBeInViewport();
  });

  test("a reveal that finds the list stale while refresh() reads ends when that read fails", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      let isHeld = false;
      let fail!: () => void;
      const held = new Promise<never>((_resolve, reject) => {
        fail = () => reject(new Error("The page could not be read"));
      });
      const lookups: string[][] = [];
      host.source = {
        load: (request) => (isHeld ? held : server.load(request)),
        async locate(request) {
          lookups.push([...request.keys]);
          return { ...(await server.locate!(request)), version: "another" };
        },
      };
      await frames(5);
      const wasStale = host.stale;
      isHeld = true;
      const refreshed = host.refresh();
      const revealed = host.reveal("row-900");
      let isSettled = false;
      void revealed.then(() => (isSettled = true));
      // Not by a number of frames: the answer comes when the source has it.
      while (!host.stale) await frames(1);
      await frames(2);
      const during = { isSettled };
      fail();
      const { status } = await refreshed;
      await frames(10);
      return { wasStale, during, status, isSettled, stale: host.stale, lookups: lookups.length };
    });
    expect(result).toEqual({
      wasStale: false,
      // It waits for as long as the refresh can still put the list right.
      during: { isSettled: false },
      status: "failed",
      // Nothing is left that could say where the row is.
      isSettled: true,
      stale: true,
      lookups: 1,
    });
  });

  test("a reveal of a row that a hidden list holds ends when an order that waits cannot find its rows", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const rows = [...host.querySelectorAll<HTMLElement>("[data-turbo-virtual-list] > [id]")];
      const [shown, pinned] = [rows[0]!.id, rows[1]!.id];
      rows[1]!.setAttribute("data-turbo-virtual-pin", "");
      let isFailing = false;
      const lookups: string[][] = [];
      let fail!: () => void;
      const held = new Promise<never>((_resolve, reject) => {
        fail = () => reject(new Error("The rows could not be looked up"));
      });
      host.source = {
        load: (request) => server.load(request),
        locate(request) {
          if (!isFailing) return server.locate!(request);
          lookups.push([...request.keys]);
          return held;
        },
      };
      await frames(5);
      host.style.display = "none";
      await frames(5);
      isFailing = true;
      // Another order, for which the pinned row has to be found.
      host.setAttribute("version", "newer");
      while (lookups.length === 0) await frames(1);
      const revealed = host.reveal(shown);
      let isSettled = false;
      void revealed.then(() => (isSettled = true));
      await frames(5);
      const wasPending = !isSettled;
      fail();
      await frames(10);
      return {
        wasPending,
        isSettled,
        lookups: lookups.length,
        pinned: host.querySelector(`#${pinned}`) !== null,
      };
    });
    // Asked twice, as a lookup that fails is made once more.
    expect(result).toEqual({ wasPending: true, isSettled: true, lookups: 2, pinned: true });
  });
});

test.describe("an order whose rows are looked up as the host states an order again", () => {
  /**
   * States the version `b`, for which a pinned row with a draft has to be looked up, and
   * has the host state `last` a number of microtasks after that lookup has its answer:
   * before, while or after the order `b` goes on with it.
   *
   * @param isGone - Whether the lookup for `b` answers that the pinned row is not in it.
   */
  function stateAfterAnswer(
    list: Fixture["list"],
    { last, hops, isGone }: { last: string; hops: number; isGone: boolean },
  ) {
    return list.evaluate(
      async (host: TurboVirtualListElement, { last, hops, isGone }) => {
        const server = host.source!;
        const frames = async (count: number) => {
          for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
        };
        const pinned = host.querySelectorAll<HTMLElement>("[data-turbo-virtual-list] > [id]")[1]!;
        pinned.setAttribute("data-turbo-virtual-pin", "");
        const draft = pinned.querySelector("input")!;
        draft.value = "unsent";
        const refreshed: string[] = [];
        host.addEventListener("turbo-virtual:refreshed", (event) => {
          refreshed.push((event as CustomEvent<{ version: string }>).detail.version);
        });
        // The version that the source answers with, as the server of the host would.
        let version = host.version!;
        const lookups: string[][] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        host.source = {
          load: async (request) => ({ ...(await server.load(request)), version }),
          async locate(request) {
            const answer = await server.locate!(request);
            lookups.push([...request.keys]);
            if (lookups.length > 1) return { ...answer, version };
            await held;
            const positions = request.keys.map((key) => ({ key, missing: true as const }));
            return { ...answer, version: "b", ...(isGone ? { positions } : {}) };
          },
        };
        await frames(5);
        version = "b";
        host.setAttribute("version", "b");
        while (lookups.length === 0) await frames(1);
        release();
        for (let hop = 0; hop < hops; hop++) await Promise.resolve();
        // Whether `b` had gone on with its answer by then, and was taken over.
        const wasTaken = host.version === "b";
        version = last;
        host.setAttribute("version", last);
        await frames(10);
        return {
          wasTaken,
          version: host.version,
          stated: host.getAttribute("version"),
          refreshed,
          stale: host.stale,
          isKept: pinned.isConnected && pinned.querySelector("input") === draft,
          draft: draft.value,
        };
      },
      { last, hops, isGone },
    );
  }

  // As many as it takes from the answer of a source to the order that asked, and more.
  for (let hops = 0; hops <= 8; hops++) {
    test(`another order stated ${hops} microtasks after the answer is the one taken over from then on`, async ({
      page,
    }) => {
      const { list } = await openList(page, cards);
      const { wasTaken, ...result } = await stateAfterAnswer(list, {
        last: "c",
        hops,
        isGone: true,
      });
      expect(result).toEqual({
        version: "c",
        stated: "c",
        // Nothing of `b` once `c` is stated. Where `b` was taken over before, it has had
        // the pinned row taken out, which its answer said was gone.
        refreshed: wasTaken ? ["b", "c"] : ["c"],
        stale: false,
        isKept: !wasTaken,
        draft: "unsent",
      });
    });

    test(`the same order stated ${hops} microtasks after the answer is taken over once for it`, async ({
      page,
    }) => {
      const { list } = await openList(page, cards);
      const { wasTaken, ...result } = await stateAfterAnswer(list, {
        last: "b",
        hops,
        isGone: false,
      });
      expect(result).toEqual({
        version: "b",
        stated: "b",
        // Once for what was stated last, whether or not `b` was taken over before.
        refreshed: wasTaken ? ["b", "b"] : ["b"],
        stale: false,
        isKept: true,
        draft: "unsent",
      });
    });
  }

  for (let hops = 0; hops <= 8; hops++) {
    test(`a morph ${hops} microtasks after an answer that does not fit brings its list element all the same`, async ({
      page,
    }) => {
      const { list } = await openList(page, cards);
      const result = await list.evaluate(async (host: TurboVirtualListElement, hops) => {
        const server = host.source!;
        const frames = async (count: number) => {
          for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
        };
        const rows = host.querySelector<HTMLElement>("[data-turbo-virtual-list]")!;
        rows.querySelectorAll(":scope > [id]")[1]!.setAttribute("data-turbo-virtual-pin", "");
        let version = host.version!;
        const lookups: string[][] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        host.source = {
          load: async (request) => ({ ...(await server.load(request)), version }),
          async locate(request) {
            const answer = await server.locate!(request);
            lookups.push([...request.keys]);
            if (lookups.length > 1) return { ...answer, version };
            await held;
            // Of neither the order that the list has nor the one that the host states.
            return { ...answer, version: "neither" };
          },
        };
        await frames(5);
        version = "b";
        host.setAttribute("version", "b");
        while (lookups.length === 0) await frames(1);
        release();
        for (let hop = 0; hop < hops; hop++) await Promise.resolve();
        // As Turbo morphs the host: it asks for the host, changes it, and asks for the list.
        const morphs = (target: Element, newElement: Element) =>
          target.dispatchEvent(
            new CustomEvent("turbo:before-morph-element", {
              bubbles: true,
              cancelable: true,
              detail: { newElement },
            }),
          );
        const next = rows.cloneNode(false) as HTMLElement;
        next.removeAttribute("data-turbo-virtual-rendered");
        next.removeAttribute("style");
        next.className = "of-c";
        version = "c";
        const taken = new Promise<void>((resolve) => {
          host.addEventListener("turbo-virtual:refreshed", (event) => {
            if ((event as CustomEvent<{ version: string }>).detail.version === "c") resolve();
          });
        });
        morphs(host, host.cloneNode(false) as Element);
        host.setAttribute("version", "c");
        morphs(rows, next);
        // Its rows are looked up as well: by when the source answers, not by frames.
        await taken;
        await frames(2);
        return { version: host.version, stale: host.stale, className: rows.className };
      }, hops);
      expect(result).toEqual({ version: "c", stale: false, className: "of-c" });
    });
  }

  test("an order that waits for a pinned row gives way to one stated as the source is replaced", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const pinned = host.querySelectorAll<HTMLElement>("[data-turbo-virtual-list] > [id]")[1]!;
      pinned.setAttribute("data-turbo-virtual-pin", "");
      const refreshed: string[] = [];
      host.addEventListener("turbo-virtual:refreshed", (event) => {
        refreshed.push((event as CustomEvent<{ version: string }>).detail.version);
      });
      let version = host.version!;
      // A source that only loads pages: nobody can say where the pinned row is.
      const loads = () => ({
        load: async (request: Parameters<typeof server.load>[0]) => ({
          ...(await server.load(request)),
          version,
        }),
      });
      host.source = loads();
      await frames(5);
      const before = host.version;
      version = "b";
      host.setAttribute("version", "b");
      await frames(5);
      const waits = host.version === before && host.getAttribute("version") === "b";
      // All in one turn: another order, the row let go of, and another source.
      version = "c";
      host.setAttribute("version", "c");
      pinned.removeAttribute("data-turbo-virtual-pin");
      host.source = loads();
      await frames(10);
      return { waits, version: host.version, stated: host.getAttribute("version"), refreshed };
    });
    expect(result).toEqual({ waits: true, version: "c", stated: "c", refreshed: ["c"] });
  });

  test("a reveal is taken up by an order that is looked at again as the host states it", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const pinned = host.querySelectorAll<HTMLElement>("[data-turbo-virtual-list] > [id]")[1]!;
      pinned.setAttribute("data-turbo-virtual-pin", "");
      let version = host.version!;
      const load = async (request: Parameters<typeof server.load>[0]) => ({
        ...(await server.load(request)),
        version,
      });
      // A source that only loads pages: nobody can say where the pinned row is.
      host.source = { load };
      await frames(5);
      const before = host.version;
      version = "b";
      host.setAttribute("version", "b");
      await frames(5);
      const waits = host.version === before && host.getAttribute("version") === "b";
      // All in one turn: the same order again, a source that can say where rows are, and
      // a reveal of a row that the list does not hold.
      host.setAttribute("version", "b");
      host.source = {
        load,
        locate: async (request) => ({ ...(await server.locate!(request)), version }),
      };
      const row = await host.reveal("row-900");
      return { waits, version: host.version, found: row?.id ?? null };
    });
    expect(result).toEqual({ waits: true, version: "b", found: "row-900" });
  });
});

test.describe("a check that a call of refresh() holds back", () => {
  test("is made once a refresh() that read the page in dispute has failed, also in a hidden list", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      // What the next requests for a page are answered with, in turn; then as the server does.
      // The list asks for its first page again as the source changes, and that comes under
      // another version: the list is stale, with the page that a hidden list reads in dispute.
      const plan: Array<"another" | "hold" | "fail" | "server"> = ["another"];
      const asked: Array<{ offset: number; as: string }> = [];
      host.source = {
        async load(request) {
          const as = plan.shift() ?? "server";
          asked.push({ offset: request.offset, as });
          if (as === "hold") return new Promise(() => {});
          if (as === "fail") throw new Error("no page");
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate: (request) => server.locate!(request),
      };
      while (!host.stale) await frames(1);
      await frames(5);
      const disputed = asked.find(({ as }) => as === "another")!.offset;
      // No render asks for anything from here on.
      host.style.display = "none";
      await frames(3);
      // The same order again: the page is asked once more, and that is not answered.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      // A call that reads that very page, and fails.
      const before = asked.length;
      plan.push("fail");
      const second = await host.refresh();
      const read = asked[before]!;
      for (let frame = 0; frame < 30 && host.stale; frame++) await frames(1);
      return {
        first: first.status,
        second: second.status,
        readsDisputed: read.offset === disputed && read.as === "fail",
        after: asked.slice(before + 1).map(({ offset }) => offset === disputed),
        stale: host.stale,
      };
    });
    expect(result).toEqual({
      first: "committed",
      second: "failed",
      readsDisputed: true,
      // Asked of the list as it is, and the answer fits.
      after: [true],
      stale: false,
    });
  });

  test("is made of another source that comes while refresh() reads the page in dispute, in a hidden list", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      host.source = {
        async load(request) {
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate: (request) => server.locate!(request),
      };
      while (!host.stale) await frames(1);
      await frames(5);
      host.style.display = "none";
      await frames(3);
      // The same order again, and the page asked once more without an answer.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      // A call that reads that very page, and is still reading as the source is replaced.
      plan.push("hold");
      const second = host.refresh();
      while (plan.length > 0) await frames(1);
      const asked: number[] = [];
      host.source = {
        load(request) {
          asked.push(request.offset);
          return server.load(request);
        },
        locate: (request) => server.locate!(request),
      };
      const { status } = await second;
      for (let frame = 0; frame < 30 && host.stale; frame++) await frames(1);
      return { first: first.status, second: status, asked, stale: host.stale };
    });
    // Asked of the new source, whose answer fits.
    expect(result).toEqual({ first: "committed", second: "superseded", asked: [0], stale: false });
  });

  test("is not made by retry() while refresh() reads, and is made when that has taken over", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      // What the next requests for the page at 20 are answered with, in turn.
      const plan: Array<"another" | "fail"> = [];
      let asked = 0;
      let isHeld = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      host.source = {
        async load(request) {
          if (request.offset === 0 && isHeld) await held;
          if (request.offset !== 20) return server.load(request);
          asked++;
          const as = plan.shift();
          if (as === "fail") throw new Error("no page");
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate: (request) => server.locate!(request),
      };
      await frames(5);
      // The second page comes under another version, and the reader goes back to the first.
      plan.push("another");
      host.scrollTop = 22 * 88;
      while (!host.stale) await frames(1);
      host.scrollTop = 0;
      await frames(5);
      // The same order again: the page is asked once more, and that fails.
      plan.push("fail");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      await frames(3);
      // A call that reads the first page, and retry() while it does.
      isHeld = true;
      const before = asked;
      const second = host.refresh();
      await frames(2);
      host.retry();
      await frames(5);
      const during = { asked: asked - before, stale: host.stale };
      release();
      const { status } = await second;
      for (let frame = 0; frame < 30 && host.stale; frame++) await frames(1);
      return {
        first: first.status,
        during,
        second: status,
        asked: asked - before,
        stale: host.stale,
      };
    });
    expect(result).toEqual({
      first: "committed",
      // The read has the say: nothing is asked beside it.
      during: { asked: 0, stale: true },
      second: "committed",
      asked: 1,
      stale: false,
    });
  });

  test("is not made after a page for the reader has contradicted the list meanwhile", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      // What the next requests for a page are answered with, in turn, by its offset.
      const plans = new Map<number, Array<"another" | "hold">>();
      const asked = new Map<number, number>();
      const fails: Array<(error: Error) => void> = [];
      let isRead = false;
      host.source = {
        async load(request) {
          asked.set(request.offset, (asked.get(request.offset) ?? 0) + 1);
          if (request.offset === 0 && isRead) {
            return new Promise((_resolve, reject) => {
              fails.push(reject);
            });
          }
          const as = plans.get(request.offset)?.shift();
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate: (request) => server.locate!(request),
      };
      await frames(5);
      // The second page comes under another version, and the reader goes back to the first.
      plans.set(20, ["another"]);
      host.scrollTop = 22 * 88;
      while (!host.stale) await frames(1);
      host.scrollTop = 0;
      await frames(5);
      // The same order again: the page is asked once more, and is not answered.
      plans.set(20, ["hold"]);
      const first = await host.refresh();
      while (plans.get(20)!.length > 0) await frames(1);
      // An application that refreshes by the clock: its call holds that asking back.
      isRead = true;
      const second = host.refresh();
      while (fails.length === 0) await frames(1);
      const before = asked.get(20)!;
      // The reader scrolls on, to a page that comes under another version as well.
      plans.set(100, ["another"]);
      host.scrollTop = 102 * 88;
      while (plans.get(100)!.length > 0) await frames(1);
      await frames(3);
      isRead = false;
      fails[0]!(new Error("no page"));
      const { status } = await second;
      await frames(10);
      return {
        first: first.status,
        second: status,
        asked: asked.get(20)! - before,
        stale: host.stale,
      };
    });
    // The page that was in dispute would fit, and is not what the list is stale by now.
    expect(result).toEqual({ first: "committed", second: "failed", asked: 0, stale: true });
  });

  test("is not made as the element is taken out while an order waits for a lookup", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      let loads = 0;
      const lookups: string[][] = [];
      let isLookupHeld = false;
      host.source = {
        async load(request) {
          loads++;
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate(request) {
          lookups.push([...request.keys]);
          return isLookupHeld ? new Promise(() => {}) : server.locate!(request);
        },
      };
      while (!host.stale) await frames(1);
      await frames(5);
      // The same order again, and the page asked once more without an answer.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      // Another order, which waits to hear where a pinned row is.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      isLookupHeld = true;
      host.setAttribute("version", "b");
      while (lookups.length === 0) await frames(1);
      const before = loads;
      host.remove();
      await frames(3);
      return { first: first.status, loads: loads - before };
    });
    expect(result).toEqual({ first: "committed", loads: 0 });
  });

  test("is not made in between, as refresh() takes over from an order that waits for a lookup", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      const asked: AbortSignal[] = [];
      const lookups: AbortSignal[] = [];
      let isLookupHeld = false;
      host.source = {
        async load(request) {
          asked.push(request.signal);
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate(request) {
          lookups.push(request.signal);
          return isLookupHeld ? new Promise(() => {}) : server.locate!(request);
        },
      };
      while (!host.stale) await frames(1);
      await frames(5);
      // The same order again, and the page asked once more without an answer.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      // Another order, which waits to hear where a pinned row is.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      isLookupHeld = true;
      const version = host.getAttribute("version")!;
      host.setAttribute("version", "b");
      while (lookups.length === 0) await frames(1);
      isLookupHeld = false;
      const before = asked.length;
      const call = host.refresh();
      // What the call reads, and nothing for the list as it was.
      const between = asked.length - before;
      const { status } = await call;
      // The page is asked again once the call has taken over, and is answered in its time.
      while (host.stale) await frames(1);
      return {
        first: first.status,
        between,
        status,
        version: host.getAttribute("version") === version,
        stale: host.stale,
      };
    });
    expect(result).toEqual({
      first: "committed",
      between: 1,
      status: "committed",
      version: true,
      stale: false,
    });
  });

  test("is made after a call that another has taken over from, as it began", async ({ page }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      const asked: AbortSignal[] = [];
      const lookups: AbortSignal[] = [];
      let isLookupHeld = false;
      host.source = {
        async load(request) {
          asked.push(request.signal);
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate(request) {
          lookups.push(request.signal);
          return isLookupHeld ? new Promise(() => {}) : server.locate!(request);
        },
      };
      while (!host.stale) await frames(1);
      await frames(5);
      // The same order again, and the page asked once more without an answer.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      // Another order, which waits to hear where a pinned row is.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      isLookupHeld = true;
      const version = host.getAttribute("version")!;
      host.setAttribute("version", "b");
      while (lookups.length === 0) await frames(1);
      isLookupHeld = false;
      // Whoever hears that the lookup is given up calls `refresh()` in turn.
      let second: ReturnType<typeof host.refresh> | null = null;
      lookups.at(-1)!.addEventListener(
        "abort",
        () => {
          second = host.refresh();
        },
        { once: true },
      );
      const { status } = await host.refresh();
      const other = await second!;
      while (host.stale) await frames(1);
      return {
        first: first.status,
        status,
        other: other.status,
        version: host.getAttribute("version") === version,
        stale: host.stale,
      };
    });
    // The first of the two holds nothing back any more: the page is asked again, and fits.
    expect(result).toEqual({
      first: "committed",
      status: "superseded",
      other: "committed",
      version: true,
      stale: false,
    });
  });

  test("leaves a refresh() that is called while the host changes the one that counts", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      const asked: AbortSignal[] = [];
      const lookups: AbortSignal[] = [];
      let isLookupHeld = false;
      host.source = {
        async load(request) {
          asked.push(request.signal);
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate(request) {
          lookups.push(request.signal);
          return isLookupHeld ? new Promise(() => {}) : server.locate!(request);
        },
      };
      while (!host.stale) await frames(1);
      await frames(5);
      // The same order again, and the page asked once more without an answer.
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      const version = host.getAttribute("version")!;
      // Whoever hears that the page is given up changes the host once more.
      let heard = 0;
      asked.at(-1)!.addEventListener(
        "abort",
        () => {
          heard++;
          host.setAttribute("version", "c");
        },
        { once: true },
      );
      host.setAttribute("version", "b");
      const { status } = await host.refresh();
      while (host.stale) await frames(1);
      return {
        heard,
        first: first.status,
        status,
        version: host.getAttribute("version") === version,
        stale: host.stale,
      };
    });
    expect(result).toEqual({
      heard: 1,
      first: "committed",
      status: "committed",
      version: true,
      stale: false,
    });
  });

  test("is ended by what the host states that cannot be, which leaves a later statement alone", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const plan: Array<"another" | "hold" | "server"> = ["another"];
      const asked: AbortSignal[] = [];
      host.source = {
        async load(request) {
          asked.push(request.signal);
          const as = plan.shift() ?? "server";
          if (as === "hold") return new Promise(() => {});
          const answer = await server.load(request);
          return as === "another" ? { ...answer, version: "another" } : answer;
        },
        locate: (request) => server.locate!(request),
      };
      while (!host.stale) await frames(1);
      await frames(5);
      plan.length = 0;
      plan.push("server", "hold");
      const first = await host.refresh();
      while (plan.length > 0) await frames(1);
      const count = host.getAttribute("count")!;
      let heard = 0;
      // Whoever hears that the page is given up moves the element, and states an order.
      asked.at(-1)!.addEventListener(
        "abort",
        () => {
          heard++;
          const parent = host.parentElement!;
          host.remove();
          host.setAttribute("count", count);
          parent.append(host);
          host.setAttribute("version", "later");
        },
        { once: true },
      );
      // Another count under the version that is held.
      host.setAttribute("count", String(Number(count) + 1));
      await frames(10);
      return { first: first.status, heard, version: host.getAttribute("version") };
    });
    // Not put back to what the run that has ended had.
    expect(result).toEqual({ first: "committed", heard: 1, version: "later" });
  });
});

test.describe("what showed the list to be out of date is asked again", () => {
  /**
   * Has the next page that the reader needs come under another version, once: the list is
   * then out of date, with that page in dispute and in view. Its later requests are
   * counted, and held from the moment that `isHeld` is set.
   */
  async function disputeNextPage(page: Page, fixture: Fixture) {
    const { list } = fixture;
    await goTo(page, "row-300", 15);
    await list.evaluate((host: TurboVirtualListElement) => {
      const server = host.source!;
      const releases: Array<() => void> = [];
      const state: Window["disputed"] = {
        offset: null,
        asked: 0,
        open: 0,
        mostOpen: 0,
        isHeld: false,
        release: () => {
          state.isHeld = false;
          for (const release of releases.splice(0)) release();
        },
        onAsked: () => {},
        skipsNext: false,
        isArmed: false,
      };
      window.disputed = state;
      const source: PageSource = {
        async load(request) {
          if (state.offset === null) {
            // Not the pages that the list asks for again as its source changes.
            if (!state.isArmed) return server.load(request);
            state.offset = request.offset;
            return { ...(await server.load(request)), version: "another" };
          }
          const isRead = state.skipsNext;
          state.skipsNext = false;
          if (isRead || request.offset !== state.offset) return server.load(request);
          state.mostOpen = Math.max(state.mostOpen, ++state.open);
          try {
            state.onAsked(++state.asked);
            if (state.isHeld) {
              await new Promise<void>((resolve) => {
                releases.push(resolve);
                request.signal.addEventListener("abort", () => resolve());
              });
            }
            return await server.load(request);
          } finally {
            state.open--;
          }
        },
        locate: (request) => server.locate!(request),
      };
      host.source = source;
    });
    await expect(fixture.row("row-300").locator("input")).toBeAttached();
    await frames(page, 5);
    // Further down, where nothing is held.
    await list.evaluate((host) => {
      window.disputed.isArmed = true;
      host.scrollTop += 6 * host.clientHeight;
    });
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale))
      .toBe(true);
    // With the reader in that very page: its rows are wanted for the view as well.
    await list.evaluate((host) => {
      host.scrollTop = (window.disputed.offset! + 2) * 88;
    });
    await frames(page, 5);
    const inView = list.locator(`#rows > [data-index="${await disputedOffset(page)}"]`);
    await expect(inView).toBeAttached();
  }
  const disputedOffset = (page: Page) => page.evaluate(() => window.disputed.offset!);
  const disputed = (page: Page) =>
    page.evaluate(() => {
      const { asked, open, mostOpen } = window.disputed;
      return { asked, open, mostOpen };
    });
  const stale = (list: Fixture["list"]) =>
    list.evaluate((host: TurboVirtualListElement) => host.stale);
  /** Calls `refresh()` with the page in dispute held from then on, but for what the call reads. */
  const refreshHeld = (list: Fixture["list"]) =>
    list.evaluate(async (host: TurboVirtualListElement) => {
      window.disputed.isHeld = true;
      window.disputed.skipsNext = true;
      return (await host.refresh()).status;
    });

  test("by one request, though the page is in view, and nobody is moved meanwhile", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list, row } = fixture;
    await disputeNextPage(page, fixture);
    await watchEvents(page);
    expect(await refreshHeld(list)).toBe("committed");
    await frames(page, 5);
    // Still in view: asked for as a page of the view, which every refresh has fetched
    // again, and as the check.
    const top = `#rows > [data-index="${(await disputedOffset(page)) + 2}"]`;
    await expect(list.locator(top)).toBeInViewport();
    expect(await disputed(page)).toEqual({ asked: 1, open: 1, mostOpen: 1 });
    expect(await stale(list)).toBe(true);

    // A row that is held, and known to be where it was: that is what is in doubt.
    const scrolled = await list.evaluate((host) => host.scrollTop);
    await list.evaluate((host: TurboVirtualListElement) => {
      window.refreshLog = [];
      void host.reveal("row-300").then((found) => window.refreshLog.push(found?.id ?? "null"));
    });
    await frames(page, 5);
    expect(await list.evaluate((host) => host.scrollTop)).toBe(scrolled);
    expect(await page.evaluate(() => window.refreshLog)).toEqual([]);

    await page.evaluate(() => window.disputed.release());
    await expect.poll(() => stale(list)).toBe(false);
    await expect.poll(() => page.evaluate(() => window.refreshLog)).toEqual(["row-300"]);
    await expect(row("row-300")).toBeInViewport();
    expect(await disputed(page)).toMatchObject({ mostOpen: 1 });
    // The order was taken over once, and is not said to be again for being right.
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("and a reveal that waits for the answer ends when that is wrong again", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await disputeNextPage(page, fixture);
    expect(await refreshHeld(list)).toBe("committed");
    const top = await list.evaluate((host) => host.scrollTop);
    const revealed = list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const found = host.reveal("row-300");
      // The same again, for whoever asks from now on.
      window.disputed.release();
      host.source = {
        load: async (request) => ({ ...(await server.load(request)), version: "another" }),
      };
      return (await found)?.id ?? null;
    });
    expect(await revealed).toBeNull();
    expect(await stale(list)).toBe(true);
    expect(await list.evaluate((host) => host.scrollTop)).toBe(top);
  });

  test("only once the refresh is on record, for a source that calls refresh() as it is asked", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await disputeNextPage(page, fixture);
    await watchEvents(page);
    const statuses = await list.evaluate(async (host: TurboVirtualListElement) => {
      const state = window.disputed;
      state.onAsked = (nth) => {
        if (nth !== 1) return;
        state.skipsNext = true;
        window.inner = host.refresh();
      };
      state.skipsNext = true;
      const first = await host.refresh();
      return [first.status, (await window.inner!).status];
    });
    expect(statuses).toEqual(["committed", "committed"]);
    await expect.poll(() => stale(list)).toBe(false);
    expect(await eventNames(page)).toEqual(["refreshed", "refreshed"]);
  });

  test("not while refresh() reads the list anew, and once more when that has taken over", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await disputeNextPage(page, fixture);
    expect(await refreshHeld(list)).toBe("committed");
    // Elsewhere, so that the page in dispute is not the one that a refresh reads.
    await list.evaluate((host) => {
      host.scrollTop = 0;
    });
    await frames(page, 5);
    expect(await disputed(page)).toEqual({ asked: 1, open: 1, mostOpen: 1 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname === "/rows" && url.searchParams.get("offset") === "0",
      async (route) => {
        await held;
        await route.continue();
      },
    );
    const status = list.evaluate(async (host: TurboVirtualListElement) => {
      return (await host.refresh()).status;
    });
    // Given up: what it would say of the list as it is counts for nothing until the
    // refresh has said what the list is.
    await expect.poll(() => disputed(page)).toMatchObject({ asked: 1, open: 0 });
    await page.evaluate(() => window.disputed.release());
    await frames(page, 5);
    expect(await stale(list)).toBe(true);
    release();
    expect(await status).toBe("committed");
    await expect.poll(() => stale(list)).toBe(false);
    expect(await disputed(page)).toEqual({ asked: 2, open: 0, mostOpen: 1 });
  });

  test("of a source that calls refresh() as it is set, whose call is the one that counts", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await disputeNextPage(page, fixture);
    // Elsewhere, so that the page in dispute is not the one that a refresh reads.
    await list.evaluate((host) => {
      host.scrollTop = 0;
    });
    await frames(page, 5);
    const status = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      let isFirst = true;
      // Asked again for the page in dispute as it is set, and calls for a refresh then.
      host.source = {
        load(request) {
          if (isFirst && request.offset === window.disputed.offset) {
            isFirst = false;
            window.inner = host.refresh();
          }
          return server.load(request);
        },
      };
      return (await window.inner!).status;
    });
    expect(status).toBe("committed");
    await expect.poll(() => stale(list)).toBe(false);
  });

  test("by the one lookup, for a reveal whose lookup it was, which moves nobody until then", async ({
    page,
  }) => {
    // With the page refreshed for a list that is out of date: the reveal waits for that.
    const fixture = await openList(page, { ...cards, recover: true });
    const { list, row } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const calls: string[][] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      host.source = {
        load: (request) => server.load(request),
        async locate(request) {
          calls.push([...request.keys]);
          const answer = await server.locate!(request);
          // The first is of another version: the list is out of date by it.
          if (calls.length === 1) return { ...answer, version: "another" };
          await held;
          return answer;
        },
      };
      await frames(5);
      const top = host.scrollTop;
      const revealed = host.reveal("row-900");
      // The page is refreshed, and states the order that the list has.
      while (calls.length < 2) await frames(1);
      await frames(10);
      const during = { calls: calls.length, isMoved: host.scrollTop !== top, stale: host.stale };
      release();
      const found = await revealed;
      return { during, calls, found: found?.id, stale: host.stale };
    });
    expect(result).toEqual({
      // Asked again once, as what showed the list to be stale: not by the reveal as well.
      during: { calls: 2, isMoved: false, stale: true },
      calls: [["row-900"], ["row-900"]],
      found: "row-900",
      stale: false,
    });
    await expect(row("row-900")).toBeInViewport();
  });

  for (const { name, recover } of [
    { name: "a refresh of the page", recover: true },
    { name: "a call of refresh() that was reading", recover: false },
  ]) {
    test(`and a row that the lookup then says is gone is not asked for once more, after ${name}`, async ({
      page,
    }) => {
      const fixture = await openList(page, { ...cards, recover });
      const { list } = fixture;
      const result = await list.evaluate(async (host: TurboVirtualListElement, recover) => {
        const server = host.source!;
        const frames = async (count: number) => {
          for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
        };
        const calls: string[][] = [];
        const reads: Array<() => void> = [];
        let isRead = false;
        host.source = {
          async load(request) {
            if (isRead) {
              isRead = false;
              await new Promise<void>((resolve) => {
                reads.push(resolve);
              });
            }
            return server.load(request);
          },
          async locate(request) {
            calls.push([...request.keys]);
            const answer = await server.locate!(request);
            // The first is of another version: the list is out of date by it.
            if (calls.length === 1) return { ...answer, version: "another" };
            // The second, which is asked as what showed that, has the row gone.
            if (calls.length === 2) {
              return {
                ...answer,
                positions: request.keys.map((key) => ({ key, missing: true as const })),
              };
            }
            return answer;
          },
        };
        await frames(5);
        const top = host.scrollTop;
        // Without a refresh of the page, one that the application has begun: it reads.
        isRead = !recover;
        const refreshed = recover ? null : host.refresh();
        if (refreshed) while (reads.length === 0) await frames(1);
        const revealed = host.reveal("row-900");
        while (calls.length === 0) await frames(1);
        while (!host.stale) await frames(1);
        reads[0]?.();
        const status = (await refreshed)?.status ?? null;
        const found = await revealed;
        await frames(10);
        return {
          status,
          calls,
          found: found?.id ?? null,
          isMoved: host.scrollTop !== top,
          stale: host.stale,
        };
      }, recover);
      expect(result).toEqual({
        status: recover ? null : "committed",
        // By the answer that showed the list to be up to date: no third one is asked for.
        calls: [["row-900"], ["row-900"]],
        found: null,
        isMoved: false,
        stale: false,
      });
    });
  }

  test("and a reveal that was on its way ends when that has taken too long, and moves nobody meanwhile", async ({
    page,
  }) => {
    // Time still passes by itself; this allows skipping ahead.
    await page.clock.install();
    const fixture = await openList(page, { ...cards, recover: true });
    const { list } = fixture;
    const during = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      // The page that the row is on, by how often it was asked for.
      const asked: number[] = [];
      host.source = {
        async load(request) {
          if (request.offset !== 880) return server.load(request);
          asked.push(request.offset);
          // First under another version, by which the list is out of date. Asked again
          // as what showed that, it does not answer.
          if (asked.length > 1) return new Promise(() => {});
          return { ...(await server.load(request)), version: "another" };
        },
        locate: (request) => server.locate!(request),
      };
      await frames(5);
      window.refreshLog = [];
      void (async () => {
        const row = await host.reveal("row-900");
        window.refreshLog.push(row?.id ?? "null");
      })();
      while (!host.stale) await frames(1);
      // The page is refreshed, and states the order that the list has.
      while (asked.length < 2) await frames(1);
      await frames(5);
      const top = host.scrollTop;
      await frames(20);
      return { log: [...window.refreshLog], isMoved: host.scrollTop !== top, stale: host.stale };
    });
    expect(during).toEqual({ log: [], isMoved: false, stale: true });
    await page.clock.runFor(10_000);
    await expect.poll(() => page.evaluate(() => window.refreshLog)).toEqual(["null"]);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  });

  test("not of another source, when it was the host that stated what cannot be", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await goTo(page, "row-300", 15);
    const before = await committed(list);
    await list.evaluate((host: TurboVirtualListElement) => {
      host.setAttribute("count", String(host.count - 1));
    });
    await expect.poll(() => stale(list)).toBe(true);
    await list.evaluate((host: TurboVirtualListElement) => {
      const server = host.source!;
      host.source = { load: (request) => server.load(request) };
    });
    await frames(page, 5);
    expect(await stale(list)).toBe(true);
    // The host, stating what fits.
    await list.evaluate((host: TurboVirtualListElement, count) => {
      host.setAttribute("count", String(count));
    }, before.count);
    await expect.poll(() => stale(list)).toBe(false);
    expect(await committed(list)).toEqual(before);
  });
});

test.describe("what a listener does as a refresh gives way or ends", () => {
  const PENDING = "pending";

  test("a refresh called for as a page is given up to another leaves that page to be asked for", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      let asked = 0;
      let fails = false;
      host.source = {
        load(request) {
          if (request.offset !== 0) return server.load(request);
          asked++;
          if (fails) return Promise.reject(new Error("down"));
          if (asked > 1) return server.load(request);
          // The page that the list asks for again as its source is set: held, and when
          // a refresh takes it over, whoever hears of that calls for another.
          request.signal.addEventListener("abort", () => {
            fails = true;
            window.inner = host.refresh();
          });
          return new Promise(() => {});
        },
      };
      await frames(3);
      const first = await host.refresh();
      const second = await window.inner!;
      // The page as the list asks for it once more, which fails as well.
      await frames(3);
      fails = false;
      const before = asked;
      host.retry();
      await frames(5);
      return { statuses: [first.status, second.status], askedAgain: asked - before };
    });
    expect(result).toEqual({ statuses: ["superseded", "failed"], askedAgain: 1 });
  });

  test("an order that the host states as a lookup is given up is the one that counts", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list, row } = fixture;
    await row("row-2").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
    await watchEvents(page);
    const count = await list.evaluate((host: TurboVirtualListElement) => host.count);
    await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      let isFirst = true;
      host.source = {
        load: (request) => server.load(request),
        // Never answered. The first to be given up has the host state a third order.
        locate: ({ signal }) => {
          if (isFirst) {
            isFirst = false;
            signal.addEventListener("abort", () => {
              host.setAttribute("count", String(host.count + 1));
              host.setAttribute("version", "third");
            });
          }
          return new Promise(() => {});
        },
      };
      for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
      host.setAttribute("version", "first");
      for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
      // None at all: nothing to look up, so it would be taken over at once.
      host.setAttribute("count", "0");
      host.setAttribute("version", "second");
      for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
    });
    expect(await eventNames(page)).toEqual([]);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.count)).toBe(count);
    expect(
      await list.evaluate((host) => [host.getAttribute("count"), host.getAttribute("version")]),
    ).toEqual([String(count + 1), "third"]);
    await expect(row("row-2")).toBeAttached();
  });

  test("a refresh called for as a lookup is given up is the one that counts", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list, row, refresh } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await admin("move", { from: 100, to: 6000 });
    const { version } = await admin("state");
    await list.evaluate((host: TurboVirtualListElement) => {
      const server = host.source!;
      let isFirst = true;
      window.refreshLog = [];
      host.source = {
        load: (request) => server.load(request),
        locate(request) {
          if (!isFirst) return server.locate!(request);
          isFirst = false;
          request.signal.addEventListener(
            "abort",
            () => {
              void (async () => {
                window.refreshLog.push(`inner ${(await host.refresh()).status}`);
              })();
            },
            { once: true },
          );
          return new Promise(() => {});
        },
      };
    });
    // The morph waits for the lookup that never answers.
    await refresh();
    await list.evaluate((host: TurboVirtualListElement) => {
      void (async () => {
        window.refreshLog.push(`outer ${(await host.refresh()).status}`);
      })();
    });
    await expect
      .poll(() => page.evaluate(() => window.refreshLog.toSorted()))
      .toEqual(["inner committed", "outer superseded"]);
    expect(await committed(list)).toMatchObject({ version });
  });

  test("a refresh called for as the list is found stale is not ended with what showed it", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const status = await list.evaluate(async (host: TurboVirtualListElement, pending) => {
      let inner: Promise<RefreshResult> | null = null;
      host.addEventListener(
        "turbo-virtual:stale",
        () => {
          inner = host.refresh();
        },
        { once: true },
      );
      // The same version with another count cannot be.
      host.setAttribute("count", String(host.count - 1));
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      if (!inner) return "not called";
      const late = new Promise<string>((resolve) => setTimeout(() => resolve(pending), 2000));
      return Promise.race([(inner as Promise<RefreshResult>).then(({ status }) => status), late]);
    }, PENDING);
    expect(status).toBe("committed");
  });

  test("what a listener states as a request is given up is not taken back", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    const count = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      let isArmed = false;
      let isHeld!: () => void;
      const held = new Promise<void>((resolve) => {
        isHeld = resolve;
      });
      host.source = {
        load(request) {
          if (!isArmed) return server.load(request);
          isArmed = false;
          request.signal.addEventListener(
            "abort",
            () => {
              host.setAttribute("count", String(host.count + 1));
              host.setAttribute("version", "c");
            },
            { once: true },
          );
          isHeld();
          return new Promise(() => {});
        },
      };
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      isArmed = true;
      host.invalidate("row-301");
      await held;
      host.setAttribute("version", "b");
      return host.count;
    });
    await expect
      .poll(async () => (await events(page)).filter(([name]) => name === "refreshed"))
      .toEqual([
        ["refreshed", "list", { count, version: "b" }],
        ["refreshed", "list", { count: count + 1, version: "c" }],
      ]);
  });

  /**
   * Pins row-2 and has the list's first lookup wait for ever, with `act` run as it is
   * given up. Lookups after it are answered as `later` says.
   */
  const holdFirstLookup = (
    list: Fixture["list"],
    act: string,
    later: "never" | "as the list is" = "never",
  ) =>
    list.evaluate(
      (host: TurboVirtualListElement, [act, later]) => {
        const server = host.source!;
        // oxlint-disable-next-line no-implied-eval, typescript/no-implied-eval -- what the listener does is the test's to say
        const run = new Function("host", act) as (host: TurboVirtualListElement) => void;
        let isFirst = true;
        let isAsked!: () => void;
        Object.assign(window, { asked: new Promise<void>((resolve) => (isAsked = resolve)) });
        document.getElementById("row-2")!.setAttribute("data-turbo-virtual-pin", "");
        host.source = {
          load: (request) => (window.holdsLoads ? new Promise(() => {}) : server.load(request)),
          locate(request) {
            if (isFirst) {
              isFirst = false;
              request.signal.addEventListener("abort", () => run(host), { once: true });
              isAsked();
              return new Promise(() => {});
            }
            if (later === "never") return new Promise(() => {});
            // Of whatever version the host states by then, with the rows where they were.
            return Promise.resolve({
              count: Number(host.getAttribute("count")),
              version: host.getAttribute("version")!,
              positions: request.keys.map((key) => ({ key, index: Number(key.slice(4)) - 1 })),
            });
          },
        };
      },
      [act, later] as const,
    );

  test("what a listener states as a refresh takes over from the host is not taken back", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const before = await committed(list);
    await holdFirstLookup(list, `host.setAttribute("version", "c");`);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      // Waits to hear where the pinned row is in the order that is stated.
      host.setAttribute("version", "b");
      await (window as unknown as { asked: Promise<void> }).asked;
      const refreshed = host.refresh();
      const atOnce = host.getAttribute("version");
      const { status } = await refreshed;
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      return { status, atOnce, later: host.getAttribute("version"), has: host.version };
    });
    // The call gave way to what the listener stated, which is what the host still says.
    expect(result).toEqual({ status: "superseded", atOnce: "c", later: "c", has: before.version });
  });

  test("a refresh called for as the host states another order is the one that counts", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const before = await committed(list);
    await watchEvents(page);
    await holdFirstLookup(
      list,
      `window.holdsLoads = true; window.inner = host.refresh();`,
      "as the list is",
    );
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      host.setAttribute("version", "b");
      await (window as unknown as { asked: Promise<void> }).asked;
      // Gives the lookup for b up, and whoever hears of that calls `refresh()`.
      host.setAttribute("version", "c");
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      return { states: host.getAttribute("version"), has: host.version };
    });
    // Nothing comes of c: the call is later, and its page has yet to come.
    expect(result).toEqual({ states: before.version, has: before.version });
    expect(await eventNames(page)).toEqual([]);
  });

  test("a refresh called for as a page is given up is not ended with the order that waits", async ({
    page,
  }) => {
    // Without lookup: an order that does not say where a pinned row is has to wait.
    const { list } = await openList(page, { n: 2000, pageSize: 20, heightProfile: "uniform" });
    const outcome = await list.evaluate(async (host: TurboVirtualListElement, pending) => {
      const server = host.source!;
      let isArmed = false;
      let isHeld!: () => void;
      const held = new Promise<void>((resolve) => (isHeld = resolve));
      let revealed: Promise<HTMLElement | null> | null = null;
      document.getElementById("row-2")!.setAttribute("data-turbo-virtual-pin", "");
      host.source = {
        load(request) {
          if (!isArmed) return server.load(request);
          request.signal.addEventListener(
            "abort",
            () => {
              if (revealed) return;
              void host.refresh();
              // Nobody knows the row: the refresh that was just called for may bring it.
              revealed = host.reveal("row-x");
            },
            { once: true },
          );
          isHeld();
          return new Promise(() => {});
        },
      };
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      isArmed = true;
      host.scrollTop = 900 * 88;
      await held;
      host.setAttribute("version", "b");
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      if (!revealed) return "not called";
      const late = new Promise<string>((resolve) => setTimeout(() => resolve(pending), 500));
      return Promise.race([
        (revealed as Promise<HTMLElement | null>).then((row) => row?.id ?? "null"),
        late,
      ]);
    }, PENDING);
    expect(outcome).toBe(PENDING);
  });

  test("a reveal that waits for a refresh waits for the one that takes over from it", async ({
    page,
  }) => {
    // Without lookup: only a refresh can bring a row that the list has not seen.
    const fixture = await openList(page, { kind: "thread", n: 20, pageSize: 20 });
    const { admin, list } = fixture;
    const { keys } = await admin("append");
    const added = keys.at(-1)!;
    const result = await list.evaluate(async (host: TurboVirtualListElement, added) => {
      const server = host.source!;
      const waiting: Array<() => void> = [];
      let isOpen = false;
      host.source = {
        async load(request) {
          if (!isOpen) await new Promise<void>((resolve) => waiting.push(resolve));
          return server.load({ ...request, signal: new AbortController().signal });
        },
      };
      const first = host.refresh();
      const revealed = host.reveal(added);
      const second = host.refresh();
      isOpen = true;
      for (const open of waiting) open();
      const [a, b, row] = await Promise.all([first, second, revealed]);
      return [a.status, b.status, row?.id ?? null];
    }, added);
    expect(result).toEqual(["superseded", "committed", added]);
  });

  test("the host states what was taken over before a request is given up, and tells of it once", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await goTo(page, "row-300", 15);
    await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      window.refreshLog = [];
      let isArmed = false;
      let isHeld!: () => void;
      const held = new Promise<void>((resolve) => {
        isHeld = resolve;
      });
      host.addEventListener("turbo-virtual:refreshed", () => window.refreshLog.push("refreshed"));
      host.source = {
        load(request) {
          if (!isArmed) return server.load(request);
          isArmed = false;
          request.signal.addEventListener(
            "abort",
            () => {
              window.refreshLog.push(`version ${host.getAttribute("version")} ${host.version}`);
              host.remove();
            },
            { once: true },
          );
          isHeld();
          return new Promise(() => {});
        },
      };
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      isArmed = true;
      // In view, and not in the page that the refresh reads for itself.
      host.invalidate("row-301");
      await held;
    });
    await admin("move", { from: 5000, to: 6000 });
    const { version } = await admin("state");
    const status = await list.evaluate(
      async (host: TurboVirtualListElement) => (await host.refresh()).status,
    );
    expect(status).toBe("committed");
    await frames(page);
    // Told also of a list that the listener has taken out: the order was taken over.
    expect(await page.evaluate(() => window.refreshLog)).toEqual([
      `version ${version} ${version}`,
      "refreshed",
    ]);
  });
});

test.describe("an order that ends or waits, and what the host states meanwhile", () => {
  test("a host that cannot be read leaves what a listener states as the order before it ends", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const lookups: AbortSignal[] = [];
      host.source = {
        load: (request) => server.load(request),
        locate(request) {
          lookups.push(request.signal);
          return new Promise(() => {});
        },
      };
      await frames(5);
      // Another order, which waits to hear where a pinned row is.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      const count = host.getAttribute("count")!;
      host.setAttribute("version", "b");
      while (lookups.length === 0) await frames(1);
      let heard = 0;
      // Whoever hears that the lookup is given up states an order of their own.
      lookups.at(-1)!.addEventListener(
        "abort",
        () => {
          heard++;
          host.setAttribute("count", count);
          host.setAttribute("version", "later");
        },
        { once: true },
      );
      host.setAttribute("count", "many");
      await frames(3);
      return {
        heard,
        count: host.getAttribute("count") === count,
        version: host.getAttribute("version"),
      };
    });
    // Not put back to what the list has: that order is still to be acted on.
    expect(result).toEqual({ heard: 1, count: true, version: "later" });
  });

  test("a refresh() that could not find its pinned row leaves what a listener states as its read ends", async ({
    page,
  }) => {
    const { list, admin } = await openList(page, cards);
    // The row that is pinned below: no page near the reader has it after this.
    await admin("move", { from: 1, to: 6000 });
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const reads: AbortSignal[] = [];
      let lookups = 0;
      host.source = {
        load(request) {
          reads.push(request.signal);
          return server.load(request);
        },
        locate() {
          lookups++;
          // The call's lookups fail; whatever is asked after them is not answered.
          if (lookups <= 2) return Promise.reject(new Error("no lookup"));
          return new Promise(() => {});
        },
      };
      await frames(5);
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      const before = reads.length;
      const call = host.refresh();
      let heard = 0;
      // Whoever hears that the read of the call has ended states an order of their own.
      reads[before]!.addEventListener(
        "abort",
        () => {
          heard++;
          host.setAttribute("version", "later");
        },
        { once: true },
      );
      const { status } = await call;
      await frames(3);
      return { status, heard, version: host.getAttribute("version") };
    });
    expect(result).toEqual({ status: "failed", heard: 1, version: "later" });
  });

  for (const when of ["as it is told", "a microtask after it is told"] as const) {
    test(`an order that is stated again as its lookups fail, ${when}, is looked up again`, async ({
      page,
    }) => {
      const { list } = await openList(page, cards);
      const result = await list.evaluate(async (host: TurboVirtualListElement, later) => {
        const server = host.source!;
        const frames = async (count: number) => {
          for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
        };
        let lookups = 0;
        host.source = {
          load: (request) => server.load(request),
          locate() {
            lookups++;
            if (lookups <= 2) return Promise.reject(new Error("no lookup"));
            return new Promise(() => {});
          },
        };
        await frames(5);
        host
          .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
          .setAttribute("data-turbo-virtual-pin", "");
        let told = 0;
        const again = () => host.setAttribute("version", "b");
        const isTold = new Promise<void>((resolve) => {
          // Told that the rows could not be looked up, the application states the order
          // again: before the refresh has that failure on record.
          host.addEventListener(
            "turbo-virtual:locate-error",
            () => {
              told++;
              if (later) queueMicrotask(again);
              else again();
              resolve();
            },
            { once: true },
          );
        });
        again();
        await isTold;
        await frames(10);
        return { told, lookups, version: host.getAttribute("version") };
      }, when !== "as it is told");
      // A refresh anew, as the README has it: the source is asked again, and the host
      // still states that order.
      expect(result).toEqual({ told: 1, lookups: 3, version: "b" });
    });
  }

  test("an order asks nothing more once a listener has had the host state another as its pages are given up", async ({
    page,
  }) => {
    const { list } = await openList(page, cards);
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const server = host.source!;
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      const pending: AbortSignal[] = [];
      const lookups: string[] = [];
      let hangs = false;
      host.source = {
        load(request) {
          if (!hangs) return server.load(request);
          pending.push(request.signal);
          return new Promise(() => {});
        },
        locate() {
          lookups.push(host.getAttribute("version")!);
          return new Promise(() => {});
        },
      };
      await frames(5);
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      // A page on its way, which an order that has to wait gives up.
      hangs = true;
      host.scrollTop = 40_000;
      for (let frame = 0; frame < 60 && pending.length === 0; frame++) await frames(1);
      let heard = 0;
      pending[0]!.addEventListener(
        "abort",
        () => {
          heard++;
          host.setAttribute("version", "c");
        },
        { once: true },
      );
      host.setAttribute("version", "b");
      await frames(5);
      return { heard, lookups };
    });
    // Only the order that the host states in the end looks its pinned row up.
    expect(result).toEqual({ heard: 1, lookups: ["c"] });
  });

  test("a reveal is not refused while the host states again an order that waited", async ({
    page,
  }) => {
    const { list } = await openList(page, { ...cards, locate: false });
    const result = await list.evaluate(async (host: TurboVirtualListElement) => {
      const frames = async (count: number) => {
        for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
      };
      await frames(5);
      // An order that waits for a pinned row to be let go of: nothing can look it up.
      host
        .querySelectorAll("[data-turbo-virtual-list] > [id]")[1]!
        .setAttribute("data-turbo-virtual-pin", "");
      host.setAttribute("version", "b");
      await frames(5);
      const waiting = await Promise.race([host.reveal("row-900"), frames(3).then(() => "pending")]);
      // Stated again with the means to look rows up, and a reveal in the same turn.
      host.setAttribute("locate", "");
      host.setAttribute("version", "b");
      const revealed = host.reveal("row-900");
      const first = await Promise.race([
        revealed,
        (async () => {
          for (let turn = 0; turn < 5; turn++) await Promise.resolve();
          return "pending";
        })(),
      ]);
      return { waiting, first };
    });
    expect(result).toEqual({ waiting: null, first: "pending" });
  });
});

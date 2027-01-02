import { expect, type Page, test } from "@playwright/test";
import type { RefreshResult, TurboVirtualListElement } from "../../src/index.ts";
import { type Fixture, goTo, type ListOptions, openList, rowRequests } from "./helpers.ts";

/** Without lookup: a row that is out of the slice a refresh brings cannot be found. */
const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform" };

declare global {
  interface Window {
    draftEvents: string[];
    draftResults: Array<RefreshResult["status"] | null>;
  }
}

const watchEvents = (page: Page) =>
  page.evaluate(() => {
    window.draftEvents = [];
    window.draftResults = [];
    for (const name of ["refreshed", "stale", "error", "locate-error"]) {
      document.addEventListener(`turbo-virtual:${name}`, () => window.draftEvents.push(name));
    }
  });

const events = (page: Page) => page.evaluate(() => window.draftEvents);
const results = (page: Page) => page.evaluate(() => window.draftResults);

/** Calls `refresh()` without waiting: how it ends is in {@link results}. */
const startRefresh = (list: Fixture["list"]) =>
  list.evaluate((host: TurboVirtualListElement) => {
    const at = window.draftResults.push(null) - 1;
    void (async () => {
      window.draftResults[at] = (await host.refresh()).status;
    })();
  });

const frames = (page: Page, count = 5) =>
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
function watch(page: Page): { pages: number[]; lookups: number } {
  const seen = { pages: [] as number[], lookups: 0 };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("locate")) seen.lookups++;
    else if (url.pathname === "/rows") seen.pages.push(Number(url.searchParams.get("offset")));
  });
  return seen;
}

const scrollTo = (list: Fixture["list"], index: number) =>
  list.evaluate((host, top) => {
    host.scrollTop = top;
  }, index * 88);

/**
 * A draft in row-150, which has focus and is pinned by the application as well, and the
 * reader at row-1001: far from the rows that a refresh brings.
 */
async function openWithDraft(page: Page, options: ListOptions = cards) {
  const seen = watch(page);
  const fixture = await openList(page, options);
  const { list, row } = fixture;
  await scrollTo(list, 149);
  const input = row("row-150").locator("input");
  await input.fill("unsent draft");
  await input.evaluate((element: HTMLInputElement) => element.setSelectionRange(2, 6));
  await row("row-150").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  const draft = await input.elementHandle();
  await scrollTo(list, 1000);
  await expect(row("row-1001").locator(".t")).toBeAttached();
  await expect(input).toBeFocused();
  await frames(page);
  await watchEvents(page);
  /** Whether the draft is the element that it was, with what was typed and selected. */
  const isIntact = () =>
    input.evaluate(
      (element: HTMLInputElement, old) =>
        element === old &&
        element.value === "unsent draft" &&
        element.selectionStart === 2 &&
        element.selectionEnd === 6,
      draft,
    );
  return { ...fixture, seen, input, isIntact };
}

test.describe("an edit that the list is told of", () => {
  test("an invalidation survives a failed direct refresh", async ({ page }) => {
    const { list, row, admin, heldRequests } = await openList(page, {
      turbo: false,
      n: 20,
      pageSize: 20,
      inline: 20,
    });
    const text = row("row-1").locator(".t");
    await expect(text).toHaveText("cards row-1 rev 0");
    const version = await list.getAttribute("version");
    const firstPage = (url: URL) =>
      url.pathname === "/rows" && url.searchParams.get("offset") === "0";
    let failRefresh!: () => void;
    const gate = new Promise<void>((resolve) => {
      failRefresh = resolve;
    });
    await page.route(
      firstPage,
      async (route) => {
        await gate;
        await route.fulfill({ status: 500 });
      },
      { times: 1 },
    );

    let starts = 0;
    const countStart = (request: { url(): string }) => {
      if (firstPage(new URL(request.url()))) starts++;
    };
    const requests = await rowRequests(page, async () => {
      await admin("hold");
      page.on("request", countStart);
      try {
        const started = page.waitForRequest((request) => firstPage(new URL(request.url())));
        const result = list.evaluate(async (host: TurboVirtualListElement) => {
          const events: string[] = [];
          const controller = new AbortController();
          for (const type of [
            "turbo-virtual:error",
            "turbo-virtual:refreshed",
            "turbo-virtual:stale",
          ]) {
            host.addEventListener(type, () => events.push(type), { signal: controller.signal });
          }
          try {
            return { status: (await host.refresh()).status, events };
          } finally {
            controller.abort();
          }
        });
        await started;
        await admin("bump", { id: "row-1" });
        await list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-1"));
        await frames(page, 2);
        // The page is the refresh's to ask for: the invalidation waits its turn.
        expect(starts).toBe(1);
        failRefresh();
        expect(await result).toEqual({ status: "failed", events: ["turbo-virtual:error"] });
        await heldRequests(1);
        expect(starts).toBe(2);
        await expect(text).toHaveText("cards row-1 rev 0");
      } finally {
        page.off("request", countStart);
        failRefresh();
        await admin("release");
      }
      await expect(text).toHaveText("cards row-1 rev 1");
    });
    expect(requests).toBe(2);
    expect(await list.getAttribute("version")).toBe(version);
  });

  for (const how of ["a row", "every row"] as const) {
    test(`edit wins over older refresh HTML, for ${how} invalidated while the page is read`, async ({
      page,
    }) => {
      const fixture = await openList(page, { ...cards, locate: true });
      const { admin, list, row } = fixture;
      await goTo(page, "row-500", 25);
      await watchEvents(page);
      await admin("hold");
      await startRefresh(list);
      await expect.poll(async () => (await admin("state")).held).toBe(1);
      // Built already, the answer that waits has the row as it was: row-500 is the last
      // of the page at 480, which is the one that the refresh reads.
      await admin("bump", { id: "row-500" });
      await list.evaluate(
        (host: TurboVirtualListElement, key) => host.invalidate(key),
        how === "a row" ? "row-500" : undefined,
      );
      const seen = watch(page);
      await admin("release");
      await expect.poll(() => results(page)).toEqual(["committed"]);
      // Asked for again, as what came is from before the edit.
      await expect(row("row-500").locator(".t")).toHaveText("cards row-500 rev 1");
      expect(seen.pages).toContain(480);
      await expect(row("row-499").locator(".t")).toHaveText("cards row-499 rev 0");
      expect(await events(page)).toEqual(["refreshed"]);
    });
  }

  test("edit wins over older refresh HTML, in the rows of a morph that waits for a lookup", async ({
    page,
  }) => {
    const fixture = await openList(page, { ...cards, locate: true });
    const { admin, list, row, refresh } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    await admin("holdlookups");
    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(async () => (await admin("state")).heldLookups).toBe(1);
    // The morph brought the first rows of the list, row-5 among them, as they were.
    await admin("bump", { id: "row-5" });
    await list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-5"));
    await admin("releaselookups");
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    const seen = watch(page);
    await goTo(page, "row-5");
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
    // Its neighbors came with the morph, and are not asked for again for its sake alone.
    await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 0");
    expect(seen.pages).toEqual([0]);
    expect(await events(page)).toEqual(["refreshed"]);
  });

  test("an invalidation of a row that the list has not seen gives up no page", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, list, row } = fixture;
    await admin("hold");
    await scrollTo(list, 452);
    await expect.poll(async () => (await admin("state")).held).toBe(2);
    const seen = watch(page);
    // One of the rows that are on their way, and one that is nowhere near.
    await admin("bump", { id: "row-455" });
    await list.evaluate((host: TurboVirtualListElement) => {
      for (let n = 0; n < 20; n++) host.invalidate("row-9999");
      host.invalidate("row-455");
    });
    await frames(page);
    expect(seen.pages).toEqual([]);
    expect((await admin("state")).held).toBe(2);
    await admin("release");
    // The rows beside it are taken as they came; the row itself is asked for once more.
    await expect(row("row-454").locator(".t")).toHaveText("cards row-454 rev 0");
    await expect(row("row-455").locator(".t")).toHaveText("cards row-455 rev 1");
    expect(seen.pages).toEqual([440]);
  });
});

test.describe("a new order that cannot place a draft, without lookup", () => {
  test("a deferred draft pauses page loads until the current window can resume", async ({
    page,
  }) => {
    const { admin, list, row, refresh, seen, input, isIntact } = await openWithDraft(page, {
      ...cards,
      recover: true,
    });
    const before = await committed(list);
    await admin("move", { from: 5000, to: 100 });
    const next = await admin("state");
    await refresh();
    await frames(page);
    // The host says what is to come, the list what it has.
    expect(await committed(list)).toEqual({
      count: before.count,
      version: before.version,
      attributes: [String(next.count), next.version],
    });
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);

    // Rows that are held stay readable; where none are held, placeholders, and no request.
    seen.pages.length = 0;
    await scrollTo(list, 1005);
    await expect(row("row-1010").locator(".t")).toHaveText("cards row-1010 rev 0");
    await scrollTo(list, 3000);
    await expect(list.locator(".placeholder").first()).toBeAttached();
    await frames(page);
    expect(seen.pages).toEqual([]);
    expect(seen.lookups).toBe(0);
    expect(await events(page)).toEqual([]);
    expect(await isIntact()).toBe(true);

    // Focus goes, and the Pin of the application still holds the row.
    await input.evaluate((element: HTMLInputElement) => element.blur());
    await frames(page);
    expect((await committed(list)).version).toBe(before.version);
    expect(seen.pages).toEqual([]);

    // Let go of altogether: the order is taken over, and the rows in view are asked for.
    await row("row-150").evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect.poll(() => seen.pages.length).toBeGreaterThan(0);
    await expect(
      list.locator("[data-turbo-virtual-list] > :not(.placeholder)").first(),
    ).toBeAttached();
    expect(await events(page)).toEqual(["refreshed"]);
    expect(seen.lookups).toBe(0);
  });

  test("a deferred direct refresh settles only when its outcome is known", async ({ page }) => {
    const { admin, list, row, seen, input } = await openWithDraft(page);
    const before = await committed(list);
    await admin("move", { from: 5000, to: 100 });
    const next = await admin("state");
    seen.pages.length = 0;
    await startRefresh(list);
    // The page where the reader is has come, and is all that was asked for.
    await expect.poll(() => seen.pages).toEqual([980]);
    await frames(page, 10);
    expect(await results(page)).toEqual([null]);
    expect(await committed(list)).toEqual(before);
    seen.pages.length = 0;

    await input.evaluate((element: HTMLInputElement) => element.blur());
    await frames(page, 10);
    expect(await results(page)).toEqual([null]);
    expect(await events(page)).toEqual([]);
    expect(seen.pages).toEqual([]);

    await row("row-150").evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
    await expect.poll(() => results(page)).toEqual(["committed"]);
    expect(await committed(list)).toEqual({
      count: next.count,
      version: next.version,
      attributes: [String(next.count), next.version],
    });
    await frames(page);
    expect(await events(page)).toEqual(["refreshed"]);
    // Let go of, the row has gone with the rest that is out of view.
    await expect(row("row-150")).toHaveCount(0);
  });

  test("a deferred direct refresh gives way to a later one, and ends with the element", async ({
    page,
  }) => {
    const { admin, list, seen, isIntact } = await openWithDraft(page);
    await admin("move", { from: 5000, to: 100 });
    seen.pages.length = 0;
    await startRefresh(list);
    // The page where the reader is has come, and is all that was asked for.
    await expect.poll(() => seen.pages).toEqual([980]);
    await frames(page);
    expect(await results(page)).toEqual([null]);

    await startRefresh(list);
    expect(await results(page)).toEqual(["superseded", null]);
    await frames(page, 10);
    expect(await results(page)).toEqual(["superseded", null]);
    expect(await isIntact()).toBe(true);

    await list.evaluate((host) => host.remove());
    expect(await results(page)).toEqual(["superseded", "disconnected"]);
    expect(await events(page)).toEqual([]);
  });

  for (const how of ["a morph", "a call of refresh()"] as const) {
    test(`${how} goes on once rows can be looked up, with the draft kept`, async ({ page }) => {
      const { admin, list, row, refresh, seen, isIntact } = await openWithDraft(page);
      const before = await committed(list);
      await admin("move", { from: 5000, to: 100 });
      const next = await admin("state");
      if (how === "a morph") await refresh();
      else {
        seen.pages.length = 0;
        await startRefresh(list);
        await expect.poll(() => seen.pages).toEqual([980]);
      }
      await frames(page);
      expect((await committed(list)).version).toBe(before.version);
      expect(seen.lookups).toBe(0);

      await list.evaluate((host) => host.setAttribute("locate", ""));
      await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
      // Found where it is now, one row further on.
      await expect(row("row-150")).toHaveAttribute("data-index", "150");
      expect(await isIntact()).toBe(true);
      expect(seen.lookups).toBe(1);
      await frames(page);
      expect(await events(page)).toEqual(["refreshed"]);
      if (how !== "a morph") expect(await results(page)).toEqual(["committed"]);
    });
  }
});

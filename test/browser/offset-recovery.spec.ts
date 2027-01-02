import { expect, type Page, test } from "@playwright/test";
import type { RefreshResult, TurboVirtualListElement } from "../../src/index.ts";
import { expectPlace, type Fixture, goTo, type ListOptions, openList } from "./helpers.ts";

const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform", locate: true };

declare global {
  interface Window {
    recoveryEvents: string[];
    recoveryResults: Array<RefreshResult["status"] | null>;
  }
}

const watchEvents = (page: Page) =>
  page.evaluate(() => {
    window.recoveryEvents = [];
    window.recoveryResults = [];
    for (const name of ["refreshed", "stale", "error", "locate-error"]) {
      document.addEventListener(`turbo-virtual:${name}`, () => window.recoveryEvents.push(name));
    }
  });

const events = (page: Page) => page.evaluate(() => window.recoveryEvents);
const results = (page: Page) => page.evaluate(() => window.recoveryResults);

const startRefresh = (list: Fixture["list"]) =>
  list.evaluate((host: TurboVirtualListElement) => {
    const at = window.recoveryResults.push(null) - 1;
    void (async () => {
      window.recoveryResults[at] = (await host.refresh()).status;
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

/** How often the fixture has been asked to look rows up. */
const lookups = async ({ admin }: Fixture) => (await admin("state")).lookups;

/** The reader at row-300, and with `draft` an unsent draft in row-9000, which has focus. */
async function open(page: Page, { draft }: { draft: boolean }) {
  const fixture = await openList(page, cards);
  const input = fixture.row("row-9000").locator("input");
  if (draft) {
    await goTo(page, "row-9000");
    await input.fill("unsent");
  }
  await goTo(page, "row-300", 15);
  await watchEvents(page);
  const before = await committed(fixture.list);
  await fixture.admin("move", { from: 100, to: 6000 });
  const next = await fixture.admin("state");
  return { ...fixture, input, before, next, asked: await lookups(fixture) };
}

test.describe("a lookup for a refresh that fails", () => {
  test("once: it is made again, and nobody hears of it", async ({ page }) => {
    const fixture = await open(page, { draft: true });
    const { admin, list, refresh, input, next, asked } = fixture;
    await admin("faillookups", { count: 1 });
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    expect((await lookups(fixture)) - asked).toBe(2);
    await expect(input).toHaveValue("unsent");
    await expect(input).toBeFocused();
    await expectPlace(page, "row-300", 15);
    expect(await events(page)).toEqual(["refreshed"]);
  });

  test("twice, with only the reader's place at stake: the order is taken over all the same", async ({
    page,
  }) => {
    const fixture = await open(page, { draft: false });
    const { admin, list, refresh, row, next, asked } = fixture;
    // The rows around the reader are not in what the morph brings.
    await admin("faillookups", { count: 2 });
    await refresh();
    await expect
      .poll(() => committed(list))
      .toEqual({
        count: next.count,
        version: next.version,
        attributes: [String(next.count), next.version],
      });
    expect((await lookups(fixture)) - asked).toBe(2);
    // Where the reader was by the count of rows: row-300 has moved up by one.
    await expect(row("row-301")).toHaveAttribute("data-index", "299");
    await expect(row("row-301").locator(".t")).toBeAttached();
    expect(await events(page)).toEqual(["locate-error", "refreshed"]);
    await frames(page);
    expect((await lookups(fixture)) - asked).toBe(2);
    await fixture.expectKeysMatchServer();
  });

  test("twice, with a draft at stake: the list stays, and retry() has the order taken over", async ({
    page,
  }) => {
    const fixture = await open(page, { draft: true });
    const { admin, list, refresh, input, before, next, asked } = fixture;
    await admin("faillookups", { count: 2 });
    await refresh();
    await expect.poll(() => events(page)).toEqual(["locate-error"]);
    await frames(page);
    // The host says again what the list has.
    expect(await committed(list)).toEqual(before);
    expect((await lookups(fixture)) - asked).toBe(2);
    await expect(input).toHaveValue("unsent");
    await expect(input).toBeFocused();
    await expectPlace(page, "row-300", 15);

    await list.evaluate((host: TurboVirtualListElement) => {
      host.retry();
      // Asked for once, however often it is called for.
      host.retry();
    });
    await expect
      .poll(() => committed(list))
      .toEqual({
        count: next.count,
        version: next.version,
        attributes: [String(next.count), next.version],
      });
    expect((await lookups(fixture)) - asked).toBe(3);
    await expect(input).toHaveValue("unsent");
    await expect(input).toBeFocused();
    await expectPlace(page, "row-300", 15);
    expect(await events(page)).toEqual(["locate-error", "refreshed"]);
    await fixture.expectKeysMatchServer();
  });

  test("twice, and another source is set: that one is asked, and the order taken over", async ({
    page,
  }) => {
    const fixture = await open(page, { draft: true });
    const { admin, list, refresh, input, next, asked } = fixture;
    await admin("faillookups", { count: 2 });
    await refresh();
    await expect.poll(() => events(page)).toEqual(["locate-error"]);
    await list.evaluate((host: TurboVirtualListElement) => {
      const http = host.source!;
      host.source = { load: (r) => http.load(r), locate: (r) => http.locate!(r) };
    });
    await expect
      .poll(() => committed(list))
      .toEqual({
        count: next.count,
        version: next.version,
        attributes: [String(next.count), next.version],
      });
    expect((await lookups(fixture)) - asked).toBe(3);
    await expect(input).toHaveValue("unsent");
    await expect(input).toBeFocused();
  });

  test("twice, for a call of refresh(): it has failed, and retry() changes the list and not that", async ({
    page,
  }) => {
    const fixture = await open(page, { draft: true });
    const { admin, list, input, before, next } = fixture;
    await admin("faillookups", { count: 2 });
    await startRefresh(list);
    await expect.poll(() => results(page)).toEqual(["failed"]);
    expect(await events(page)).toEqual(["locate-error"]);
    expect(await committed(list)).toEqual(before);
    await expect(input).toHaveValue("unsent");

    await list.evaluate((host: TurboVirtualListElement) => host.retry());
    await expect
      .poll(() => committed(list))
      .toEqual({
        count: next.count,
        version: next.version,
        attributes: [String(next.count), next.version],
      });
    await expect(input).toHaveValue("unsent");
    await expectPlace(page, "row-300", 15);
    expect(await results(page)).toEqual(["failed"]);
    expect(await events(page)).toEqual(["locate-error", "refreshed"]);
  });

  test("twice, and a later refresh comes before any retry: that one counts", async ({ page }) => {
    const fixture = await open(page, { draft: true });
    const { admin, list, refresh, input, next } = fixture;
    await admin("faillookups", { count: 2 });
    await refresh();
    await expect.poll(() => events(page)).toEqual(["locate-error"]);
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect(input).toHaveValue("unsent");
    expect(await events(page)).toEqual(["locate-error", "refreshed"]);
    // Nothing is left to ask again.
    const asked = await lookups(fixture);
    await list.evaluate((host: TurboVirtualListElement) => host.retry());
    await frames(page);
    expect(await lookups(fixture)).toBe(asked);
    expect(await events(page)).toEqual(["locate-error", "refreshed"]);
  });
});

test.describe("a reveal on a list that refreshes itself", () => {
  /** A draft far from the reader, and a server that has moved a row since the list opened. */
  async function openStale(page: Page) {
    const fixture = await openList(page, { ...cards, recover: true });
    const { admin, list, row } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    const before = await committed(list);
    await admin("move", { from: 100, to: 6000 });
    const next = await admin("state");
    const isLookup = (url: URL) => url.pathname === "/rows" && url.searchParams.has("locate");
    return { ...fixture, before, next, isLookup };
  }

  test("waits for the rows of the new order to be found, also after Turbo is done", async ({
    page,
  }) => {
    const { list, next, isLookup } = await openStale(page);
    // The lookup of the reveal shows the list to be stale; that of the refresh is held.
    let asked = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(isLookup, async (route) => {
      if (++asked === 2) await gate;
      await route.fallback();
    });
    const found = list.evaluate(async (host: TurboVirtualListElement) => {
      const first = await host.reveal("row-700");
      return first ? [first.id, first.dataset["index"]] : null;
    });
    await expect.poll(() => asked).toBe(2);
    // Turbo has long rendered, and is idle.
    await frames(page, 20);
    expect(await events(page)).toEqual(["stale"]);
    release();
    expect(await found).toEqual(["row-700", "698"]);
    expect(await committed(list)).toMatchObject({ version: next.version });
    await expectPlace(page, "row-700", 0);
    expect(await events(page)).toEqual(["stale", "refreshed"]);
  });

  test("answers null at once when the refresh cannot find a draft's row", async ({ page }) => {
    const { list, row, before, isLookup } = await openStale(page);
    // The lookups of the refresh fail, both of them.
    let asked = 0;
    await page.route(isLookup, async (route) => {
      if (++asked === 1) await route.fallback();
      else await route.fulfill({ status: 500 });
    });
    const answer = await list.evaluate(async (host: TurboVirtualListElement) => {
      const start = performance.now();
      const found = await host.reveal("row-700");
      return [found?.id ?? null, performance.now() - start < 5000];
    });
    expect(answer).toEqual([null, true]);
    expect(asked).toBe(3);
    expect(await committed(list)).toEqual(before);
    await expect(row("row-9000").locator("input")).toHaveValue("unsent");
    expect(await events(page)).toEqual(["stale", "locate-error"]);
  });
});

test.describe("a reveal while no page comes for the list as it is", () => {
  const reveal = (list: Fixture["list"], key: string) =>
    list.evaluate(async (host: TurboVirtualListElement, key) => {
      const started = performance.now();
      const row = await host.reveal(key);
      return { id: row?.id ?? null, ms: performance.now() - started };
    }, key);

  test("a refresh that cannot find a draft's row ends the reveal that waited, and new ones", async ({
    page,
  }) => {
    const fixture = await open(page, { draft: true });
    const { list, refresh, next } = fixture;
    const isLookup = (url: URL) => url.pathname === "/rows" && url.searchParams.has("locate");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    await page.route(isLookup, async (route) => {
      asked++;
      await gate;
      await route.fulfill({ status: 500 });
    });
    await refresh();
    await expect.poll(() => asked).toBe(1);
    // Waits for the order that is on its way to tell where the row is.
    await list.evaluate((host: TurboVirtualListElement) => {
      window.recoveryResults = [];
      void (async () => {
        const row = await host.reveal("row-7000");
        window.recoveryEvents.push(`revealed ${row?.id ?? null}`);
      })();
    });
    await frames(page);
    expect(await events(page)).toEqual([]);
    release();
    await expect.poll(() => events(page)).toContain("revealed null");
    await expect.poll(() => events(page)).toContain("locate-error");
    await expectPlace(page, "row-300", 15);

    // Nobody knows where it is, and nobody is asked: null at once, with nobody moved.
    const unseen = await reveal(list, "row-7500");
    expect(unseen.id).toBeNull();
    expect(unseen.ms).toBeLessThan(500);
    expect(asked).toBe(2);
    await expectPlace(page, "row-300", 15);
    // Nor is a row shown whose content is held: until the order that waits is asked for
    // again, nothing that the list has can be gone by.
    const held = await reveal(list, "row-302");
    expect(held.id).toBeNull();
    expect(held.ms).toBeLessThan(500);
    await expectPlace(page, "row-300", 15);

    await page.unrouteAll();
    const before = await events(page);
    await list.evaluate((host: TurboVirtualListElement) => host.retry());
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await frames(page);
    // The reveals that were answered stay answered.
    expect(await events(page)).toEqual([...before, "refreshed"]);
    await expectPlace(page, "row-300", 15);
    // And one that is made now goes where it is asked to.
    expect((await reveal(list, "row-302")).id).toBe("row-302");
  });

  test("a list that is known to be stale answers null without moving the reader or asking", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { list } = fixture;
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    const asked = await lookups(fixture);
    // The same version with another count cannot be.
    await list.evaluate((host: TurboVirtualListElement) =>
      host.setAttribute("count", String(host.count + 1)),
    );
    await expect.poll(() => events(page)).toEqual(["stale"]);
    const top = await list.evaluate((host) => host.scrollTop);
    const known = await reveal(list, "row-319");
    expect(known.id).toBeNull();
    const unseen = await reveal(list, "row-7000");
    expect(unseen.id).toBeNull();
    expect(unseen.ms).toBeLessThan(500);
    await frames(page);
    expect(await list.evaluate((host) => host.scrollTop)).toBe(top);
    expect(await lookups(fixture)).toBe(asked);
  });

  test("a list without rows answers null without asking", async ({ page }) => {
    const fixture = await openList(page, { ...cards, n: 0 });
    const asked = await lookups(fixture);
    const answer = await reveal(fixture.list, "row-1");
    expect(answer.id).toBeNull();
    expect(await lookups(fixture)).toBe(asked);
  });

  test("without lookup, a row that a refresh under way brings is revealed", async ({ page }) => {
    const fixture = await openList(page, { ...cards, locate: false });
    const { admin, list } = fixture;
    await watchEvents(page);
    await admin("prepend");
    const key = (await admin("state")).keys[0]!;
    await admin("hold");
    await startRefresh(list);
    await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
    const revealed = list.evaluate(
      async (host: TurboVirtualListElement, key) => (await host.reveal(key))?.id ?? null,
      key,
    );
    await frames(page);
    await admin("release");
    expect(await revealed).toBe(key);
    expect(await results(page)).toEqual(["committed"]);
  });
});

test("where rows are looked up is read once the host is done changing", async ({ page }) => {
  const fixture = await openList(page, cards);
  const { admin, list, row } = fixture;
  await goTo(page, "row-9000");
  await row("row-9000").locator("input").fill("unsent");
  await goTo(page, "row-300", 15);
  await list.evaluate((host) => host.removeAttribute("locate"));
  await admin("move", { from: 100, to: 6000 });
  const { version } = await admin("state");
  // Nobody can say where the draft's row is: the new order waits.
  await list.evaluate((host, version) => host.setAttribute("version", version), version);
  await frames(page);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.version)).not.toBe(version);
  const asked: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("locate")) asked.push(url.pathname);
  });
  await list.evaluate((host) => {
    host.setAttribute("locate", "/nowhere");
    host.setAttribute("locate", "");
  });
  await expect.poll(() => committed(list)).toMatchObject({ version });
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((path) => path === "/rows")).toBe(true);
  await expect(row("row-9000").locator("input")).toHaveValue("unsent");
});

import { expect, type Page, test } from "@playwright/test";
import type { PageSource, TurboVirtualListElement } from "../../src/index.ts";
import { expectPlace, type Fixture, type ListOptions, openList, place } from "./helpers.ts";

const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform", locate: true };

declare global {
  interface Window {
    /** What reveals that a test left pending came to: an id, null, or nothing yet. */
    reveals: Record<string, string | null>;
    locateErrors: Array<{ keys: readonly string[]; error: string }>;
  }
}

/** Calls `reveal` without waiting for it; {@link outcome} tells what came of it. */
const start = (page: Page, key: string, options: { focus?: boolean } = {}, listId = "list") =>
  page.evaluate(
    ([key, options, listId]) => {
      window.reveals ??= {};
      const host = document.getElementById(listId) as TurboVirtualListElement;
      void (async () => {
        const row = await host.reveal(key, options);
        window.reveals[key] = row?.id ?? null;
      })();
    },
    [key, options, listId] as const,
  );

/** What a reveal from {@link start} resolved with; undefined while it has not. */
const outcome = (page: Page, key: string) => page.evaluate((key) => window.reveals?.[key], key);

const reveal = (page: Page, key: string, options: { focus?: boolean } = {}, listId = "list") =>
  page.evaluate(
    async ([key, options, listId]) => {
      const host = document.getElementById(listId) as TurboVirtualListElement;
      return (await host.reveal(key, options))?.id ?? null;
    },
    [key, options, listId] as const,
  );

const scrollTop = (page: Page) => page.locator("#list").evaluate((host) => host.scrollTop);

/** Requests to the fixture for pages and for lookups from now on. */
function watch(page: Page): { pages: string[]; lookups: URL[] } {
  const seen = { pages: [] as string[], lookups: [] as URL[] };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("locate")) seen.lookups.push(url);
    else if (url.pathname === "/rows") seen.pages.push(url.searchParams.get("offset")!);
  });
  return seen;
}

const lookups = async ({ admin }: Fixture) => (await admin("state")).lookups;

test("a row that the list has not seen is looked up, and revealed", async ({ page }) => {
  const seen = watch(page);
  const fixture = await openList(page, cards);
  expect(await reveal(page, "row-9000", { focus: true })).toBe("row-9000");
  await expectPlace(page, "row-9000", 0);
  await expect(fixture.row("row-9000")).toBeFocused();
  await expect(fixture.row("row-9000")).toHaveAttribute("data-index", "8999");
  expect(seen.lookups).toHaveLength(1);
  expect(seen.lookups[0]!.searchParams.get("locate")).toBe("row-9000");
  expect(seen.pages.filter((offset) => offset === "8980")).toHaveLength(1);
  await fixture.expectKeysMatchServer();

  // Known now: revealed again without asking.
  await page.locator("#list").evaluate((host) => {
    host.scrollTop -= 300;
  });
  expect(await reveal(page, "row-9000")).toBe("row-9000");
  expect(await lookups(fixture)).toBe(1);
});

test("a row that is known is revealed without a lookup", async ({ page }) => {
  const fixture = await openList(page, cards);
  expect(await reveal(page, "row-15")).toBe("row-15");
  await expectPlace(page, "row-15", 0);
  expect(await lookups(fixture)).toBe(0);
});

test("without lookup, a row that the list has not seen resolves null and nothing moves", async ({
  page,
}) => {
  const seen = watch(page);
  await openList(page, { ...cards, locate: false });
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = 100;
  });
  const before = await place(page);
  expect(await reveal(page, "row-9000", { focus: true })).toBeNull();
  expect(await place(page)).toEqual(before);
  expect(seen.lookups).toEqual([]);
  expect(seen.pages).toEqual([]);
});

test("a row that is not in the list resolves null and nothing moves", async ({ page }) => {
  const fixture = await openList(page, cards);
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = 100;
  });
  const before = await place(page);
  expect(await reveal(page, "no-such-row", { focus: true })).toBeNull();
  expect(await place(page)).toEqual(before);
  expect(await lookups(fixture)).toBe(1);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

test("unknown target survives intermediate renders", async ({ page }) => {
  const seen = watch(page);
  const fixture = await openList(page, cards);
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = 100;
  });
  const before = await place(page);
  await fixture.admin("holdlookups");
  await start(page, "row-451", { focus: true });
  await expect.poll(async () => (await fixture.admin("state")).heldLookups).toBe(1);

  // Rendered again and again: nothing is sought, and nobody is moved.
  for (let time = 0; time < 2; time++) {
    await page.locator("#list").evaluate((host: TurboVirtualListElement) => host.retry());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }
  expect(await outcome(page, "row-451")).toBeUndefined();
  expect(await place(page)).toEqual(before);
  expect(seen.pages).toEqual([]);

  await fixture.admin("releaselookups");
  await expect.poll(() => outcome(page, "row-451")).toBe("row-451");
  await expectPlace(page, "row-451", 0);
  await expect(fixture.row("row-451")).toHaveAttribute("data-index", "450");
  // With its content: a placeholder is never what a reveal resolves with, or focuses.
  await expect(fixture.row("row-451").locator(".t")).toHaveText("cards row-451 rev 0");
  await expect(fixture.row("row-451")).toBeFocused();
  expect(seen.pages.filter((offset) => offset === "440")).toHaveLength(1);
  expect(seen.lookups).toHaveLength(1);
});

test("a page that arrives under the reader does not end a reveal that waits for its lookup", async ({
  page,
}) => {
  const fixture = await openList(page, { ...cards, tall: 452 });
  const { admin, row } = fixture;
  // The reader 12 px into the placeholder at index 451, whose page is held back.
  await admin("hold");
  const depth = () =>
    page.locator("#list").evaluate((host) => {
      const at = host.querySelector('#rows > [data-index="451"]');
      const edge = host.getBoundingClientRect().top + host.clientTop;
      return at ? edge - at.getBoundingClientRect().top : null;
    });
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = 451 * 88;
  });
  await expect.poll(depth).not.toBeNull();
  const off = (await depth())!;
  await page.locator("#list").evaluate((host, by) => {
    host.scrollTop += by;
  }, 12 - off);
  await expect.poll(depth).toBeCloseTo(12, 0);

  await admin("holdlookups");
  await start(page, "row-9000", { focus: true });
  await expect.poll(async () => (await admin("state")).heldLookups).toBe(1);

  // The page comes first: its row takes the placeholder's place, at the same pixel.
  await admin("release");
  await expect(row("row-452").locator(".t")).toBeAttached();
  await expectPlace(page, "row-452", 12);
  expect(await outcome(page, "row-9000")).toBeUndefined();

  await admin("releaselookups");
  await expect.poll(() => outcome(page, "row-9000")).toBe("row-9000");
  await expectPlace(page, "row-9000", 0);
  await expect(row("row-9000")).toBeFocused();
  expect(await lookups(fixture)).toBe(1);
});

test("a lookup that fails resolves null, says so, and the next reveal asks again", async ({
  page,
}) => {
  const fixture = await openList(page, cards);
  await page.evaluate(() => {
    window.locateErrors = [];
    document.addEventListener("turbo-virtual:locate-error", ({ detail, target }) => {
      const error = detail.error instanceof Error ? detail.error.name : String(detail.error);
      if ((target as Element).id === "list") window.locateErrors.push({ keys: detail.keys, error });
    });
  });
  await fixture.admin("faillookups", { count: 1 });
  const before = await scrollTop(page);
  expect(await reveal(page, "row-9000")).toBeNull();
  expect(await scrollTop(page)).toBe(before);
  expect(await page.evaluate(() => window.locateErrors)).toEqual([
    { keys: ["row-9000"], error: "Error" },
  ]);
  expect(await page.locator("#list").evaluate((host: TurboVirtualListElement) => host.stale)).toBe(
    false,
  );

  expect(await reveal(page, "row-9000")).toBe("row-9000");
  expect(await lookups(fixture)).toBe(2);
  expect(await page.evaluate(() => window.locateErrors)).toHaveLength(1);
});

test("a later reveal ends one that waits, whose answer then moves nothing", async ({ page }) => {
  const fixture = await openList(page, cards);
  await fixture.admin("holdlookups");
  await start(page, "row-9000", { focus: true });
  await expect.poll(async () => (await fixture.admin("state")).heldLookups).toBe(1);
  await start(page, "row-5000");
  await expect.poll(() => outcome(page, "row-9000")).toBeNull();

  await fixture.admin("releaselookups");
  await expect.poll(() => outcome(page, "row-5000")).toBe("row-5000");
  await expectPlace(page, "row-5000", 0);
  await expect(fixture.row("row-9000")).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

test("a reader who scrolls ends a reveal that waits, and stays where they went", async ({
  page,
}) => {
  const fixture = await openList(page, cards);
  await fixture.admin("holdlookups");
  await start(page, "row-9000", { focus: true });
  await expect.poll(async () => (await fixture.admin("state")).heldLookups).toBe(1);
  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await page.mouse.wheel(0, 150);
  await expect.poll(() => outcome(page, "row-9000")).toBeNull();
  await expect.poll(() => scrollTop(page)).toBe(150);

  await fixture.admin("releaselookups");
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await scrollTop(page)).toBe(150);
  await expect(fixture.row("row-9000")).toHaveCount(0);
});

test.describe("where the list looks rows up", () => {
  test("is read at each lookup, and one that is under way finishes where it began", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await admin("hold");
    await admin("holdlookups");
    await page.locator("#list").evaluate((host) => {
      host.scrollTop = 2000 * 88;
    });
    await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const { held } = await admin("state");
    const pagesBefore = [...seen.pages];
    await start(page, "row-9000");
    await expect.poll(() => seen.lookups.length).toBe(1);

    // Somewhere else from now on: nothing that is under way is given up or asked again.
    const dedicated = (await list.getAttribute("src"))!.replace("/rows?", "/locate?");
    await list.evaluate((host, where) => host.setAttribute("locate", where), dedicated);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(seen.lookups).toHaveLength(1);
    expect(seen.pages).toEqual(pagesBefore);
    expect((await admin("state")).held).toBe(held);

    await admin("releaselookups");
    await admin("release");
    await expect.poll(() => outcome(page, "row-9000")).toBe("row-9000");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/rows"]);

    // A row that is still unknown is asked for at the new place.
    expect(await reveal(page, "row-6000")).toBe("row-6000");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/rows", "/locate"]);

    // And nowhere, once the attribute is gone.
    await list.evaluate((host) => host.removeAttribute("locate"));
    const before = await place(page);
    expect(await reveal(page, "row-3000")).toBeNull();
    expect(seen.lookups).toHaveLength(2);
    expect(await place(page)).toEqual(before);

    // Back: a bare attribute asks where the pages come from.
    await list.evaluate((host) => host.setAttribute("locate", ""));
    expect(await reveal(page, "row-3000")).toBe("row-3000");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/rows", "/locate", "/rows"]);
  });

  test("a failure under the place it began at is that reveal's, and the next asks the new place", async ({
    page,
  }) => {
    const seen = watch(page);
    const { admin, list } = await openList(page, cards);
    await admin("holdlookups");
    await admin("faillookups", { count: 1 });
    await start(page, "row-9000");
    await expect.poll(() => seen.lookups.length).toBe(1);
    const dedicated = (await list.getAttribute("src"))!.replace("/rows?", "/locate?");
    await list.evaluate((host, where) => host.setAttribute("locate", where), dedicated);
    await admin("releaselookups");
    await expect.poll(() => outcome(page, "row-9000")).toBeNull();
    expect(seen.lookups).toHaveLength(1);
    expect(await reveal(page, "row-9000")).toBe("row-9000");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/rows", "/locate"]);
  });

  test("is for a source of the application's to say for itself", async ({ page }) => {
    const seen = watch(page);
    const { list } = await openList(page, cards);
    const use = (kind: "loads only" | "forwards" | "none") =>
      list.evaluate((host: TurboVirtualListElement, kind) => {
        const own = ((window as unknown as { own?: PageSource }).own ??= host.source!);
        if (kind === "none") host.source = null;
        else if (kind === "loads only") host.source = { load: (request) => own.load(request) };
        else {
          host.source = {
            load: (request) => own.load(request),
            locate: (request) => own.locate!(request),
          };
        }
      }, kind);

    // The list's own source can, as the attribute says.
    expect(await list.evaluate((host: TurboVirtualListElement) => typeof host.source!.locate)).toBe(
      "function",
    );

    await use("loads only");
    expect(await reveal(page, "row-9000")).toBeNull();
    expect(seen.lookups).toEqual([]);

    await use("forwards");
    expect(await reveal(page, "row-9000")).toBe("row-9000");
    expect(seen.lookups).toHaveLength(1);

    // The attribute is not the wrapper's to heed, but the source behind it does.
    await list.evaluate((host) => host.removeAttribute("locate"));
    expect(await reveal(page, "row-6000")).toBeNull();
    expect(seen.lookups).toHaveLength(1);
    expect(
      await list.evaluate((host: TurboVirtualListElement) => {
        const { own } = window as unknown as { own: PageSource };
        return [typeof host.source!.locate, typeof own.locate];
      }),
    ).toEqual(["function", "undefined"]);

    // Its own source again, with what the host says now.
    await list.evaluate((host) => host.setAttribute("locate", ""));
    await use("none");
    expect(await reveal(page, "row-6000")).toBe("row-6000");
    expect(seen.lookups).toHaveLength(2);
  });
});

test("a reveal made as the reader types is not ended by the browser showing the field", async ({
  page,
}) => {
  await openList(page, cards);
  expect(await reveal(page, "row-9000")).toBe("row-9000");
  await page.evaluate(() => {
    window.reveals = {};
    const host = document.getElementById("list") as TurboVirtualListElement;
    // As an application that goes to a row as soon as something is typed. Firefox brings
    // a field that was just typed in into view a moment later, from wherever the list
    // has gone by then, and with nothing of the reader's to tell it by.
    const go = async () => {
      const row = await host.reveal("row-300", { align: "start" });
      window.reveals["row-300"] = row?.id ?? null;
    };
    host.addEventListener("input", () => void go(), { once: true });
  });
  await page.locator("#row-9000 input").fill("unsent");
  await expect.poll(() => outcome(page, "row-300")).toBe("row-300");
  await expectPlace(page, "row-300", 0);
  // The field goes with the reader's draft in it, and is there to come back to.
  await expect(page.locator("#row-9000 input")).toHaveValue("unsent");
});

test("a reader who scrolls right after typing ends a reveal, where the browser does not scroll by itself", async ({
  page,
  browserName,
}) => {
  // Firefox does: there, scrolling in the frames after an edit is taken for the browser's.
  test.skip(browserName === "firefox");
  const { admin, list } = await openList(page, cards);
  expect(await reveal(page, "row-300")).toBe("row-300");
  await admin("holdlookups");
  await page.evaluate(() => {
    window.reveals = {};
    const host = document.getElementById("list") as TurboVirtualListElement;
    host.addEventListener(
      "input",
      () => {
        void (async () => {
          window.reveals["row-9000"] = (await host.reveal("row-9000"))?.id ?? null;
        })();
        // With nothing but scrolling to tell it by, and the field still in view.
        requestAnimationFrame(() => {
          host.scrollTop += 17;
        });
      },
      { once: true },
    );
  });
  await page.locator("#row-300 input").fill("unsent");
  await expect.poll(() => outcome(page, "row-9000")).toBeNull();
  await expect(page.locator("#row-300 input")).toBeInViewport();
  await admin("releaselookups");
  expect(await list.evaluate((host) => host.scrollTop)).toBeLessThan(40_000);
});

test("a source that does not heed the signal cannot move a reveal that has ended", async ({
  page,
}) => {
  const { list, row } = await openList(page, cards);
  await list.evaluate((host: TurboVirtualListElement) => {
    const own = host.source!;
    const waiting: Array<() => void> = [];
    const late = { waiting: 0, answered: 0 };
    Object.assign(window, {
      late,
      answerLate: () => waiting.splice(0).forEach((answer) => answer()),
    });
    host.source = {
      load: (request) => own.load(request),
      async locate(request) {
        // The first is answered only when the test says so, whatever its signal does.
        const { signal } = new AbortController();
        const answer = await own.locate!({ ...request, signal });
        if (request.keys.includes("row-9000")) {
          late.waiting++;
          await new Promise<void>((resolve) => waiting.push(resolve));
          // After the list has had it, which waits for nothing else.
          setTimeout(() => late.answered++);
        }
        return answer;
      },
    };
  });
  type Late = { late: { waiting: number; answered: number }; answerLate(): void };
  const late = () => page.evaluate(() => (window as unknown as Late).late);
  await start(page, "row-9000", { focus: true });
  // The answer is there and held back: or the next reveal could end before there is
  // anything to let through, and nothing late would ever come.
  await expect.poll(async () => (await late()).waiting).toBe(1);
  expect(await reveal(page, "row-5000")).toBe("row-5000");
  await expect.poll(() => outcome(page, "row-9000")).toBeNull();
  const before = await place(page);

  await page.evaluate(() => (window as unknown as Late).answerLate());
  await expect.poll(async () => (await late()).answered).toBe(1);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await place(page)).toEqual(before);
  await expect(row("row-9000")).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

test("a second list that finishes its reveal first leaves nothing for the first to do", async ({
  page,
}) => {
  const fixture = await openList(page, { ...cards, scroller: "shared", twin: true });
  await fixture.admin("holdlookups");
  await start(page, "row-9000", { focus: true });
  await expect.poll(async () => (await fixture.admin("state")).heldLookups).toBe(1);

  expect(await reveal(page, "t-row-250", {}, "list-2")).toBe("t-row-250");
  expect(await outcome(page, "row-9000")).toBeNull();
  await expectPlace(page, "t-row-250", 0, "list-2");
  const before = await page.locator("#scroller").evaluate((scroller) => scroller.scrollTop);

  await fixture.admin("releaselookups");
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await page.locator("#scroller").evaluate((scroller) => scroller.scrollTop)).toBe(before);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

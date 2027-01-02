import { type ElementHandle, expect, type Locator, type Page, test } from "@playwright/test";
import type { HttpPageSource } from "../../src/index.ts";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  goTo,
  mountedKeys,
  openList as open,
  place,
  refreshRows,
  rowRequests,
  serverKeys,
  toEnd,
  type ListOptions,
} from "./helpers.ts";

declare global {
  interface Window {
    /** The host that a test has taken out of the page. */
    taken?: Element;
    /** The signals of the runs that have begun with the list element of a test. */
    runSignals?: Set<AbortSignal>;
  }
}

const frames = (page: Page, count: number) =>
  page.evaluate(async (count) => {
    for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
  }, count);

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

const pageErrors: Error[] = [];
const consoleErrors: string[] = [];

test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  consoleErrors.length = 0;
  page.on("pageerror", (error) => pageErrors.push(error));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
});

test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

const placeholders = (page: Page) => page.locator("#rows > .placeholder");

/** Waits until every mounted row has content and is the one its `data-index` says. */
async function expectRealRows(page: Page): Promise<void> {
  await expect(placeholders(page)).toHaveCount(0);
  const mounted = await page
    .locator("#rows > *")
    .evaluateAll((rows) =>
      rows.map((row) => ({ id: row.id, index: Number(row.getAttribute("data-index") ?? NaN) })),
    );
  // The order is the server's to tell: the page has none of it.
  const keys = await serverKeys(page);
  expect(mounted.length).toBeGreaterThan(0);
  expect(mounted.map((row) => row.id)).toEqual(mounted.map((row) => keys[row.index]));
}

/** Waits until the list is at row-1, below whatever precedes it in the scroller. */
const expectOpenedAtStart = (page: Page) =>
  expect.poll(async () => (await place(page))?.key).toBe("row-1");

test("a page restored from Turbo's snapshot starts clean", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  await goTo(page, "row-900");
  await admin("hold");
  // The last rows of a page, so that the snapshot has both rows and placeholders.
  await goTo(page, "row-920");
  await expect(placeholders(page)).not.toHaveCount(0);

  await page.evaluate(() => window.Turbo.visit("/other"));
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  await admin("release");
  await admin("bump", { id: "row-920" });

  let loads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/") loads++;
  });
  await page.goBack();
  await expect(list).toBeAttached();
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await goTo(page, "row-920");
  // What the snapshot had of it is out of date.
  await expect(row("row-920").locator(".t")).toHaveText("cards row-920 rev 1");
  await expectRealRows(page);
  expect(loads, "restored without the server").toBe(0);
});

test("a frame replaced without morphing starts from the top", async ({ page }) => {
  const { list, refresh } = await openList(page, { mode: "frame-replace" });
  await goTo(page, "row-900");
  await refresh();
  await expectOpenedAtStart(page);
  expect(await list.evaluate((host) => host.scrollTop)).toBe(0);
  await expectRealRows(page);
});

for (const mode of ["page", "frame"] as const) {
  test(`a changed src is a new list (${mode})`, async ({ page }) => {
    const { admin, expectKeysMatchServer, refresh } = await openList(page, { mode });
    await goTo(page, "row-900", 30);
    // Only the rows in the new markup can show from here on.
    await admin("hold");
    await admin("filter", { q: "1" });
    await refresh();
    await expectPlace(page, "row-1", 0);
    await expectKeysMatchServer();
    await expectRealRows(page);
    expect((await mountedKeys(page)).slice(0, 3)).toEqual(["row-1", "row-10", "row-11"]);
    expect((await admin("state")).held).toBe(0);
    await admin("release");
    await goTo(page, "row-1900");
    await expectRealRows(page);
  });
}

test("a page source of the application's stays when src changes", async ({ page }) => {
  const { admin, list, refresh } = await openList(page);
  const source = await list.evaluateHandle(async (host: TurboVirtualListElement) => {
    const bundle = "/turbo-virtual.js";
    const { HttpPageSource } = (await import(bundle)) as typeof import("../../src/index.ts");
    const loaded: string[] = [];
    host.source = {
      load(request) {
        const src = host.getAttribute("src")!;
        loaded.push(src);
        return new HttpPageSource(src).load(request);
      },
      // Where the pages come from, as a bare `locate` would ask.
      locate(request) {
        return new HttpPageSource(host.getAttribute("src")!, { locate: "" }).locate!(request);
      },
    };
    return { own: host.source, loaded };
  });
  await goTo(page, "row-900");
  await admin("filter", { q: "1" });
  await refresh();
  await expectPlace(page, "row-1", 0);
  await source.evaluate(({ loaded }) => loaded.splice(0));
  await goTo(page, "row-1900");
  await expectRealRows(page);

  const src = await list.getAttribute("src");
  expect(src).toContain("q=1");
  const loaded = await source.evaluate(({ loaded }) => loaded);
  expect(new Set(loaded)).toEqual(new Set([src]));
  expect(
    await list.evaluate((host: TurboVirtualListElement, { own }) => host.source === own, source),
  ).toBe(true);
});

test("a changed src opens a thread at its end", async ({ page }) => {
  const { admin, refresh, row } = await openList(page, { kind: "thread" });
  await goTo(page, "row-100", 30);
  await admin("hold");
  await admin("filter", { q: "1" });
  await refresh();
  // The last of row-1 to row-500 with a 1 in it.
  await expect(row("row-491")).toBeInViewport();
  await expectRealRows(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const bottom = (id: string) => document.getElementById(id)!.getBoundingClientRect().bottom;
        return Math.abs(bottom("row-491") - bottom("list"));
      }),
    )
    .toBeLessThanOrEqual(1);
});

test("a src changed by a script leaves no row of the old list", async ({ page }) => {
  const { admin, list } = await openList(page);
  await goTo(page, "row-900");
  await admin("hold");
  await list.evaluate((host) => host.setAttribute("src", `${host.getAttribute("src")}&other=1`));
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await expect(page.locator("#rows > :not(.placeholder)")).toHaveCount(0);
  await admin("release");
  await expectPlace(page, "row-1", 0);
  await expectRealRows(page);
});

test("a src changed by a script takes no rows from a morph that came before", async ({ page }) => {
  const { admin, list, refresh, row } = await openList(page);
  await goTo(page, "row-900");
  await row("row-900").locator("input").fill("unsent");
  await goTo(page, "row-1");
  // The morph brings rows of the old source, and waits to hear where the draft's row is.
  await admin("move", { from: 1500, to: 1400 });
  await admin("holdlookups");
  await refresh();
  await expect.poll(async () => (await admin("state")).heldLookups).toBeGreaterThan(0);
  const { html } = await admin("bump", { id: "row-2" });
  const requests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/rows" && !url.searchParams.has("locate")) requests.push(url);
  });
  await list.evaluate((host) => host.setAttribute("src", `${host.getAttribute("src")}&other=1`));
  await admin("releaselookups");
  // Asked of the new source, and not taken from what the morph had brought.
  await expect(row("row-2").locator(".t")).toHaveText(/cards row-\d+ rev \d+/.exec(html!)![0]);
  expect(requests.some((url) => url.searchParams.get("offset") === "0")).toBe(true);
  expect(requests.every((url) => url.searchParams.has("other"))).toBe(true);
});

test("a src changed by a script right after a morph takes no rows from that morph", async ({
  page,
}) => {
  const { admin, list, refresh, row } = await openList(page);
  const { html } = await admin("bump", { id: "row-2" });
  const requests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/rows" && !url.searchParams.has("locate")) requests.push(url);
  });
  await list.evaluate((host) => {
    // In the turn of the morph, before the list has acted on what that brought: the rows
    // came for the source that the markup named, which is not the one that is set here.
    const change = () => host.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    document.addEventListener("turbo:morph", change, { once: true });
  });
  await refresh();
  await expect(list).toHaveAttribute("src", /other=1/);
  await expect(row("row-2").locator(".t")).toHaveText(/cards row-\d+ rev \d+/.exec(html!)![0]);
  expect(requests.some((url) => url.searchParams.get("offset") === "0")).toBe(true);
  expect(requests.every((url) => url.searchParams.has("other"))).toBe(true);
});

test("a src that a script puts back right after a morph to another takes nothing from that morph", async ({
  page,
}) => {
  const { list } = await openList(page);
  await list.evaluate((host) => {
    const src = host.getAttribute("src")!;
    const version = host.getAttribute("version")!;
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${src}&other=1`);
    next.setAttribute("version", "of-another");
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.classList.add("of-another");
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
    // In the same turn: the list is the one it was, and what came was for the other.
    host.setAttribute("src", src);
    host.setAttribute("version", version);
  });
  await page.evaluate(async () => {
    for (let frame = 0; frame < 10; frame++) await new Promise(requestAnimationFrame);
  });
  await expect(list).not.toHaveAttribute("src", /other=1/);
  await expect(page.locator("#rows")).not.toHaveClass(/of-another/);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
  await expectRealRows(page);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);
});

test("a src and an endpoint changed together ask the new endpoint nothing of the old list", async ({
  page,
}) => {
  // Without lookup at first: an order that does not say where a pinned row is waits.
  const { list } = await open(page, { n: 2000, pageSize: 20 });
  const lookups: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("locate")) lookups.push(url.searchParams.getAll("locate").join());
  });
  const version = await list.evaluate(async (host: TurboVirtualListElement) => {
    const { version } = host;
    document.getElementById("row-2")!.setAttribute("data-turbo-virtual-pin", "");
    host.setAttribute("version", "b");
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    // The endpoint first, as a morph can bring the attributes in any order.
    host.setAttribute("locate", "");
    host.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    host.setAttribute("version", version!);
    return version;
  });
  await expect(list).toHaveJSProperty("version", version);
  await expectRealRows(page);
  // The rows of the list that was are not the new source's to find.
  expect(lookups).toEqual([]);
});

test("an endpoint and an order stated together are asked of once, for the order that is stated", async ({
  page,
}) => {
  const { list } = await open(page, { n: 2000, pageSize: 20 });
  const lookups: string[] = [];
  // Answered for the order that is stated last: only that one can be taken over by it.
  await page.route(
    (url) => url.searchParams.has("locate"),
    async (route) => {
      lookups.push(new URL(route.request().url()).searchParams.getAll("locate").join());
      await route.fulfill({
        contentType: "text/html",
        body: `<turbo-virtual-list count="2000" version="c"><template data-turbo-virtual-locate>
          <data value="row-2" data-index="1"></data></template></turbo-virtual-list>`,
      });
    },
  );
  const refreshed = await list.evaluate(async (host: TurboVirtualListElement) => {
    const versions: string[] = [];
    host.addEventListener("turbo-virtual:refreshed", () => versions.push(host.version!));
    document.getElementById("row-2")!.setAttribute("data-turbo-virtual-pin", "");
    host.setAttribute("version", "b");
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    host.setAttribute("locate", "");
    host.setAttribute("version", "c");
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
    return versions;
  });
  expect(lookups).toEqual(["row-2"]);
  // And it is that order which the one lookup has the list take over.
  expect(refreshed).toEqual(["c"]);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.version)).toBe("c");
});

test("a list that could not start for another src starts without the old offset once it can", async ({
  page,
}) => {
  const { admin, list } = await openList(page, { n: 100 });
  const { version } = await admin("reset", { n: 10 });
  await list.evaluate((host, version) => {
    host.setAttribute("offset", "80");
    host.setAttribute("count", "10");
    host.setAttribute("version", version);
    // No selector: the list that the new source names cannot start.
    host.setAttribute("pin", "[");
    host.setAttribute("src", `${host.getAttribute("src")}&other=1`);
  }, version);
  await expect.poll(() => consoleErrors.length).toBe(1);
  await list.evaluate((host) => host.removeAttribute("pin"));
  await expect(list).toHaveJSProperty("count", 10);
  await expectRealRows(page);
  expect(consoleErrors).toHaveLength(1);
});

test("a src changed by a script does not read the offset of the markup that came first", async ({
  page,
}) => {
  const { admin, list, row } = await openList(page, { n: 100 });
  const { version } = await admin("reset", { n: 10 });
  const answered: URL[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/rows" && response.ok()) answered.push(url);
  });
  await list.evaluate((host, version) => {
    // As a server would have rendered rows further down the list that was.
    host.setAttribute("offset", "80");
    host.setAttribute("count", "10");
    host.setAttribute("version", version);
    host.setAttribute("src", `${host.getAttribute("src")}&other=1`);
  }, version);
  // The list that was had row-1 in view as well: only the new one has ten rows, and has
  // asked its own source for them.
  await expect(list).toHaveJSProperty("count", 10);
  await expect(list).toHaveJSProperty("version", version);
  await expect
    .poll(() =>
      answered.map((url) => `${url.searchParams.get("other")} ${url.searchParams.get("offset")}`),
    )
    .toContain("1 0");
  await expect(row("row-1")).toBeVisible();
  await expect(row("row-11")).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
});

test("settings that a list starts with stay as they were for as long as it runs", async ({
  page,
}) => {
  // Rows of one height, which is the estimate: laid out anew, the list is as high as before.
  const { list } = await openList(page, { n: 2000, heightProfile: "uniform" });
  const height = () =>
    page.locator("#rows").evaluate((rows) => rows.getBoundingClientRect().height);
  const before = await height();
  await list.evaluate(async (host: TurboVirtualListElement) => {
    host.setAttribute("estimated-height", "320");
    host.setAttribute("anchor", "end");
    // An order that is taken over lays the rows out anew.
    host.setAttribute("version", "b");
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  });
  expect(await list.evaluate((host: TurboVirtualListElement) => host.version)).toBe("b");
  expect(await height()).toBe(before);
  expect(await list.evaluate((host) => host.scrollTop)).toBe(0);
});

/**
 * Morphs the host to one for another `src`, whose list and rows say that they came with it,
 * and then does `after` in the same turn: before the element has acted on the morph.
 */
const morphToAnother = (list: Locator, after: "nothing" | "reconnect" = "nothing") =>
  list.evaluate((host, after) => {
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.className = "of-another";
    rows.removeAttribute("aria-describedby");
    rows.setAttribute("aria-label", "Another list");
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
    if (after === "reconnect") host.parentElement!.append(host);
  }, after);

/** Gives the list attributes of its own, and answers the element. */
const nameList = (page: Page) =>
  page.locator("#rows").evaluateHandle((rows) => {
    rows.setAttribute("class", "of-this");
    rows.setAttribute("aria-label", "This list");
    rows.setAttribute("aria-describedby", "nothing");
    return rows;
  });

for (const { name, after } of [
  { name: "gives the list the attributes that came for it", after: "nothing" },
  { name: "does so too for an element that is moved in the same turn", after: "reconnect" },
] as const) {
  test(`a morph to another src ${name}`, async ({ page }) => {
    const { list } = await openList(page);
    const before = await nameList(page);
    await morphToAnother(list, after);
    const rows = page.locator("#rows");
    await expect(rows).toHaveClass("of-another");
    await expect(rows).toHaveAttribute("aria-label", "Another list");
    await expect(rows).not.toHaveAttribute("aria-describedby");
    expect(await rows.evaluate((rows, old) => rows === old, before)).toBe(true);
    // With the rows that came with them, and still laid out by the element.
    await expect(rows.locator(".t").first()).toHaveText("of another list");
    await expect(rows).toHaveAttribute("data-turbo-virtual-rendered");
    await expect(rows).toHaveCSS("box-sizing", "border-box");
    await expectOpenedAtStart(page);
  });
}

test("a src changed by a script leaves the attributes of the list", async ({ page }) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate((host) => host.setAttribute("src", `${host.getAttribute("src")}&other=1`));
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  const rows = page.locator("#rows");
  await expect(rows).toHaveClass("of-this");
  await expect(rows).toHaveAttribute("aria-label", "This list");
  await expect(rows).toHaveAttribute("aria-describedby", "nothing");
});

test("a src changed as the old list ends takes nothing that a morph brought for the one between", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate(async (host: TurboVirtualListElement) => {
    const bundle: string = "/turbo-virtual.js";
    const { HttpPageSource: Source } = (await import(bundle)) as {
      HttpPageSource: typeof HttpPageSource;
    };
    const http = new Source(host.getAttribute("src")!);
    await new Promise<void>((asked) => {
      host.source = {
        load: (request) => http.load(request),
        locate(request) {
          // Given up as the list ends: whoever hears of it names yet another list.
          request.signal.addEventListener("abort", () => {
            const src = host.getAttribute("src")!;
            if (!src.includes("other=1")) throw new Error("given up before the list has ended");
            host.setAttribute("src", `${src}&third=1`);
          });
          asked();
          return new Promise(() => {});
        },
      };
      void host.reveal("row-900");
    });
  });
  await morphToAnother(list);
  await expect(list).toHaveAttribute("src", /other=1&third=1/);
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await expect(page.locator("#rows")).toHaveClass("of-this");
  await expect(page.locator("#rows")).toHaveAttribute("aria-label", "This list");
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

test("a src changed as the list takes its new attributes takes no rows that a morph brought", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await page.evaluate(() => {
    // A list element of the application's own, which answers a change of its class.
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["class"];

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          // Not the copy that the morph is made from, which is in no document.
          if (!this.isConnected || value !== "of-another") return;
          const host = this.closest("turbo-virtual-list")!;
          const src = host.getAttribute("src")!;
          if (src.includes("third=1")) return;
          if (!src.includes("other=1")) throw new Error("named before the host has another src");
          host.setAttribute("src", `${src}&third=1`);
        }
      },
    );
  });
  await morphToAnother(list);
  await expect(list).toHaveAttribute("src", /other=1&third=1/);
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

/** The requests for rows that are made from here on, by what their `src` has. */
function watchRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("offset=")) urls.push(url);
  });
  return urls;
}

for (const { name, when } of [
  { name: "loses its mark", when: "unmarked" },
  { name: "is marked again", when: "marked" },
] as const) {
  test(`a src changed as the list ${name} takes no rows that a morph brought`, async ({ page }) => {
    const { list } = await openList(page, { tags: ["list-rows", "div"] });
    await nameList(page);
    await page.evaluate((when) => {
      customElements.define(
        "list-rows",
        class extends HTMLElement {
          static observedAttributes = ["data-turbo-virtual-rendered"];

          attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
            if (!this.isConnected || (value === null) !== (when === "unmarked")) return;
            const host = this.closest("turbo-virtual-list")!;
            const src = host.getAttribute("src")!;
            if (!src.includes("other=1") || src.includes("third=1")) return;
            host.setAttribute("src", `${src}&third=1`);
          }
        },
      );
    }, when);
    const urls = watchRequests(page);
    await morphToAnother(list);
    await expect(list).toHaveAttribute("src", /other=1&third=1/);
    await expectOpenedAtStart(page);
    await expectRealRows(page);
    await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
    // Nothing is read of the list between, which nobody has seen.
    expect(urls.filter((url) => url.includes("other=1") && !url.includes("third=1"))).toEqual([]);
    expect(urls.some((url) => url.includes("third=1"))).toBe(true);
  });
}

test("an element taken out as its list takes its new attributes starts no run", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["class"];

        addEventListener(...args: Parameters<HTMLElement["addEventListener"]>) {
          // Each run listens on its list, and ends what it listens for with a signal of its own.
          const signal = typeof args[2] === "object" ? args[2].signal : undefined;
          if (signal) (window.runSignals ??= new Set()).add(signal);
          super.addEventListener(...args);
        }

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected || value !== "of-another") return;
          const host = this.closest("turbo-virtual-list")!;
          window.taken = host;
          host.remove();
        }
      },
    );
  });
  await morphToAnother(list);
  await frames(page, 10);
  expect(await page.evaluate(() => window.taken?.isConnected)).toBe(false);
  expect(await page.evaluate(() => window.runSignals?.size ?? 0)).toBe(0);
  // Put back, it starts as any element does that is: with the list that came for it.
  await page.evaluate(() => document.body.append(window.taken!));
  await expectOpenedAtStart(page);
  expect(await page.evaluate(() => window.runSignals?.size)).toBe(1);
  await expect(page.locator("#rows .t").first()).toHaveText("of another list");
});

test("an element put back as its list takes its new attributes runs once", async ({ page }) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["class"];
        static isDone = false;

        addEventListener(...args: Parameters<HTMLElement["addEventListener"]>) {
          // Each run listens on its list, and ends what it listens for with a signal of its own.
          const signal = typeof args[2] === "object" ? args[2].signal : undefined;
          if (signal) (window.runSignals ??= new Set()).add(signal);
          super.addEventListener(...args);
        }

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          const type = this.constructor as unknown as { isDone: boolean };
          if (!this.isConnected || value !== "of-another" || type.isDone) return;
          type.isDone = true;
          const host = this.closest("turbo-virtual-list")!;
          const parent = host.parentElement!;
          host.remove();
          parent.append(host);
        }
      },
    );
  });
  await morphToAnother(list);
  await expectOpenedAtStart(page);
  await frames(page, 10);
  expect(await page.evaluate(() => window.runSignals?.size)).toBe(1);
  await expect(page.locator("#rows .t").first()).toHaveText("of another list");
});

test("a list put in the place of the old one as that takes its attributes is read with its rows", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await list.evaluate(async (host: TurboVirtualListElement) => {
    const bundle: string = "/turbo-virtual.js";
    const { HttpPageSource: Source } = (await import(bundle)) as {
      HttpPageSource: typeof HttpPageSource;
    };
    const third = `${host.getAttribute("src")}&other=1&third=1`;
    const first = await new Source(third).load({
      offset: 0,
      limit: 32,
      signal: new AbortController().signal,
    });
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["class"];

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected || value !== "of-another") return;
          const host = this.closest("turbo-virtual-list")!;
          if (host.getAttribute("src") === third) return;
          // Markup for yet another list, as a server sends it: a slice at its offset.
          const fresh = document.createElement("div");
          fresh.id = "rows";
          fresh.setAttribute("data-turbo-virtual-list", "");
          fresh.innerHTML = first.rows.map(({ html }) => html).join("");
          host.setAttribute("src", third);
          host.setAttribute("offset", "0");
          this.replaceWith(fresh);
        }
      },
    );
  });
  const urls = watchRequests(page);
  await morphToAnother(list);
  await expect(list).toHaveAttribute("src", /other=1&third=1/);
  await expectOpenedAtStart(page);
  await frames(page, 10);
  await expectRealRows(page);
  // The rows that came with the list are known: their page is not asked for.
  expect(urls.filter((url) => /[?&]offset=0(&|$)/.test(url))).toEqual([]);
});

test("a list for another src stays for an element that is put back in a later turn", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate(async (host) => {
    const parent = host.parentElement!;
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.className = "of-another";
    rows.setAttribute("aria-label", "Another list");
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
    host.remove();
    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
    parent.append(host);
  });
  const rows = page.locator("#rows");
  await expect(rows).toHaveClass("of-another");
  await expect(rows).toHaveAttribute("aria-label", "Another list");
  await expect(rows.locator(".t").first()).toHaveText("of another list");
  await expectOpenedAtStart(page);
});

test("a morph to another src whose host cannot be read leaves the list as it is", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate((host) => {
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    next.setAttribute("count", "many");
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.className = "of-another";
    rows.setAttribute("aria-label", "Another list");
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
  });
  await frames(page, 10);
  const rows = page.locator("#rows");
  await expect(rows).toHaveClass("of-this");
  await expect(rows).toHaveAttribute("aria-label", "This list");
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
  // Once the host can be read, the list that came for that `src` is taken after all.
  await list.evaluate((host) => host.setAttribute("count", "1000"));
  await expect(rows).toHaveClass("of-another");
  await expect(rows.locator(".t").first()).toHaveText("of another list");
});

test("a morph to another src whose scroller is not there leaves the list as it is", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate((host) => {
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    next.setAttribute("scroller", "#nowhere");
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.className = "of-another";
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
  });
  await frames(page, 10);
  const rows = page.locator("#rows");
  await expect(rows).toHaveClass("of-this");
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

test("a list put in for one src is not taken for another that a script names after", async ({
  page,
}) => {
  const { list } = await openList(page);
  const urls = watchRequests(page);
  await list.evaluate((host) => {
    const old = host.querySelector("[data-turbo-virtual-list]")!;
    // Markup for another list, as a server sends it, with rows that say so.
    const fresh = old.cloneNode(false) as Element;
    fresh.removeAttribute("data-turbo-virtual-rendered");
    fresh.removeAttribute("style");
    for (const row of old.querySelectorAll(":scope > [id]:not(.placeholder)")) {
      const copy = row.cloneNode(true) as HTMLElement;
      copy.removeAttribute("data-index");
      copy.removeAttribute("style");
      copy.querySelector(".t")!.textContent = "of another list";
      fresh.append(copy);
    }
    const src = host.getAttribute("src")!;
    old.replaceWith(fresh);
    host.setAttribute("src", `${src}&other=1`);
    // And then a third, which nothing came for.
    host.setAttribute("src", `${src}&other=1&third=1`);
  });
  await expect(list).toHaveAttribute("src", /third=1/);
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
  expect(urls.some((url) => /third=1.*[?&]offset=0(&|$)/.test(url))).toBe(true);
});

for (const order of [
  "before",
  "after",
  "once the src was written as it was, and before",
  "once the src was changed and put back, and before",
] as const) {
  test(`a list put in ${order} its src is named is read with its rows, from where it opens`, async ({
    page,
  }) => {
    const { list } = await openList(page);
    // Far from where the list opens.
    await list.evaluate((host) => {
      host.scrollTop = 30_000;
    });
    await expect.poll(async () => (await place(page))?.key).not.toBe("row-1");
    await frames(page, 10);
    // Neither names another list.
    await list.evaluate((host, order) => {
      const src = host.getAttribute("src")!;
      if (order.startsWith("once the src was changed")) host.setAttribute("src", `${src}&third=1`);
      if (order.startsWith("once")) host.setAttribute("src", src);
    }, order);
    await frames(page, 5);
    const urls = watchRequests(page);
    await list.evaluate(async (host, order) => {
      const bundle: string = "/turbo-virtual.js";
      const { HttpPageSource: Source } = (await import(bundle)) as {
        HttpPageSource: typeof HttpPageSource;
      };
      const other = `${host.getAttribute("src")}&other=1`;
      const first = await new Source(other).load({
        offset: 0,
        limit: 32,
        signal: new AbortController().signal,
      });
      const old = host.querySelector("[data-turbo-virtual-list]")!;
      // Markup for another list, as a server sends it: a slice at its start.
      const fresh = old.cloneNode(false) as Element;
      fresh.removeAttribute("data-turbo-virtual-rendered");
      fresh.removeAttribute("style");
      fresh.className = "of-another";
      fresh.innerHTML = first.rows.map(({ html }) => html).join("");
      if (order !== "after") old.replaceWith(fresh);
      host.setAttribute("offset", "0");
      host.setAttribute("src", other);
      if (order === "after") old.replaceWith(fresh);
    }, order);
    await expect(list).toHaveAttribute("src", /other=1/);
    await expect(page.locator("#rows")).toHaveClass("of-another");
    await expectOpenedAtStart(page);
    await frames(page, 10);
    await expectRealRows(page);
    // The rows that came with the list are known: their page is asked for by the test
    // alone, which made the list of it.
    expect(urls.filter((url) => /other=1.*[?&]offset=0(&|$)/.test(url))).toHaveLength(1);
  });
}

test("a rendered list put in for one src leaves no pinned row in another that a script names after", async ({
  page,
}) => {
  const { list } = await openList(page);
  await list.evaluate((host) => {
    const old = host.querySelector("[data-turbo-virtual-list]")!;
    // A copy of a rendered list, marks and all, with rows that say whose they are.
    const fresh = old.cloneNode(true) as Element;
    for (const text of fresh.querySelectorAll(".t")) text.textContent = "of another list";
    fresh
      .querySelectorAll(":scope > [id]:not(.placeholder)")[1]!
      .setAttribute("data-turbo-virtual-pin", "");
    const src = host.getAttribute("src")!;
    old.replaceWith(fresh);
    host.setAttribute("src", `${src}&other=1`);
    host.setAttribute("src", `${src}&other=1&third=1`);
  });
  await expect(list).toHaveAttribute("src", /third=1/);
  await expectOpenedAtStart(page);
  await frames(page, 10);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
  await expect(page.locator("#rows [data-turbo-virtual-pin]")).toHaveCount(0);
});

test("rows that a morph brought are not taken for a version that is stated as their list comes in", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["class"];

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected || value !== "of-another") return;
          // Another order of the list, stated as the list takes its attributes.
          this.closest("turbo-virtual-list")!.setAttribute("version", "later");
        }
      },
    );
  });
  const urls = watchRequests(page);
  await morphToAnother(list);
  await expect(list).toHaveAttribute("src", /other=1/);
  await frames(page, 20);
  // The rows came for the version before: the page is asked of the source.
  expect(urls.some((url) => /other=1.*[?&]offset=0(&|$)/.test(url))).toBe(true);
});

for (const way of [
  "after its src was named",
  "after its src was named, and so was one before it",
  "out of the page",
  "and the first src put back",
] as const) {
  test(`a list put in for one src is not taken for another: ${way}`, async ({ page }) => {
    const { list } = await openList(page);
    const urls = watchRequests(page);
    await list.evaluate((host, way) => {
      const old = host.querySelector("[data-turbo-virtual-list]")!;
      // Markup for another list, as a server sends it, with rows that say so.
      const fresh = old.cloneNode(false) as Element;
      fresh.removeAttribute("data-turbo-virtual-rendered");
      fresh.removeAttribute("style");
      for (const row of old.querySelectorAll(":scope > [id]:not(.placeholder)")) {
        const copy = row.cloneNode(true) as HTMLElement;
        copy.removeAttribute("data-index");
        copy.removeAttribute("style");
        copy.querySelector(".t")!.textContent = "of another list";
        fresh.append(copy);
      }
      const src = host.getAttribute("src")!;
      const parent = host.parentElement!;
      if (way === "out of the page") host.remove();
      if (way.endsWith("before it")) {
        // One list put in for a `src`, and then the next for the next.
        const first = fresh.cloneNode(true) as Element;
        host.setAttribute("src", `${src}&first=1`);
        old.replaceWith(first);
        host.setAttribute("src", `${src}&other=1`);
        first.replaceWith(fresh);
      } else if (way.startsWith("after")) {
        host.setAttribute("src", `${src}&other=1`);
        old.replaceWith(fresh);
      } else {
        old.replaceWith(fresh);
        host.setAttribute("src", `${src}&other=1`);
      }
      // And then a list that nothing came for.
      host.setAttribute(
        "src",
        way === "and the first src put back" ? src : `${src}&other=1&third=1`,
      );
      if (way === "out of the page") parent.append(host);
    }, way);
    await frames(page, 10);
    await expectRealRows(page);
    await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
    if (way !== "and the first src put back") {
      expect(urls.some((url) => /third=1.*[?&]offset=0(&|$)/.test(url))).toBe(true);
    }
  });
}

test("a list that came for one offset is not taken where the host states another", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate(async (host) => {
    const parent = host.parentElement!;
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
    host.remove();
    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
    // Out of the page, a script states where other rows would be.
    host.setAttribute("offset", "40");
    parent.append(host);
  });
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

test("an element taken out as its list is marked brings no rows of that list to the next", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await nameList(page);
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["data-turbo-virtual-rendered"];

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected || value === null) return;
          const host = this.closest("turbo-virtual-list")!;
          if (!host.getAttribute("src")!.includes("other=1") || window.taken) return;
          window.taken = host;
          host.remove();
        }
      },
    );
  });
  await morphToAnother(list);
  await frames(page, 5);
  expect(await page.evaluate(() => window.taken?.isConnected)).toBe(false);
  await page.evaluate(() => {
    const host = window.taken!;
    host.setAttribute("src", `${host.getAttribute("src")}&third=1`);
    document.body.append(host);
  });
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

test("a src put back as the list loses its mark starts with none of the rows that were shown", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  // Far from where the list opens, so that what is mounted is no slice at its start.
  await list.evaluate((host) => {
    host.scrollTop = 30_000;
  });
  await expect.poll(async () => (await place(page))?.key).not.toBe("row-1");
  await frames(page, 10);
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["data-turbo-virtual-rendered"];

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected || value !== null) return;
          const host = this.closest("turbo-virtual-list")!;
          const src = host.getAttribute("src")!;
          if (src.includes("other=1")) host.setAttribute("src", src.replace("&other=1", ""));
        }
      },
    );
  });
  await morphToAnother(list);
  await expect(list).not.toHaveAttribute("src", /other=1/);
  await frames(page, 10);
  // The rows that were mounted are no slice at the offset of the host.
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
});

test("a start that has given way leaves the list of the one that took over", async ({ page }) => {
  const { list } = await openList(page, { tags: ["list-rows", "div"] });
  await page.evaluate(() => {
    customElements.define(
      "list-rows",
      class extends HTMLElement {
        static observedAttributes = ["data-turbo-virtual-rendered"];
        static isMoved = false;

        addEventListener(...args: Parameters<HTMLElement["addEventListener"]>) {
          const signal = typeof args[2] === "object" ? args[2].signal : undefined;
          if (signal) (window.runSignals ??= new Set()).add(signal);
          super.addEventListener(...args);
        }

        attributeChangedCallback(_name: string, _old: string | null, value: string | null) {
          if (!this.isConnected) return;
          const type = this.constructor as unknown as { isMoved: boolean };
          const host = this.closest("turbo-virtual-list")!;
          const src = host.getAttribute("src")!;
          // Marked for the list that a morph brought: a third is named.
          if (value !== null && src.includes("other=1") && !src.includes("third=1")) {
            host.setAttribute("src", `${src}&third=1`);
          } else if (value === null && src.includes("third=1") && !type.isMoved) {
            // And as that mark is taken off again, the element is moved.
            type.isMoved = true;
            const parent = host.parentElement!;
            host.remove();
            parent.append(host);
          }
        }
      },
    );
  });
  await morphToAnother(list);
  await expect(list).toHaveAttribute("src", /third=1/);
  await expectOpenedAtStart(page);
  await frames(page, 10);
  await expectRealRows(page);
  await expect(page.locator("#rows .t", { hasText: "of another list" })).toHaveCount(0);
  expect(await page.evaluate(() => window.runSignals?.size)).toBe(1);
});

test("a list for another src that waited out of the page is taken once its host can be read", async ({
  page,
}) => {
  const { list } = await openList(page);
  await nameList(page);
  await list.evaluate(async (host) => {
    const parent = host.parentElement!;
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    next.setAttribute("count", "many");
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    rows.className = "of-another";
    for (const text of rows.querySelectorAll(".t")) text.textContent = "of another list";
    window.Turbo.morphElements(host, next);
    host.remove();
    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
    parent.append(host);
    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
    host.setAttribute("count", "1000");
  });
  const rows = page.locator("#rows");
  await expect(rows).toHaveClass("of-another");
  await expect(rows.locator(".t").first()).toHaveText("of another list");
  await expectOpenedAtStart(page);
});

test("a morph to another src leaves out what cannot be a row", async ({ page }) => {
  const { list } = await openList(page);
  const before = await place(page);
  await list.evaluate((host) => {
    const next = host.cloneNode(true) as Element;
    next.setAttribute("src", `${host.getAttribute("src")}&other=1`);
    const rows = next.querySelector("[data-turbo-virtual-list]")!;
    // No parser puts a body there, and none makes an element of its HTML.
    const body = document.createElement("body");
    body.id = "row-0";
    rows.replaceChildren(body, rows.querySelector("#row-1")!);
    window.Turbo.morphElements(host, next);
  });
  await expect(list).toHaveAttribute("src", /other=1/);
  await expectRealRows(page);
  // Nothing stands in for it, which would move the rows.
  expect(await place(page)).toEqual(before);
  const text = await page
    .locator("#rows")
    .evaluate((rows) =>
      [...rows.childNodes].flatMap((node) => (node instanceof Text ? [node.data.trim()] : [])),
    );
  expect(text.filter(Boolean)).toEqual([]);
});

for (const { name, attribute, value, stays } of [
  { name: "an offset that is no number", attribute: "offset", value: "bad", stays: true },
  { name: "a pin that is no selector", attribute: "pin", value: "][", stays: false },
]) {
  test(`an element put back with ${name} takes its list up as it was`, async ({ page }) => {
    const { list } = await openList(page);
    const before = await list.evaluate((host: TurboVirtualListElement) => ({
      count: host.count,
      version: host.version,
    }));
    const after = await list.evaluate(
      async (host: TurboVirtualListElement, [attribute, value]) => {
        const parent = host.parentElement!;
        const next = host.nextSibling;
        host.remove();
        host.setAttribute(attribute!, value!);
        parent.insertBefore(host, next);
        for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
        return { count: host.count, version: host.version, now: host.getAttribute(attribute!) };
      },
      [attribute, value],
    );
    // An offset counts for nothing in a list that has its rows. A pin has to be one.
    expect(after).toEqual({ ...before, now: stays ? value : null });
    await expectRealRows(page);
  });
}

test("disconnecting stops everything", async ({ page }) => {
  // A scroller that stays, and can still be scrolled.
  const { admin, list } = await openList(page, { scroller: "outer", footer: 2000 });
  let aborted = 0;
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname === "/rows") aborted++;
  });
  await admin("hold");
  await page.locator("#scroller").evaluate((scroller) => {
    scroller.scrollTop = 80_000;
  });
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  const { held } = await admin("state");
  const host = (await list.elementHandle()) as ElementHandle<TurboVirtualListElement>;
  // At once, as losing its content scrolls the scroller.
  const before = await host.evaluate((host) => {
    host.remove();
    return [host.place, host.innerHTML];
  });
  await expect.poll(() => aborted).toBe(held);
  await admin("release");
  await page.locator("#scroller").evaluate(async (scroller) => {
    const scrolled = new Promise((resolve) => {
      scroller.addEventListener("scroll", resolve, { once: true });
    });
    scroller.scrollTop = scroller.scrollTop > 500 ? 100 : 900;
    await scrolled;
  });
  await page.evaluate(() => window.Turbo.visit("/other"));
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  expect(await host.evaluate((host) => [host.place, host.innerHTML])).toEqual(before);
  expect(consoleErrors).toEqual([]);
});

test("loading the bundle twice does no harm", async ({ page }) => {
  await openList(page);
  // Another URL is another module, as the other build would be.
  await page.evaluate(() => import(`${location.origin}/turbo-virtual.js?again`));
  await goTo(page, "row-900");
  await expectRealRows(page);
});

test("starts when defined before the parser has reached its children", async ({ page }) => {
  await openList(page, { blocking: true });
  await expectOpenedAtStart(page);
  await goTo(page, "row-900");
  await expectRealRows(page);
  expect(consoleErrors).toEqual([]);
});

test("an element that has not started has no rows, no version and no place", async ({ page }) => {
  await openList(page);
  const answers = await page.evaluate(() => {
    const { count, version, place, stale } = document.createElement("turbo-virtual-list");
    return { count, version, place, stale };
  });
  expect(answers).toEqual({ count: 0, version: null, place: null, stale: false });
});

test("moving the element keeps it working", async ({ page }) => {
  const { list, row } = await openList(page);
  await goTo(page, "row-900");
  await list.evaluate((host) => {
    document.body.append(document.createElement("section"));
    document.querySelector("section")!.append(host);
  });
  await expectOpenedAtStart(page);
  await expectRealRows(page);
  await goTo(page, "row-1200", 30);
  await expect(row("row-1200").locator(".t")).toHaveText("cards row-1200 rev 0");
  await expectRealRows(page);
  expect(consoleErrors).toEqual([]);
});

for (const scroller of ["outer", "window"] as const) {
  test(`an end-anchored list in scroller=${scroller} falls back to start`, async ({ page }) => {
    // Not in a frame: there the list starts twice on page load, with an error each time.
    const { row } = await openList(page, { kind: "thread", scroller, footer: 300 });
    await expectOpenedAtStart(page);
    await expect(row("row-1").locator(".t")).toHaveText("thread row-1 rev 0");
    await expectRealRows(page);
    expect(consoleErrors).toHaveLength(1);
    expect(consoleErrors[0]).toContain('anchor="end"');
  });

  test(`windows rows inside scroller=${scroller}`, async ({ page }) => {
    const { row } = await openList(page, { scroller, footer: 300 });
    await expectOpenedAtStart(page);
    expect((await mountedKeys(page)).length).toBeLessThanOrEqual(40);
    const requests = await rowRequests(page, () => toEnd(page));
    expect(requests).toBeGreaterThan(0);
    await expect(row("row-2000")).toBeInViewport();
    await expect(row("row-2000").locator(".t")).toHaveText("cards row-2000 rev 0");
    await expectRealRows(page);
    expect((await mountedKeys(page)).length).toBeLessThanOrEqual(40);
  });

  test(`keeps place through a refresh with scroller=${scroller}`, async ({ page }) => {
    const fixture = await openList(page, { scroller, footer: 300 });
    const { admin, expectKeysMatchServer, row } = fixture;
    const input = row("row-265").locator("input");
    await goTo(page, "row-264", 30);
    await row("row-265").focus();
    await input.evaluate((element: HTMLInputElement) => {
      element.value = "draft";
    });
    await expectPlace(page, "row-264", 30);
    await admin("move", { from: 1500, to: 10 });
    await refreshRows(page, fixture);
    await expect(row("row-265")).toHaveAttribute("data-index", "265");
    await expectPlace(page, "row-264", 30);
    await expect(row("row-265")).toBeFocused();
    await expect(input).toHaveValue("draft");
    await expectKeysMatchServer();
  });

  test(`a changed src takes scroller=${scroller} back to the list's start`, async ({ page }) => {
    const { admin, refresh } = await openList(page, { scroller, footer: 300 });
    await goTo(page, "row-900", 30);
    await admin("filter", { q: "1" });
    await refresh();
    await expectPlace(page, "row-1", 0);
    await expectRealRows(page);
  });

  for (const [change, from, to] of [
    ["appears", 0, 200],
    ["grows", 100, 300],
    ["goes", 200, 0],
  ] as const) {
    test(`keeps place when a banner above it ${change}, scroller=${scroller}`, async ({ page }) => {
      const fixture = await openList(page, { scroller, footer: 300 });
      const { admin, refresh } = fixture;
      if (from) {
        await admin("banner", { height: from });
        await refresh();
        await expect(page.locator("#banner")).toHaveCSS("height", `${from}px`);
      }
      await goTo(page, "row-264", 30);
      await admin("banner", { height: to });
      await admin("move", { from: 1500, to: 10 });
      await refreshRows(page, fixture);
      await expect(page.locator("#banner")).toHaveCount(to ? 1 : 0);
      await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
      await expectPlace(page, "row-264", 30);
    });
  }
}

for (const scroller of ["shared", "window"] as const) {
  test(`two lists in one scroller keep place through a refresh: ${scroller}`, async ({ page }) => {
    const { admin, refresh, row } = await openList(page, { scroller, twin: true });
    await goTo(page, "t-row-100", 0, "list-2");
    await goTo(page, "t-row-100", 30, "list-2");
    // Both lists change, the first one above the reader.
    for (let n = 0; n < 5; n++) await admin("prepend");
    await admin("move", { kind: "thread", from: 400, to: 10 });
    await admin("bump", { kind: "thread", id: "t-row-101" });
    await refresh();
    await expect(row("t-row-101").locator(".t")).toHaveText("thread t-row-101 rev 1");
    await expect(row("t-row-101")).toHaveAttribute("data-index", "101");
    await expectPlace(page, "t-row-100", 30, "list-2");
  });
}

for (const scroller of ["html", "body"] as const) {
  test(`scroller=${scroller} is the window`, async ({ page }) => {
    const { row } = await openList(page, { scroller });
    await expectOpenedAtStart(page);
    await toEnd(page);
    await expect(row("row-2000")).toBeInViewport();
    await goTo(page, "row-900", 30);
    await expectRealRows(page);
    expect((await mountedKeys(page)).length).toBeLessThanOrEqual(40);
  });
}

test("rows that the server gives a data-index of their own are a slice as any other", async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll('<li id="', '<li data-index="mine" id="');
      await route.fulfill({ response, body });
    },
  );
  const asked: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/rows") asked.push(url.search);
  });
  const { list, row } = await openList(page);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  await page.evaluate(async () => {
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
  });
  // Known from the markup, as the rows of any list are: nothing is asked for them.
  expect(asked).toEqual([]);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.count)).toBeGreaterThan(0);
});

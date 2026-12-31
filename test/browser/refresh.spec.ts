import { expect, test, type Page } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  type Fixture,
  goTo,
  handFocusBack,
  jumpAway,
  type ListOptions,
  type Markup,
  mountedKeys,
  openList as open,
  place,
  refreshRows,
  rowRequests,
  serveMarkup,
  toEnd,
  wheelAway,
} from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

declare global {
  interface Window {
    /** Elements that were in the DOM before the refresh: rows, or the list. */
    tagged: Element[];
    /** Ids of the elements Turbo has morphed. */
    morphed: string[];
    /** How many `focus` and `blur` events there have been. */
    focusEvents: number;
    /** What had focus in the first microtask after each morph of a row began. */
    probed: { inRow: boolean; disabled: boolean }[];
  }
}

const errors: Error[] = [];

test.beforeEach(({ page }) => {
  errors.length = 0;
  page.on("pageerror", (error) => errors.push(error));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

/** Opens a list at row-264, with focus on the next row and a draft in it. */
async function setUp(page: Page, options: ListOptions): Promise<Fixture> {
  const fixture = await openList(page, options);
  await goTo(page, "row-264", 30);
  await fixture.row("row-265").focus();
  await input(fixture).evaluate((element: HTMLInputElement) => {
    element.value = "draft";
  });
  await page.evaluate(() => {
    window.tagged = [...document.querySelectorAll("#rows > li")];
    window.morphed = [];
    document.addEventListener("turbo:morph-element", ({ target }) => {
      window.morphed.push((target as Element).id);
    });
  });
  await expectPlace(page, "row-264", 30);
  return fixture;
}

const input = ({ row }: Fixture) => row("row-265").locator("input");

const timesMorphed = (page: Page, id: string) =>
  page.evaluate((id) => window.morphed.filter((morphed) => morphed === id).length, id);

const taggedRowsKept = (page: Page) =>
  page.evaluate(() => window.tagged.length > 10 && window.tagged.every((row) => row.isConnected));

for (const mode of ["frame", "page"] as const) {
  test.describe(`${mode} refresh`, () => {
    test("unchanged @pixel-ratio", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await refreshRows(page, fixture);
      await expectPlace(page, "row-264", 30);
      await expect(fixture.row("row-265")).toBeFocused();
      expect(await taggedRowsKept(page)).toBe(true);
      await expect(input(fixture)).toHaveValue("draft");
    });

    test("content changed", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("bump", { id: "row-264" });
      await refreshRows(page, fixture);
      await expect(fixture.row("row-264").locator(".t")).toHaveText("cards row-264 rev 1");
      await expectPlace(page, "row-264", 30);
      await expect(fixture.row("row-265")).toBeFocused();
      expect(await taggedRowsKept(page)).toBe(true);
      await expect(input(fixture)).toHaveValue("draft");
    });

    test("reordered", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("move", { from: 1500, to: 10 });
      await refreshRows(page, fixture);
      await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
      await expectPlace(page, "row-264", 30);
      await expect(fixture.row("row-265")).toBeFocused();
      await expect(input(fixture)).toHaveValue("draft");
      await fixture.expectKeysMatchServer();
    });

    test("anchor removed", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("remove", { id: "row-264" });
      await refreshRows(page, fixture);
      await expect(fixture.row("row-264")).not.toBeAttached();
      await expectPlace(page, "row-265", 30);
      await expect(fixture.row("row-265")).toBeFocused();
    });

    test("focused row removed", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("remove", { id: "row-265" });
      await refreshRows(page, fixture);
      await expect(fixture.row("row-265")).not.toBeAttached();
      await expectPlace(page, "row-264", 30);
      await expect(fixture.row("row-266")).toBeFocused();
    });

    test("emptied", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("empty");
      await fixture.refresh();
      await expect(page.locator("#rows > *")).toHaveCount(0);
      await expect(page.locator(".summary")).toHaveText(/^0 items/);
    });

    test("a refresh during a restore", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      const { admin, list, refresh, row } = fixture;
      await admin("delay", { ms: 800 });
      // Shows below that the rows of the second refresh have arrived.
      await admin("bump", { id: "row-267" });
      await admin("move", { from: 1500, to: 10 });
      await refresh();
      await expect.poll(() => timesMorphed(page, "list")).toBe(1);
      await expect(row("row-267").locator(".t")).toHaveText("cards row-267 rev 0");
      await admin("bump", { id: "row-267" });
      const { version } = await admin("move", { from: 1400, to: 20 });
      await refresh();
      await expect(row("row-267").locator(".t")).toHaveText("cards row-267 rev 2");
      expect(await timesMorphed(page, "list")).toBe(2);
      await expect(list).toHaveAttribute("version", version);
      await expectPlace(page, "row-264", 30);
      await expect(row("row-265")).toBeFocused();
    });

    test("the edited row itself changes", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      const { admin, row } = fixture;
      const text = row("row-265").locator(".t");
      await input(fixture).focus();
      await input(fixture).evaluate((element: HTMLInputElement) => {
        element.value = "";
      });
      await page.keyboard.type("draft");
      await input(fixture).evaluate((element: HTMLInputElement) => element.select());
      await admin("bump", { id: "row-265" });
      await admin("bump", { id: "row-266" });
      await refreshRows(page, fixture);
      // On the same page as row-265.
      await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 1");
      await expect(input(fixture)).toHaveValue("draft");
      await expect(input(fixture)).toBeFocused();
      expect(
        await input(fixture).evaluate((element: HTMLInputElement) => [
          element.selectionStart,
          element.selectionEnd,
        ]),
      ).toEqual([0, 5]);
      await expect(text).toHaveText("cards row-265 rev 1");
    });

    test("a pinned row moves while off screen", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await input(fixture).focus();
      const { key } = await wheelAway(page);
      await fixture.admin("move", { from: 264, to: 266 });
      await refreshRows(page, fixture, { visible: key });
      await expect(fixture.row("row-265")).toHaveAttribute("data-index", "266");
      await expect(input(fixture)).toBeFocused();
    });

    test("two lists", async ({ page }) => {
      const fixture = await setUp(page, { mode, twin: true });
      await toEnd(page, "list-2");
      const other = (await place(page, "list-2"))!;
      const keys = await mountedKeys(page, "list-2");
      await fixture.admin("move", { from: 1500, to: 10 });
      await fixture.admin("bump", { kind: "thread", id: other.key });
      await refreshRows(page, fixture);
      // A frame refresh leaves the other list alone.
      const rev = mode === "page" ? 1 : 0;
      await expect(fixture.row(other.key).locator(".t")).toHaveText(
        `thread ${other.key} rev ${rev}`,
      );
      await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
      await expectPlace(page, "row-264", 30);
      await expectPlace(page, other.key, other.offset, "list-2");
      expect(await mountedKeys(page, "list-2")).toEqual(keys);
    });

    test("a small scroll just before a refresh", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.list.hover({ position: { x: 5, y: 300 } });
      await page.mouse.wheel(0, 7);
      await refreshRows(page, fixture);
      await expectPlace(page, "row-264", 37);
    });

    test("pinned and scrolled away", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await input(fixture).focus();
      const { key, offset } = await wheelAway(page);
      await fixture.admin("move", { from: 1500, to: 10 });
      await refreshRows(page, fixture, { visible: key });
      await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
      await expectPlace(page, key, offset);
      await expect(input(fixture)).toBeFocused();
      await expect(input(fixture)).toHaveValue("draft");
    });

    test("other content in the host is updated", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await fixture.admin("remove", { id: "row-264" });
      await fixture.refresh();
      await expect(page.locator(".summary")).toHaveText(/^1999 items/);
    });

    test("the list itself is not morphed", async ({ page }) => {
      const fixture = await setUp(page, { mode });
      await refreshRows(page, fixture);
      await expect.poll(() => timesMorphed(page, "list")).toBe(1);
      expect(await timesMorphed(page, "rows")).toBe(0);
    });

    test("the wheel wins over a restore", async ({ page }) => {
      const { admin, list, refresh } = await setUp(page, { mode });
      const scrollTop = () => list.evaluate((host) => host.scrollTop);
      const before = await scrollTop();
      await list.hover({ position: { x: 5, y: 300 } });
      await admin("delay", { ms: 600 });
      // Shows below that loading has settled. In the middle of the rows that mount, as WebKit
      // can stop short: virtual-core holds corrections back for 150 ms after a wheel event,
      // and writing them then ends a scroll that is still being animated.
      await admin("bump", { id: "row-300" });
      await admin("move", { from: 1500, to: 10 });
      await refresh();
      await page.mouse.wheel(0, 2000);
      await expect.poll(scrollTop).toBeGreaterThanOrEqual(before + 1500);
      await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
      await expect(page.locator("#row-300 .t")).toHaveText("cards row-300 rev 1");
      expect((await place(page))!.key).not.toBe("row-264");
      // The rows above that have loaded are lower than their placeholders.
      expect(await scrollTop()).toBeGreaterThanOrEqual(before + 1000);
    });
  });
}

test("a page refresh reaches a list inside a reloadable frame", async ({ page }) => {
  const fixture = await setUp(page, { mode: "frame" });
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  await refreshRows(page, fixture, { how: "page" });
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
  await expectPlace(page, "row-264", 30);
  await expect(fixture.row("row-265")).toBeFocused();
});

test("new keys set by a script count as a refresh", async ({ page }) => {
  const fixture = await setUp(page, {});
  await fixture.admin("bump", { id: "row-267" });
  const { keys, version } = await fixture.admin("move", { from: 1500, to: 10 });
  await fixture.list.evaluate(
    (host, [keys, version]) => {
      // Its scroll event is still to come.
      host.scrollTop += 7;
      host.setAttribute("keys", keys);
      host.setAttribute("version", version);
    },
    [keys.join(" "), version] as const,
  );
  await expect(fixture.row("row-267").locator(".t")).toHaveText("cards row-267 rev 1");
  await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
  await expectPlace(page, "row-264", 37);
  await expect(fixture.row("row-265")).toBeFocused();
});

/** Has a script tell the list of its new order, without any rows. */
const setKeys = (
  { list }: Fixture,
  { keys, version }: { keys: readonly string[]; version: string },
) =>
  list.evaluate(
    (host, [keys, version]) => {
      host.setAttribute("keys", keys);
      host.setAttribute("version", version);
    },
    [keys.join(" "), version] as const,
  );

test("rows that came with a refresh do not count for the next one", async ({ page }) => {
  const fixture = await openList(page);
  const { admin, row } = fixture;
  await admin("bump", { id: "row-5" });
  await fixture.refresh();
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
  await admin("bump", { id: "row-5" });
  await setKeys(fixture, await admin("move", { from: 1500, to: 1000 }));
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 2");
});

test("a refresh that cannot be read leaves nothing behind for the next one", async ({ page }) => {
  const fixture = await openList(page);
  const { admin, list, row } = fixture;
  await goTo(page, "row-264", 30);
  await admin("bump", { id: "row-5" });
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/ version="[^"]*"/, "");
      await route.fulfill({ response, body });
    },
    { times: 1 },
  );
  await page.evaluate(() => window.Turbo.visit(location.href, { action: "replace" }));
  await expect(list).not.toHaveAttribute("version");
  await goTo(page, "row-900");
  await admin("bump", { id: "row-5" });
  await setKeys(fixture, await admin("move", { from: 1500, to: 10 }));
  await expect(row("row-900")).toHaveAttribute("data-index", "900");
  await expectPlace(page, "row-900", 0);
  await goTo(page, "row-1");
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 2");
});

test("a refresh drops a removed pin and keeps a surviving pin off screen", async ({ page }) => {
  const fixture = await openList(page);
  const { row } = fixture;
  for (const key of ["row-1", "row-2"]) {
    await row(key).evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  }
  await goTo(page, "row-264", 30);
  await expect(row("row-1")).toBeAttached();
  await expect(row("row-2")).toBeAttached();

  await fixture.admin("remove", { id: "row-2" });
  await refreshRows(page, fixture, { visible: "row-264" });
  await expect(row("row-2")).not.toBeAttached();
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  await expectPlace(page, "row-264", 30);
});

test("a new pin does not count as a refresh", async ({ page }) => {
  const { list, row } = await openList(page);
  await goTo(page, "row-264");
  const requests = await rowRequests(page, async () => {
    await list.evaluate((host) => {
      document.getElementById("row-270")!.classList.add("kept");
      host.setAttribute("pin", ".kept");
    });
    await list.evaluate((host) => (host.scrollTop = 0));
    await expect(row("row-1")).toBeInViewport();
    await expect(row("row-270")).toBeAttached();
  });
  expect(requests).toBe(0);
});

test("the reader who has just come back to the end follows an append", async ({ page }) => {
  const { admin, list, row } = await openList(page, { kind: "thread", n: 300 });
  await toEnd(page);
  await list.evaluate(async (host) => {
    const scrolled = new Promise((resolve) => {
      host.addEventListener("scroll", resolve, { once: true });
    });
    host.scrollTop -= 200;
    await scrolled;
  });
  const { keys, version } = await admin("append");
  await list.evaluate(
    (host, [keys, version]) => {
      // Its scroll event is still to come.
      host.scrollTop = host.scrollHeight;
      host.setAttribute("keys", keys);
      host.setAttribute("version", version);
    },
    [keys.join(" "), version] as const,
  );
  await expect(row(keys.at(-1)!)).toBeInViewport();
  await expect
    .poll(() => list.evaluate((host) => host.scrollHeight - host.clientHeight - host.scrollTop))
    .toBeLessThanOrEqual(1);
});

test("focus that is lost while a refresh is under way is given back", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-264", 30);
  await fixture.row("row-265").locator("input").focus();
  const { keys, version } = await fixture.admin("move", { from: 1500, to: 10 });
  await fixture.list.evaluate(
    (host, [keys, version]) => {
      host.setAttribute("keys", keys);
      document.getElementById("row-265")!.remove();
      host.setAttribute("version", version);
    },
    [keys.join(" "), version] as const,
  );
  await expect(fixture.row("row-265").locator("input")).toBeFocused();
});

for (const change of ["moves", "removes"] as const) {
  test(`a refresh ends when the source ${change} the list as it catches up`, async ({ page }) => {
    const { admin, list } = await openList(page, { scroller: "shared", twin: true });
    await goTo(page, "row-44");
    const { keys, version } = await admin("move", { from: 1500, to: 10 });
    const found = await list.evaluate(
      (host: TurboVirtualListElement, [change, keys, version]) => {
        const other = document.getElementById("list-2") as TurboVirtualListElement;
        const server = host.source!;
        return new Promise<{ id: string | null; keyThen?: string; keyAfter?: string }>(
          (resolve) => {
            let isCatchingUp = false;
            host.source = {
              load(request) {
                if (!isCatchingUp) return server.load(request);
                isCatchingUp = false;
                const keyThen = host.querySelector(
                  ':scope > [data-turbo-virtual-list] > [data-index="10"]',
                )?.id;
                // In place, which stops the list and starts it anew.
                if (change === "moves") host.parentElement!.insertBefore(host, host.nextSibling);
                else host.remove();
                void other.reveal("t-row-100").then((row) =>
                  resolve({
                    id: row?.id ?? null,
                    keyThen,
                    keyAfter: host.querySelector(
                      ':scope > [data-turbo-virtual-list] > [data-index="10"]',
                    )?.id,
                  }),
                );
                return server.load(request);
              },
            };
            // Its scroll event is still to come, so the refresh is what requests the next page.
            // Not further, as a row that was in view has to be left for a place.
            document.getElementById("scroller")!.scrollTop += 300;
            isCatchingUp = true;
            host.setAttribute("keys", keys);
            host.setAttribute("version", version);
          },
        );
      },
      [change, keys.join(" "), version] as const,
    );
    // The old key: the source was asked before the new ones counted.
    // Moved, the list has started anew with the new keys. Removed, it is left as it was.
    const keyAfter = change === "moves" ? "row-1501" : "row-11";
    expect(found).toEqual({ id: "t-row-100", keyThen: "row-11", keyAfter });
  });
}

test("a list that its source moves as it catches up can be revealed in", async ({ page }) => {
  const { admin, list } = await openList(page);
  await goTo(page, "row-44");
  const { keys, version } = await admin("move", { from: 1500, to: 10 });
  const found = await list.evaluate(
    (host: TurboVirtualListElement, [keys, version]) => {
      const server = host.source!;
      return new Promise<{ id: string | null; keyThen?: string }>((resolve) => {
        let isCatchingUp = false;
        host.source = {
          load(request) {
            if (!isCatchingUp) return server.load(request);
            isCatchingUp = false;
            const keyThen = host.querySelector(
              ':scope > [data-turbo-virtual-list] > [data-index="10"]',
            )?.id;
            host.parentElement!.insertBefore(host, host.nextSibling);
            void host.reveal("row-900").then((row) => resolve({ id: row?.id ?? null, keyThen }));
            return server.load(request);
          },
        };
        host.scrollTop += 300;
        isCatchingUp = true;
        host.setAttribute("keys", keys);
        host.setAttribute("version", version);
      });
    },
    [keys.join(" "), version] as const,
  );
  expect(found).toEqual({ id: "row-900", keyThen: "row-11" });
});

test("a refresh ends when giving up a request takes the list out", async ({ page }) => {
  const { admin, list } = await openList(page, { scroller: "shared", twin: true });
  await goTo(page, "row-44", 30);
  const { keys, version } = await admin("move", { from: 1500, to: 10 });
  const found = await list.evaluate(
    (host: TurboVirtualListElement, [keys, version]) => {
      const other = document.getElementById("list-2") as TurboVirtualListElement;
      const server = host.source!;
      return new Promise<string | null>((resolve) => {
        let isFirst = true;
        host.source = {
          load(request) {
            if (!isFirst) return server.load(request);
            isFirst = false;
            request.signal.addEventListener("abort", () => {
              // In place, which stops the list and starts it anew.
              host.parentElement!.insertBefore(host, host.nextSibling);
              void other.reveal("t-row-100").then((row) => resolve(row?.id ?? null));
            });
            return new Promise(() => {});
          },
        };
        host.setAttribute("keys", keys);
        host.setAttribute("version", version);
      });
    },
    [keys.join(" "), version] as const,
  );
  expect(found).toBe("t-row-100");
});

test("rows in view stay mounted when many are added above @pixel-ratio", async ({ page }) => {
  const fixture = await setUp(page, {});
  for (let n = 0; n < 60; n++) await fixture.admin("prepend");
  await refreshRows(page, fixture);
  await expect(fixture.row("row-265")).toHaveAttribute("data-index", "324");
  await expectPlace(page, "row-264", 30);
  expect(await taggedRowsKept(page)).toBe(true);
});

/** Scrolls to where no rows are loaded, 24 px past the top of one, and answers its key. */
async function toUnloadedRows(page: Page): Promise<string> {
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = 80_000;
  });
  await expect
    .poll(async () => Number((await place(page))?.key.replace("row-", "")))
    .toBeGreaterThan(800);
  const { key, offset } = (await place(page))!;
  await page.locator("#list").evaluate((host, by) => {
    host.scrollTop += by;
  }, 24 - offset);
  await expectPlace(page, key, 24);
  return key;
}

test("a refresh while the top row is loading keeps its offset", async ({ page }) => {
  const { admin, refresh } = await openList(page);
  await admin("hold");
  const key = await toUnloadedRows(page);
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  const { held } = await admin("state");
  await refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(held);
  await expectPlace(page, key, 24);
  await admin("release");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expectPlace(page, key, 24);
});

test("a refresh whose page fails keeps the offset, and lets go of it", async ({ page }) => {
  const { admin, list, refresh } = await openList(page);
  await admin("fail", { count: 1000 });
  const key = await toUnloadedRows(page);
  let failed = 0;
  page.on("response", (response) => {
    if (response.status() === 500) failed++;
  });
  await refresh();
  await expect.poll(() => failed).toBeGreaterThan(0);
  await expectPlace(page, key, 24);

  // Renders without scrolling, so a place still being restored would scroll the list.
  const scrolledBy = () =>
    list.evaluate(async (host) => {
      const before = host.scrollTop;
      const summary = host.querySelector<HTMLElement>(".summary")!;
      summary.style.height = `${summary.offsetHeight + 50}px`;
      await new Promise<void>((resolve) => {
        // Created after the element's own observer, so it is called after it.
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe(summary);
      });
      return host.scrollTop - before;
    });
  await expect.poll(scrolledBy).toBe(0);
});

test("a focused row that moves keeps focus and draft without moveBefore", async ({ page }) => {
  await page.addInitScript(() => {
    delete (Element.prototype as Partial<Element>).moveBefore;
  });
  const { admin, refresh, row } = await openList(page);
  const note = row("row-5").locator("input");
  await note.focus();
  await page.keyboard.type("draft");
  // On the first page, so the refresh itself brings the new content.
  await admin("bump", { id: "row-5" });
  await admin("bump", { id: "row-6" });
  await admin("move", { from: 4, to: 1 });
  await refresh();
  await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
  await expect(row("row-5")).toHaveAttribute("data-index", "1");
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("draft");
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
});

const note = 'id="row-5-note" aria-label="note"';
const options = (selected: string) =>
  ["a", "b", "c"].map((name) => `<option${name === selected ? " selected" : ""}>${name}</option>`);
/** A field the server sends, what it sends next, what the reader does, and what then holds. */
const fields: Record<
  string,
  { before: string; after: string; enter: (page: Page) => Promise<void>; entered: unknown }
> = {
  "an input": {
    before: `<input ${note} value="server 0">`,
    after: `<input ${note} value="server 1">`,
    enter: async (page) => {
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("draft");
      await page.keyboard.press("Shift+ArrowLeft");
    },
    entered: ["draft", 4, 5],
  },
  "a textarea": {
    before: `<textarea ${note}>server 0</textarea>`,
    after: `<textarea ${note}>server 1</textarea>`,
    enter: async (page) => {
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("draft");
    },
    entered: ["draft", 5, 5],
  },
  "a select": {
    before: `<select ${note}>${options("").join("")}</select>`,
    after: `<select ${note}>${options("a").join("")}</select>`,
    enter: async (page) => {
      await page.locator("#row-5-note").selectOption("c");
    },
    entered: ["c"],
  },
  "editable text": {
    before: `<div ${note} contenteditable>server 0</div>`,
    after: `<div ${note} contenteditable>server 1</div>`,
    enter: async (page) => {
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("draft");
    },
    entered: ["draft"],
  },
  "a checkbox": {
    before: `<input ${note} type="checkbox">`,
    after: `<input ${note} type="checkbox">`,
    enter: async (page) => {
      await page.keyboard.press("Space");
    },
    entered: [true],
  },
};
for (const [name, { before, after, enter, entered }] of Object.entries(fields)) {
  test(`a focused field keeps what the reader entered: ${name}`, async ({ page }) => {
    const markup: Markup = { field: ["row-5", before] };
    await serveMarkup(page, markup);
    const { admin, refresh, row } = await openList(page);
    const field = page.locator("#row-5-note");
    await field.focus();
    await enter(page);
    await field.evaluate((element) => Object.assign(element, { original: true }));
    const state = () =>
      field.evaluate((element) => {
        if (element instanceof HTMLInputElement && element.type === "checkbox") {
          return [element.checked];
        }
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          return [element.value, element.selectionStart, element.selectionEnd];
        }
        return [element instanceof HTMLSelectElement ? element.value : element.textContent];
      });
    expect(await state()).toEqual(entered);
    markup.field = ["row-5", after];
    // On the first page, so the refresh itself brings the new content.
    await admin("bump", { id: "row-5" });
    await refresh();
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
    await expect(field).toBeFocused();
    expect(await state()).toEqual(entered);
    expect(await field.evaluate((element) => "original" in element)).toBe(true);
  });
}

for (const type of ["submit", "button", "reset", "image"]) {
  test(`a focused input that is a button takes its new label and action: ${type}`, async ({
    page,
  }) => {
    const button = (label: string, action: string) =>
      `<input ${note} type="${type}" value="${label}" formaction="${action}">`;
    const markup: Markup = { field: ["row-5", button("Save", "/save")] };
    await serveMarkup(page, markup);
    const { admin, refresh, row } = await openList(page);
    const input = page.locator("#row-5-note");
    await input.focus();
    markup.field = ["row-5", button("Delete", "/delete")];
    await admin("bump", { id: "row-5" });
    await refresh();
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
    await expect(input).toHaveAttribute("formaction", "/delete");
    await expect(input).toHaveAttribute("value", "Delete");
    await expect(input).toHaveJSProperty("value", "Delete");
    await expect(input).toBeFocused();
  });
}

const replacements = {
  "a select": `<select ${note}><option>server</option></select>`,
  "an input without a selection": `<input ${note} type="number" value="456">`,
  "what is no field": `<div ${note} tabindex="0">server</div>`,
};
for (const [name, after] of Object.entries(replacements)) {
  test(`a focused field can become ${name}`, async ({ page }) => {
    const markup: Markup = { field: ["row-5", `<input ${note} value="123">`] };
    await serveMarkup(page, markup);
    const { admin, refresh, row } = await openList(page);
    const field = page.locator("#row-5-note");
    await field.evaluate((element: HTMLInputElement) => {
      element.focus();
      element.setSelectionRange(1, 3);
    });
    // With a control before it that is new, so that only its id tells which one it was.
    markup.field = ["row-5", `<button type="button">New</button>${after}`];
    await admin("bump", { id: "row-5" });
    await admin("bump", { id: "row-6" });
    await refresh();
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
    await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
    await expect(field).toBeFocused();
  });
}

test("a focused field keeps its selection when it is wrapped", async ({ page }) => {
  const markup: Markup = { field: ["row-5", `<input ${note} value="server">`] };
  await serveMarkup(page, markup);
  const { admin, refresh, row } = await openList(page);
  const field = page.locator("#row-5-note");
  await field.evaluate((element: HTMLInputElement) => {
    element.focus();
    element.setSelectionRange(1, 3);
  });
  markup.field = ["row-5", `<p><input ${note} value="server"></p>`];
  await admin("bump", { id: "row-5" });
  await refresh();
  await expect(row("row-5").locator("p input")).toBeFocused();
  expect(
    await field.evaluate((element: HTMLInputElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([1, 3]);
});

for (const [name, target] of [
  ["without focus", null],
  ["with focus on it", "#row-5"],
  ["with focus on a button in it", "#row-5 button"],
  ["with focus on a field in it", "#row-5-note"],
] as const) {
  test(`a row takes another tag: ${name}`, async ({ page }) => {
    const markup: Markup = { field: ["row-5", `<input ${note}>`] };
    await serveMarkup(page, markup);
    const { admin, refresh, row } = await openList(page);
    if (target) await page.locator(target).focus();
    markup.rowTag = ["row-5", "div"];
    await admin("bump", { id: "row-5" });
    await refresh();
    await expect(page.locator("#rows > div#row-5")).toHaveAttribute("data-index", "4");
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
    if (target) await expect(page.locator(target)).toBeFocused();

    // The element holds the row that is there now: updates reach it, and there is one of it.
    await admin("bump", { id: "row-5" });
    await refresh();
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 2");
    expect((await mountedKeys(page)).slice(3, 7)).toEqual(["row-4", "row-5", "row-6", "row-7"]);
    if (target) await expect(page.locator(target)).toBeFocused();
  });
}

test("a row that takes another tag is there once when a listener cancels its morph", async ({
  page,
}) => {
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const { admin, refresh, row } = await openList(page);
  await page.evaluate(() => {
    document.addEventListener("turbo:before-morph-element", (event) => {
      if ((event.target as Element).id === "row-5") event.preventDefault();
    });
  });
  markup.rowTag = ["row-5", "div"];
  await admin("bump", { id: "row-5" });
  await admin("bump", { id: "row-6" });
  await refresh();
  await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
  await expect(page.locator("#rows > #row-5")).toHaveCount(1);
  await expect(page.locator("#rows > div#row-5 .t")).toHaveText("cards row-5 rev 1");
});

test("a focused button takes its new text and attributes", async ({ page }) => {
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const { admin, refresh, row } = await openList(page);
  const button = row("row-5").locator("button");
  await button.focus();
  await button.evaluate((element) => Object.assign(element, { original: true }));
  await page.evaluate(() => {
    window.focusEvents = 0;
    for (const type of ["focus", "blur"]) {
      document.addEventListener(type, () => window.focusEvents++, { capture: true });
    }
  });
  markup.button = ["row-5", 'data-state="new"'];
  markup.buttonText = ["row-5", "Actions"];
  await admin("bump", { id: "row-5" });
  await refresh();
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
  await expect(button).toHaveAttribute("data-state", "new");
  await expect(button).toHaveText("Actions");
  await expect(button).toBeFocused();
  expect(await button.evaluate((element) => "original" in element)).toBe(true);
  expect(await page.evaluate(() => window.focusEvents)).toBe(0);
});

for (const [where, target] of [
  ["within its row", "#row-5 button"],
  ["to another row", "#row-7 input"],
] as const) {
  test(`a row is let go of when focus moves ${where} as a refresh begins`, async ({ page }) => {
    const { admin, list, row } = await openList(page);
    await row("row-5").locator("input").focus();
    const update = async () => {
      await admin("bump", { id: "row-6" });
      return admin("bump", { id: "row-5" });
    };
    let { keys, version } = await update();
    await list.evaluate(
      (host, [keys, version, target]) => {
        host.setAttribute("keys", keys);
        host.setAttribute("version", version);
        document.querySelector<HTMLElement>(target)!.focus();
      },
      [keys.join(" "), version, target] as const,
    );
    await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
    await expect(page.locator(target)).toBeFocused();
    await page.locator(target).evaluate((element: HTMLElement) => element.blur());
    ({ keys, version } = await update());
    await list.evaluate(
      (host, [keys, version]) => {
        host.setAttribute("keys", keys);
        host.setAttribute("version", version);
      },
      [keys.join(" "), version] as const,
    );
    await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 2");
    await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 2");
  });
}

test("a field with focus in another row does not hold back a button", async ({ page }) => {
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const { admin, refresh, row } = await openList(page);
  const button = row("row-5").locator("button");
  await row("row-4").locator("input").focus();
  await button.evaluate((element) => {
    // As a roving tabindex does: focus comes to the row as its update begins.
    document.addEventListener("turbo:before-morph-element", ({ target }) => {
      if (target === element.closest("li")) element.focus();
    });
  });
  markup.buttonText = ["row-5", "Actions"];
  await admin("bump", { id: "row-5" });
  await refresh();
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
  await expect(button).toHaveText("Actions");
});

test("a row the application pinned is not updated while it has focus", async ({ page }) => {
  const { admin, refresh, row } = await openList(page);
  await row("row-5").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  const field = row("row-5").locator("input");
  await field.focus();
  await page.keyboard.type("draft");
  await admin("bump", { id: "row-5" });
  await admin("bump", { id: "row-6" });
  await refresh();
  await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 0");
  await expect(field).toHaveValue("draft");
});

test("a row pinned while rows are being updated is left as it is", async ({ page }) => {
  const { admin, refresh, row } = await openList(page);
  await page.evaluate(() => {
    document.addEventListener("turbo:before-morph-element", ({ target }) => {
      if ((target as Element).id !== "row-5") return;
      document.getElementById("row-6")!.setAttribute("data-turbo-virtual-pin", "");
    });
  });
  await admin("bump", { id: "row-5" });
  await admin("bump", { id: "row-6" });
  await admin("bump", { id: "row-7" });
  await refresh();
  await expect(row("row-7").locator(".t")).toHaveText("cards row-7 rev 1");
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
  await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 0");
  await expect(row("row-6")).toHaveAttribute("data-turbo-virtual-pin");
});

test("a reveal goes on through a refresh", async ({ page }) => {
  const { admin, list, refresh, row } = await openList(page);
  await admin("hold");
  const revealed = list.evaluate(
    async (host: TurboVirtualListElement) => (await host.reveal("row-900", { align: "end" }))?.id,
  );
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await admin("move", { from: 1500, to: 10 });
  await refresh();
  await admin("release");
  expect(await revealed).toBe("row-900");
  await expect(row("row-900")).toHaveAttribute("data-index", "900");
  await expect(row("row-900")).toBeInViewport({ ratio: 0.95 });
  await expect(row("row-902")).not.toBeInViewport();
});

test("focus waits for a neighbor that is not mounted", async ({ page }) => {
  const fixture = await setUp(page, {});
  const { admin, row } = fixture;
  const { key, offset } = await wheelAway(page);
  await expect(row("row-266")).not.toBeAttached();
  await admin("remove", { id: "row-265" });
  await admin("hold");
  await fixture.refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await admin("release");
  await expect(row("row-266")).toBeFocused();
  await expect(row("row-265")).not.toBeAttached();
  await expectPlace(page, key, offset);
});

test("a neighbor is let go of when its list is hidden and refreshed again", async ({ page }) => {
  const fixture = await setUp(page, {});
  const { admin, list, row } = fixture;
  const { key } = await jumpAway(page);
  // So that the neighbor is a row that has not been loaded yet.
  for (let n = 265; n <= 700; n++) await admin("remove", { id: `row-${n}` });
  await admin("hold");
  await fixture.refresh();
  // Mounted out of view, to take the focus once its content is there.
  await expect.poll(() => mountedKeys(page)).toContain("row-701");
  const { keys, version } = await admin("bump", { id: key });
  await list.evaluate(
    async (host, [keys, version]) => {
      const frames = async () => {
        for (let n = 0; n < 3; n++) await new Promise(requestAnimationFrame);
      };
      host.style.display = "none";
      await frames();
      host.setAttribute("keys", keys);
      host.setAttribute("version", version);
      await frames();
      host.style.display = "";
    },
    [keys.join(" "), version] as const,
  );
  await admin("release");
  await expect(row(key).locator(".t")).toHaveText(`cards ${key} rev 1`);
  await expect.poll(() => mountedKeys(page)).not.toContain("row-701");
});

for (const [name, leaves] of [
  ["is hidden", false],
  ["is hidden and focus leaves it", true],
] as const) {
  test(`an editor stays when its list ${name} as a refresh begins, and refreshes again`, async ({
    page,
  }) => {
    const fixture = await setUp(page, {});
    const { admin, list, row } = fixture;
    await input(fixture).focus();
    await input(fixture).evaluate((element) => Object.assign(element, { original: true }));
    await page.evaluate(() => {
      document.body.appendChild(document.createElement("button")).id = "outside";
    });
    const refreshHidden = async () => {
      await admin("bump", { id: "row-266" });
      const { keys, version } = await admin("bump", { id: "row-265" });
      await list.evaluate(
        (host, [keys, version, leaves]) => {
          host.setAttribute("keys", keys);
          host.setAttribute("version", version);
          host.style.display = "none";
          // Before the new keys are applied.
          if (leaves) document.getElementById("outside")!.focus();
        },
        [keys.join(" "), version, leaves] as const,
      );
    };
    await refreshHidden();
    // Not every browser takes focus from what is hidden.
    await page.waitForTimeout(300);
    await refreshHidden();
    await list.evaluate((host) => {
      host.style.display = "";
    });
    await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 2");
    await expect(input(fixture)).toHaveValue("draft");
    await list.evaluate((host) => {
      host.scrollTop += 60_000;
    });
    await expect(row("row-266")).not.toBeAttached();
    await expect(input(fixture)).toHaveValue("draft");
    expect(await input(fixture).evaluate((element) => "original" in element)).toBe(true);
  });
}

const neighbors: Record<string, { focusableRows: boolean; first: string; focused: string }> = {
  "its first control": { focusableRows: false, first: "", focused: "input" },
  "its first control that takes focus": {
    focusableRows: false,
    first: '<input type="hidden"><button type="button" disabled>Off</button>',
    focused: "input[aria-label]",
  },
  "the row, when that takes focus": { focusableRows: true, first: "", focused: ":scope" },
};
for (const [name, { focusableRows, first, focused }] of Object.entries(neighbors)) {
  test(`focus on a control of a row that is removed goes to a neighbor: ${name}`, async ({
    page,
  }) => {
    await serveMarkup(page, { focusableRows });
    const { admin, refresh, row } = await openList(page, { mode: "frame" });
    await goTo(page, "row-264");
    await row("row-265").locator("button").focus();
    // Stays, as the server's row is the one that the element holds.
    await row("row-266").evaluate((neighbor, first) => {
      neighbor.insertAdjacentHTML("afterbegin", first);
    }, first);
    await admin("remove", { id: "row-265" });
    await refresh();
    await expect(row("row-266").locator(focused)).toBeFocused();
    await expect(row("row-265")).not.toBeAttached();
  });
}

test("focus goes to the media controls of a neighbor that holds nothing else", async ({ page }) => {
  await serveMarkup(page, { focusableRows: false });
  const { admin, refresh, row } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await row("row-265").locator("button").focus();
  // Stays, as the server's row is the one that the element holds.
  await row("row-266").evaluate((neighbor) => {
    neighbor.innerHTML = "<audio controls></audio>";
  });
  await admin("remove", { id: "row-265" });
  await refresh();
  await expect(row("row-266").locator("audio")).toBeFocused();
});

/** Has a row that gets focus pass it on to its button, as an application may. */
const passFocusOn = (page: Page, key: string) =>
  page.evaluate((key) => {
    document.addEventListener(
      "focus",
      ({ target }) => {
        if ((target as Element).id === key) (target as Element).querySelector("button")!.focus();
      },
      { capture: true },
    );
  }, key);

test("focus that a neighbor passes on stays where it was passed", async ({ page }) => {
  const { admin, refresh, row } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await row("row-265").focus();
  await passFocusOn(page, "row-266");
  await admin("remove", { id: "row-265" });
  await refresh();
  await expect(row("row-266").locator("button")).toBeFocused();
});

test("a neighbor that gets focus is still updated by the refresh", async ({ page }) => {
  const { admin, refresh, row } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await row("row-265").focus();
  await admin("bump", { id: "row-266" });
  await admin("remove", { id: "row-265" });
  await admin("hold");
  await refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await admin("release");
  await expect(row("row-266")).toBeFocused();
  await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 1");
});

test("a row revealed during a refresh is answered as held, and updated later", async ({ page }) => {
  const { admin, list, refresh, row } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await admin("bump", { id: "row-266" });
  await admin("hold");
  await refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  const revealed = list.evaluate(async (host: TurboVirtualListElement) => {
    const row = await host.reveal("row-266", { focus: true });
    return {
      id: row?.id,
      text: row?.querySelector(".t")?.textContent,
      isFocused: row === document.activeElement,
    };
  });
  // While the request for its new content is still held.
  expect(await revealed).toEqual({
    id: "row-266",
    text: "cards row-266 rev 0",
    isFocused: true,
  });
  await admin("release");
  await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 1");
  await expect(row("row-266")).toBeFocused();
});

test("focus that a neighbor hands back is not given to a control in it", async ({ page }) => {
  const { admin, refresh, row } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await row("row-265").focus();
  await handFocusBack(page, "row-266");
  await admin("remove", { id: "row-265" });
  await refresh();
  await expect.poll(() => page.evaluate(() => window.handedBack)).toBe(1);
  await expect(row("row-265")).not.toBeAttached();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  expect(await page.evaluate(() => window.handedBack)).toBe(1);
});

test("focus stays in a row when its row moves to another list", async ({ page, browserName }) => {
  const markup: Markup = { focusableRows: false };
  await serveMarkup(page, markup);
  const { admin, expectKeysMatchServer, refresh } = await openList(page, { mode: "frame" });
  await goTo(page, "row-264");
  await page.locator("#row-265 button").focus();
  await admin("remove", { id: "row-265" });
  markup.moved = "row-265";
  await refresh();
  await expectKeysMatchServer();
  // Where the browser keeps focus on a control that is moved, it is left there. WebKit
  // drops it, and then the neighbor gets it as for a row that is gone.
  const holder = browserName === "webkit" ? "#rows > #row-266 input" : "#other > #row-265 button";
  await expect(page.locator(holder)).toBeFocused();
});

test("focus that has moved on is not taken back", async ({ page }) => {
  const fixture = await setUp(page, {});
  const { admin, row } = fixture;
  await jumpAway(page);
  await admin("remove", { id: "row-265" });
  // So that the neighbor has to be fetched.
  for (let n = 266; n <= 700; n++) await admin("remove", { id: `row-${n}` });
  await admin("hold");
  await fixture.refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  const elsewhere = row((await place(page))!.key).locator("button");
  await elsewhere.focus();
  await admin("release");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect(elsewhere).toBeFocused();
  await expect(row("row-701")).not.toBeAttached();
});

test("a row that waited for focus is let go when focus has left the list", async ({ page }) => {
  const fixture = await setUp(page, {});
  const { admin, row } = fixture;
  await jumpAway(page);
  await admin("remove", { id: "row-265" });
  // So that the neighbor has to be fetched.
  for (let n = 266; n <= 700; n++) await admin("remove", { id: `row-${n}` });
  await admin("hold");
  await fixture.refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await page.evaluate(() => {
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus({ preventScroll: true });
  });
  await admin("release");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect(row("row-701")).not.toBeAttached();
});

test("focus that has moved on to a pinned row is kept in it", async ({ page }) => {
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const fixture = await openList(page);
  const { admin, list, row } = fixture;
  // Pinned before it has focus, so that focus coming to it changes no pinned rows.
  await list.evaluate((host) => {
    host.setAttribute("pin", ":focus-within, .kept");
    // The page that the refresh brings does not have it.
    host.addEventListener("turbo:before-morph-attribute", (event) => {
      const { attributeName } = (event as CustomEvent<{ attributeName: string }>).detail;
      if (event.target === host && attributeName === "pin") event.preventDefault();
    });
  });
  // Wholly in view, so that focus on its button scrolls nothing, and no render comes of it.
  await goTo(page, "row-264");
  await row("row-264").evaluate((element) => element.classList.add("kept"));
  await row("row-265").focus();
  await admin("remove", { id: "row-265" });
  // So that the neighbor is in view, and has to be fetched.
  for (let n = 266; n <= 700; n++) await admin("remove", { id: `row-${n}` });
  // Its new content comes with the rows that the refresh has fetched again.
  markup.noButton = "row-264";
  await admin("bump", { id: "row-264" });
  await admin("hold");
  await fixture.refresh();
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  await row("row-264").locator("button").focus();
  await admin("release");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect(row("row-264").locator("button")).not.toBeAttached();
  await expect(row("row-701")).toBeAttached();
  expect(await row("row-264").evaluate((element) => element.contains(document.activeElement))).toBe(
    true,
  );
});

test("Turbo that comes back is used again", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  const turbo = await page.evaluateHandle(() => {
    const turbo = window.Turbo;
    Object.assign(window, { Turbo: undefined });
    return turbo;
  });
  const button = row("row-5").locator("button");
  await button.focus();
  await button.evaluate((element) => Object.assign(element, { original: true }));
  await admin("bump", { id: "row-5" });
  await admin("bump", { id: "row-6" });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  // An update without a morph has taken place, and the row with focus inside it waits.
  await expect(row("row-6").locator(".t")).toHaveText("cards row-6 rev 1");
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 0");

  await turbo.evaluate((turbo) => Object.assign(window, { Turbo: turbo }));
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(row("row-5").locator(".t")).toHaveText("cards row-5 rev 1");
  await expect(button).toBeFocused();
  expect(await button.evaluate((element) => "original" in element)).toBe(true);
});

const lostControls = [
  ["disabled", "kept"],
  ['style="visibility: hidden"', "kept"],
] as const;
for (const [attribute, how] of lostControls) {
  const name = attribute === "disabled" ? "disabled" : "hidden";
  test(`focus stays in its row when its control is ${name} and ${how}`, async ({ page }) => {
    const markup: Markup = {};
    await serveMarkup(page, markup);
    const { list, refresh, row } = await openList(page);
    // Focus pins no row here, so the row is updated under the reader.
    await list.evaluate((host) => {
      host.setAttribute("pin", "[data-keep]");
      host.addEventListener("turbo:before-morph-attribute", (event) => {
        if ((event as CustomEvent<{ attributeName: string }>).detail.attributeName === "pin") {
          event.preventDefault();
        }
      });
    });
    const button = row("row-5").locator("button");
    await button.focus();
    markup.button = ["row-5", attribute];
    await refresh();
    await expect(button).toHaveAttribute(attribute.split("=")[0]!);
    await expect(row("row-5")).toBeFocused();
  });
}

/** Notes what has focus in the first microtask after a morph of the row `key` begins. */
async function probeFocus(page: Page, key: string): Promise<void> {
  await page.evaluate((key) => {
    window.probed = [];
    const turbo = window.Turbo;
    const probing: typeof turbo.morphElements = (current, ...rest) => {
      if (current.id === key) {
        queueMicrotask(() => {
          const active = document.activeElement;
          window.probed.push({
            inRow: current.contains(active),
            disabled: active?.matches(":disabled") ?? false,
          });
        });
      }
      turbo.morphElements(current, ...rest);
    };
    Object.assign(window, { Turbo: { ...turbo, morphElements: probing } });
  }, key);
}

const takenControls: Record<string, Markup> = {
  removed: { noButton: "row-5" },
  disabled: { button: ["row-5", "disabled"] },
};
for (const [how, change] of Object.entries(takenControls)) {
  test(`an update that leaves the focused control ${how} hands focus on in its row`, async ({
    page,
  }) => {
    const markup: Markup = { focusableRows: false };
    await serveMarkup(page, markup);
    const { list, row } = await openList(page);
    await row("row-5").locator("button").focus();
    await probeFocus(page, "row-5");
    Object.assign(markup, change);
    await list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-5"));
    await expect.poll(() => page.evaluate(() => window.probed)).toHaveLength(1);
    expect(await page.evaluate(() => window.probed)).toEqual([{ inRow: true, disabled: false }]);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await expect(row("row-5").locator("input")).toBeFocused();
  });
}

test("an update that removes the only control of a row leaves focus to the browser", async ({
  page,
}) => {
  const markup: Markup = { focusableRows: false };
  await serveMarkup(page, markup);
  const { list, row } = await openList(page);
  await row("row-5").locator("button").focus();
  Object.assign(markup, { noButton: "row-5", field: ["row-5", "<i>none</i>"] });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-5"));
  await expect(row("row-5").locator("i")).toHaveText("none");
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
});

test("a listener that refuses focus is offered it once in a refresh", async ({ page }) => {
  const markup: Markup = { focusableRows: false };
  await serveMarkup(page, markup);
  const { list, refresh, row } = await openList(page);
  // Focus keeps no row mounted here, so the refresh does not hold the row.
  await list.evaluate((host) => {
    host.setAttribute("pin", "[data-keep]");
    host.addEventListener("turbo:before-morph-attribute", (event) => {
      if ((event as CustomEvent<{ attributeName: string }>).detail.attributeName === "pin") {
        event.preventDefault();
      }
    });
  });
  await row("row-5").locator("button").focus();
  await handFocusBack(page, "row-5");
  markup.noButton = "row-5";
  await refresh();
  await expect(row("row-5").locator("button")).not.toBeAttached();
  await expect.poll(() => page.evaluate(() => window.handedBack)).toBe(1);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await page.evaluate(() => window.handedBack)).toBe(1);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
});

test("writing to the place that the element answers does not move the reader", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-264", 30);
  await fixture.list.evaluate((host: TurboVirtualListElement) => {
    host.place!.offset = 60;
    // A refresh, before a render or a scroll records the place again.
    host.setAttribute("keys", host.getAttribute("keys")!);
  });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expectPlace(page, "row-264", 30);
});

test("a list at its start stays there when rows are added", async ({ page }) => {
  const fixture = await openList(page, { kind: "feed" });
  await fixture.admin("prepend");
  await fixture.refresh();
  await expect(fixture.row("row-501")).toBeInViewport();
  expect(await fixture.list.evaluate((host) => host.scrollTop)).toBe(0);
});

test("a list at its end stays there when rows are added", async ({ page }) => {
  const fixture = await openList(page, { kind: "thread" });
  await expect(fixture.row("row-500")).toBeInViewport();
  await fixture.admin("append");
  await fixture.refresh();
  await expect(fixture.row("row-501")).toBeInViewport({ ratio: 0.95 });
});

test("a refresh leaves the browser's scroll anchoring off", async ({ page }) => {
  const fixture = await setUp(page, {});
  // Turbo takes away the style the element has set on the host.
  await refreshRows(page, fixture);
  await expect.poll(() => fixture.list.evaluate((host) => host.style.overflowAnchor)).toBe("none");
});

for (const mode of ["frame", "page"] as const) {
  test(`the list element takes over its new attributes (${mode})`, async ({ page }) => {
    const fixture = await setUp(page, { mode });
    const rows = page.locator("#rows");
    let attributes = "";
    await page.route(
      (url) => url.pathname === (mode === "frame" ? "/frame" : "/"),
      async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(' role="list"', attributes);
        await route.fulfill({ response, body });
      },
    );
    const layout = () =>
      rows.evaluate(({ style }) => ({
        boxSizing: style.boxSizing,
        isPadded: parseFloat(style.paddingTop) > 0 && parseFloat(style.paddingBottom) > 0,
        isReserved: parseFloat(style.minHeight) > 0,
      }));
    const ours = { boxSizing: "border-box", isPadded: true, isReserved: true };
    expect(await layout()).toEqual(ours);

    attributes = ' role="group" class="wide" aria-label="Cards" style="color: red"';
    await refreshRows(page, fixture);
    await expect(rows).toHaveAttribute("role", "group");
    await expect(rows).toHaveClass("wide");
    await expect(rows).toHaveAttribute("aria-label", "Cards");
    await expect(rows).toHaveCSS("color", "rgb(255, 0, 0)");
    expect(await layout()).toEqual(ours);

    attributes = ' class="narrow"';
    await refreshRows(page, fixture);
    await expect(rows).toHaveClass("narrow");
    await expect(rows).not.toHaveAttribute("role");
    await expect(rows).not.toHaveAttribute("aria-label");
    await expect(rows).not.toHaveCSS("color", "rgb(255, 0, 0)");
    expect(await layout()).toEqual(ours);

    await expectPlace(page, "row-264", 30);
    await expect(fixture.row("row-265")).toBeFocused();
    expect(await taggedRowsKept(page)).toBe(true);
  });
}

const OURS = "turbo-virtual-list: ";

/** The element's warnings that reach the console from now on. */
function consoleWarnings(page: Page): string[] {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().startsWith(OURS)) {
      warnings.push(message.text());
    }
  });
  return warnings;
}

/** Waits until every warning made so far has arrived, and answers them. */
async function settled(page: Page, warnings: string[]): Promise<string[]> {
  await page.evaluate((mark) => console.warn(mark), `${OURS}settled`);
  await expect.poll(() => warnings.at(-1)).toBe(`${OURS}settled`);
  return warnings.splice(0).slice(0, -1);
}

/** Has the server move a row near `key` to the other list, with the reader at `key`, and refreshes. */
async function moveRowAway(page: Page, fixture: Fixture, markup: Markup, key: string) {
  const moved = `row-${Number(key.replace("row-", "")) + 3}`;
  await goTo(page, key);
  await fixture.admin("remove", { id: moved });
  markup.moved = moved;
  await fixture.refresh();
  await expect(page.locator(`#other > [id="${moved}"]`)).toBeAttached();
  await fixture.expectKeysMatchServer();
}

const isListKept = (page: Page) =>
  page.evaluate(() => window.tagged.every((element) => element.isConnected));

const tagList = (page: Page) =>
  page.evaluate(() => {
    window.tagged = [document.querySelector("[data-turbo-virtual-list]")!];
  });

test("a list element with an id keeps the place when a row moves to another list", async ({
  page,
}) => {
  const warnings = consoleWarnings(page);
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const fixture = await openList(page, { mode: "frame" });
  await tagList(page);
  await moveRowAway(page, fixture, markup, "row-264");
  await expectPlace(page, "row-264", 0);
  expect(await isListKept(page)).toBe(true);
  expect(await settled(page, warnings)).toEqual([]);
});

for (const by of ["morph", "script"]) {
  test(`a row moved out of the list by a ${by} is no longer measured`, async ({ page }) => {
    const markup: Markup = {};
    await serveMarkup(page, markup);
    const fixture = await openList(page, { mode: "frame" });
    await expect(fixture.row("row-4")).toHaveAttribute("data-index", "3");
    const messages: string[] = [];
    page.on("console", (message) => messages.push(message.text()));

    if (by === "morph") {
      await moveRowAway(page, fixture, markup, "row-1");
    } else {
      await fixture.row("row-4").evaluate((row) => {
        document.querySelector("#other")!.append(row);
        row.removeAttribute("data-index");
      });
    }

    // Give the moved row a new size in its new list and wait for ResizeObserver.
    await page.locator("#other > #row-4").evaluate(async (row) => {
      row.style.height = "200px";
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    expect(messages).toEqual([]);
  });
}

test("a list element without an id that a morph replaces warns once", async ({ page }) => {
  const warnings = consoleWarnings(page);
  const markup: Markup = { listId: false };
  await serveMarkup(page, markup);
  const fixture = await openList(page, { mode: "frame" });
  // Turbo pairs lists by the ids in them. The rows in the DOM and the server's first rows
  // share none, and the row that moved is in the other list.
  await tagList(page);
  await moveRowAway(page, fixture, markup, "row-264");
  expect(await isListKept(page)).toBe(false);
  const [warning, ...others] = await settled(page, warnings);
  expect(warning).toContain("an id that stays the same");
  expect(others).toEqual([]);

  await tagList(page);
  await moveRowAway(page, fixture, markup, "row-564");
  expect(await isListKept(page)).toBe(false);
  expect(await settled(page, warnings)).toEqual([]);
});

const unstableIds: Record<string, string | false> = { changes: "rows-2", "is gone": false };
for (const [name, next] of Object.entries(unstableIds)) {
  test(`a list element whose id ${name} when a morph replaces it warns`, async ({ page }) => {
    const warnings = consoleWarnings(page);
    const markup: Markup = {};
    await serveMarkup(page, markup);
    const { refresh } = await openList(page, { mode: "frame" });
    await goTo(page, "row-264");
    await tagList(page);
    markup.listId = next;
    await refresh();
    expect(await isListKept(page)).toBe(false);
    const [warning, ...others] = await settled(page, warnings);
    expect(warning).toContain("an id that stays the same");
    expect(others).toEqual([]);
  });
}

test("a list element without an id that a morph replaces along with src does not warn", async ({
  page,
}) => {
  const warnings = consoleWarnings(page);
  const markup: Markup = { listId: false };
  await serveMarkup(page, markup);
  const fixture = await openList(page, { mode: "frame" });
  await tagList(page);
  // Another src is another list, which opens afresh in any case.
  markup.srcParameter = "other";
  await moveRowAway(page, fixture, markup, "row-264");
  expect(await isListKept(page)).toBe(false);
  await expect(fixture.list).toHaveAttribute("src", /other=1/);
  expect(await settled(page, warnings)).toEqual([]);
});

test("a list element without an id that a script replaces does not warn", async ({ page }) => {
  const warnings = consoleWarnings(page);
  await serveMarkup(page, { listId: false });
  const { list, row } = await openList(page);
  await list.evaluate((host) => {
    const old = host.querySelector("[data-turbo-virtual-list]")!;
    old.replaceWith(old.cloneNode(true));
    // The same keys, but a change that the element acts on.
    host.setAttribute("keys", `${host.getAttribute("keys")} `);
  });
  await goTo(page, "row-900", 10);
  await expect(row("row-1")).not.toBeAttached();
  expect(await settled(page, warnings)).toEqual([]);
});

for (const listId of [true, false]) {
  test(`a list element that a morph replaces for another tag is taken up, ${listId ? "with" : "without"} an id`, async ({
    page,
  }) => {
    const warnings = consoleWarnings(page);
    await serveMarkup(page, { listId });
    const { list, row, stream } = await openList(page);
    const html = await page.evaluate(async () => {
      const source = await (await fetch(location.href)).text();
      const next = new DOMParser().parseFromString(source, "text/html").querySelector("#list")!;
      // Turbo does not morph one tag into another.
      return next.outerHTML.replace("<ul ", "<ol ").replace("</ul>", "</ol>");
    });
    await stream("replace", "list", html, 'method="morph"');
    await expect(list.locator("> ol")).toBeAttached();
    await expect(list.locator("> ul")).not.toBeAttached();
    await goTo(page, "row-900", 10);
    await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
    await expect(row("row-1")).not.toBeAttached();
    // An id would not have kept this list.
    expect(await settled(page, warnings)).toEqual([]);
  });
}

test("a reorder at the same count keeps the reader's row, its focus and its draft", async ({
  page,
}) => {
  // Rows of unequal heights, newest first: row-300 is at index 200.
  const { admin, refresh, row } = await openList(page, { kind: "feed" });
  await goTo(page, "row-300", 12);
  const field = row("row-300").locator("input");
  await field.fill("draft");
  const before = await field.elementHandle();
  await expect(row("row-300")).toHaveAttribute("data-index", "200");

  const { count } = await admin("move", { from: 200, to: 420 });
  expect(count).toBe(500);
  await refresh();

  await expect(row("row-300")).toHaveAttribute("data-index", "420");
  await expectPlace(page, "row-300", 12);
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expectPlace(page, "row-300", 12);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("draft");
  expect(await field.evaluate((now, then) => now === then, before)).toBe(true);
});

test("a change of content alone leaves the reader and the heights of rows alone", async ({
  page,
}) => {
  const { admin, refresh, row } = await openList(page, { kind: "feed" });
  await goTo(page, "row-300", 12);
  const height = () =>
    page.locator("#rows").evaluate((list) => list.getBoundingClientRect().height);
  const before = await height();

  await admin("bump", { id: "row-299" });
  await refresh();

  await expect(row("row-299").locator(".t")).toHaveText("feed row-299 rev 1");
  await expectPlace(page, "row-300", 12);
  // Measured heights are kept: with estimates in their place the list would be another height.
  expect(await height()).toBe(before);
});

test("a reorder at the same count leaves a reader at the end there", async ({ page }) => {
  const { admin, list, refresh, row } = await openList(page, { kind: "thread" });
  await expect(row("row-500")).toBeInViewport();
  const fromEnd = () =>
    list.evaluate((host) => {
      const last = document.getElementById("row-500")!;
      return Math.abs(
        last.getBoundingClientRect().bottom -
          (host.getBoundingClientRect().top + host.clientTop + host.clientHeight),
      );
    });
  expect(await fromEnd()).toBeLessThanOrEqual(1);

  await admin("move", { from: 100, to: 300 });
  await refresh();

  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect.poll(fromEnd).toBeLessThanOrEqual(1);
});

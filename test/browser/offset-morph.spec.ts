import { expect, type Page, test } from "@playwright/test";
import type { PageSource, RowLocation, TurboVirtualListElement } from "../../src/index.ts";
import {
  expectPlace,
  type Fixture,
  goTo,
  type ListOptions,
  openList,
  place,
  showRow,
} from "./helpers.ts";

const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform", locate: true };

declare global {
  interface Window {
    /** Events of the lists since {@link watchEvents}: name, id of the host, and detail. */
    morphEvents: Array<[name: string, host: string, detail: unknown]>;
    morphLog: string[];
    listens?: boolean;
    listened?: boolean;
  }
}

/** Notes every event of the lists from now on, as it arrives at the document. */
const watchEvents = (page: Page) =>
  page.evaluate(() => {
    window.morphEvents = [];
    for (const name of ["refreshed", "stale", "error", "locate-error"]) {
      document.addEventListener(`turbo-virtual:${name}`, (event) => {
        const { detail } = event as CustomEvent<unknown>;
        window.morphEvents.push([name, (event.target as Element).id, detail]);
      });
    }
  });

const events = (page: Page) => page.evaluate(() => window.morphEvents);
const eventNames = async (page: Page) => (await events(page)).map(([name]) => name);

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

/** Px that the top of the row `key` sits above the top edge of `#list`, its own scroller. */
const above = (page: Page, key: string) =>
  page.locator(`[id="${key}"]`).evaluate((row) => {
    const host = document.getElementById("list")!;
    const edge = host.getBoundingClientRect().top + host.clientTop;
    return Math.round(edge - row.getBoundingClientRect().top);
  });

test.describe("a morph that brings another order", () => {
  test("the reader's place and a draft far away survive rows deleted under the reader", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, cards);
    const { admin, refresh, row, list } = fixture;
    await goTo(page, "row-9000");
    const input = row("row-9000").locator("input");
    await input.fill("unsent draft");
    await input.evaluate((element: HTMLInputElement) => element.setSelectionRange(2, 6));
    const draft = await input.elementHandle();
    // The reader 12 px into row-42, with the draft still in focus.
    await goTo(page, "row-42", 12);
    await expect(input).toBeFocused();
    await watchEvents(page);
    seen.lookups.length = 0;

    for (const id of ["row-42", "row-43", "row-44"]) await admin("remove", { id });
    const next = await admin("state");
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });

    // The row that followed those that are gone, as far past the edge as the reader was.
    await expectPlace(page, "row-45", 12);
    await expect(row("row-45")).toHaveAttribute("data-index", "41");
    await expect(row("row-41")).toHaveAttribute("data-index", "40");
    await expect(row("row-43")).toHaveCount(0);
    // The same element, with what was typed and selected in it.
    expect(await draft.evaluate((element) => element.isConnected)).toBe(true);
    expect(await input.evaluate((element, old) => element === old, draft)).toBe(true);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("unsent draft");
    expect(
      await input.evaluate((element: HTMLInputElement) => [
        element.selectionStart,
        element.selectionEnd,
      ]),
    ).toEqual([2, 6]);
    await expect(row("row-9000")).toHaveAttribute("data-index", "8996");
    // One batch: the place, the draft, and the rows around them.
    expect(seen.lookups).toHaveLength(1);
    const asked = seen.lookups[0]!.searchParams.get("locate")!.split(" ");
    expect(asked).toEqual(expect.arrayContaining(["row-42", "row-45", "row-9000"]));
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
    await fixture.expectKeysMatchServer();
  });

  for (const kind of ["cards", "thread"] as const) {
    test(`a reorder never renders the old viewport against the new order (${kind})`, async ({
      page,
    }) => {
      // Unequal heights, so that where a row is cannot be told from its index alone.
      const fixture = await openList(page, {
        kind,
        n: 2000,
        pageSize: 32,
        heightProfile: "variable",
        locate: true,
      });
      const { admin, refresh, row, list } = fixture;
      // Away from the edge where the list opens: the thread opens at its end.
      await goTo(page, "row-201");
      const input = row("row-201").locator("input");
      await input.fill("draft");
      // Filling a field in has the browser scroll it into view, in Firefox a moment
      // later: the scrolling of this test has to come after that, or is undone by it.
      await frames(page);
      await goTo(page, "row-201", 20);
      await expect(input).toBeFocused();
      const editor = await row("row-201").elementHandle();

      const seen = watch(page);
      await list.evaluate((host) => {
        window.morphLog = [];
        const rows = host.querySelector("[data-turbo-virtual-list]")!;
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.removedNodes) {
              if ((node as Element).id === "row-201") window.morphLog.push("editor removed");
            }
          }
        }).observe(rows, { childList: true });
      });
      await watchEvents(page);
      await admin("move", { from: 200, to: 1800 });
      const next = await admin("state");
      expect(next.keys[1800]).toBe("row-201");
      await refresh();
      await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
      await frames(page, 5);

      await expect(row("row-201")).toHaveAttribute("data-index", "1800");
      await expectPlace(page, "row-201", 20);
      expect(
        await editor.evaluate((element) => element === document.getElementById("row-201")),
      ).toBe(true);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("draft");
      expect(await page.evaluate(() => window.morphLog)).toEqual([]);
      // Nothing was asked for where the reader was in the old order.
      expect(seen.pages).not.toContain(192);
      expect(seen.pages).toContain(1792);
      expect(await eventNames(page)).toEqual(["refreshed"]);
      await fixture.expectKeysMatchServer();
    });
  }

  test("a reader who follows the end of the list stays there", async ({ page }) => {
    const fixture = await openList(page, { kind: "thread", n: 500, pageSize: 32, locate: true });
    const { admin, refresh, row, list } = fixture;
    await expect(row("row-500")).toBeInViewport();
    for (let n = 0; n < 3; n++) await admin("append");
    const next = await admin("state");
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ count: 503 });
    await expect(row(next.keys.at(-1)!)).toBeInViewport();
    await expect
      .poll(() => list.evaluate((host) => host.scrollHeight - host.scrollTop - host.clientHeight))
      .toBeLessThanOrEqual(1);
  });

  test("a placeholder at the top keeps the row beside it where it was, by its pixels", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, { ...cards, tall: 440 });
    const { admin, refresh, row, list } = fixture;
    // The page of row-440 is held by the list; the one after it never comes while held.
    await showRow(page, 425);
    await expect(row("row-425").locator(".t")).toBeAttached();
    await admin("hold");
    // The reader 12 px into the placeholder at index 440, below row-440, which is 320 px high.
    await list.evaluate((host) => {
      host.scrollTop = 438 * 88;
    });
    await expect(row("row-440").locator(".t")).toBeAttached();
    await list.evaluate((host) => {
      const row = document.getElementById("row-440")!;
      const edge = host.getBoundingClientRect().top + host.clientTop;
      host.scrollTop += row.getBoundingClientRect().bottom - edge + 12;
    });
    await expect.poll(() => above(page, "row-440")).toBe(332);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.place))
      .toBeNull();
    seen.lookups.length = 0;

    // A pin has rows looked up in any case, and the rows beside the reader with it.
    await row("row-439").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
    // The row beside the reader gets lower as the refresh arrives, and rows before both go.
    await page.evaluate(() => {
      document.addEventListener(
        "turbo:before-morph-element",
        () => {
          const style = document.createElement("style");
          style.textContent = "#row-440 { height: 300px !important }";
          document.head.append(style);
        },
        { once: true },
      );
    });
    await admin("remove", { id: "row-7" });
    await admin("remove", { id: "row-8" });
    const next = await admin("state");
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });

    // Its top is where it was, so the row that follows is 32 px past the edge now.
    await expect(row("row-440")).toHaveAttribute("data-index", "437");
    await expect(row("row-440")).toHaveCSS("height", "300px");
    await expect.poll(() => above(page, "row-440")).toBe(332);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.place))
      .toBeNull();
    await admin("release");
    await expect(row("row-441").locator(".t")).toBeAttached();
    await expect.poll(() => above(page, "row-441")).toBe(32);
    await expect.poll(() => above(page, "row-440")).toBe(332);
    // One batch, for the pin: none of its own for the rows beside the reader.
    expect(seen.lookups).toHaveLength(1);
  });

  test("a row that is revealed, and not yet found, is found in the new order", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { admin, refresh, row, list } = fixture;
    await watchEvents(page);
    await admin("holdlookups");
    await page.evaluate(() => {
      const host = document.getElementById("list") as TurboVirtualListElement;
      window.morphLog = [];
      void (async () => {
        const found = await host.reveal("row-9000", { focus: true });
        window.morphLog.push(found?.id ?? "null");
      })();
    });
    await expect.poll(async () => (await admin("state")).heldLookups).toBe(1);
    await admin("move", { from: 8999, to: 5000 });
    const next = await admin("state");
    await refresh();
    await admin("releaselookups");
    await expect.poll(() => page.evaluate(() => window.morphLog)).toEqual(["row-9000"]);
    await expectPlace(page, "row-9000", 0);
    await expect(row("row-9000")).toHaveAttribute("data-index", "5000");
    await expect(row("row-9000")).toBeFocused();
    expect(await committed(list)).toMatchObject({ version: next.version });
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("a row that is revealed and gone from the new order resolves null, and the reader stays", async ({
    page,
  }) => {
    const fixture = await openList(page, cards);
    const { admin, refresh, list } = fixture;
    await goTo(page, "row-300", 15);
    await admin("holdlookups");
    await page.evaluate(() => {
      const host = document.getElementById("list") as TurboVirtualListElement;
      window.morphLog = [];
      void (async () => {
        const found = await host.reveal("row-9000", { focus: true });
        window.morphLog.push(found?.id ?? "null");
      })();
    });
    await expect.poll(async () => (await admin("state")).heldLookups).toBe(1);
    await admin("remove", { id: "row-9000" });
    await admin("remove", { id: "row-5" });
    const next = await admin("state");
    await refresh();
    await admin("releaselookups");
    await expect.poll(() => page.evaluate(() => window.morphLog)).toEqual(["null"]);
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expectPlace(page, "row-300", 15);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  });
});

test.describe("a morph that leaves the order as it is", () => {
  test("brings new content without a lookup, and keeps what was measured", async ({ page }) => {
    const seen = watch(page);
    const fixture = await openList(page, { ...cards, heightProfile: "variable" });
    const { admin, refresh, row, list } = fixture;
    await goTo(page, "row-500", 25);
    const height = () => page.locator("#rows").evaluate((rows) => rows.scrollHeight);
    const before = await height();
    await watchEvents(page);
    seen.lookups.length = 0;
    seen.pages.length = 0;

    await admin("bump", { id: "row-501" });
    const { count, version } = await admin("state");
    await refresh();
    await expect(row("row-501").locator(".t")).toHaveText("cards row-501 rev 1");
    await expectPlace(page, "row-500", 25);
    // Estimates in the place of what was measured would give the list another height.
    expect(await height()).toBe(before);
    expect(seen.lookups).toEqual([]);
    // The rows in view again, and nothing far from them.
    expect(seen.pages).toContain(500);
    expect(seen.pages.every((offset) => offset >= 480 && offset <= 520)).toBe(true);
    expect(await events(page)).toEqual([["refreshed", "list", { count, version }]]);
    expect(await committed(list)).toEqual({ count, version, attributes: [String(count), version] });
  });

  test("a page that arrives teaches rows without a refresh", async ({ page }) => {
    const fixture = await openList(page, { ...cards, heightProfile: "variable" });
    await watchEvents(page);
    await goTo(page, "row-500", 25);
    await goTo(page, "row-2000");
    expect(await events(page)).toEqual([]);
    await fixture.expectKeysMatchServer();
  });

  test("the marker of a rendered list survives, far from the rows that came", async ({ page }) => {
    const { admin, refresh, row } = await openList(page, cards);
    await goTo(page, "row-5000", 10);
    await admin("bump", { id: "row-5001" });
    await refresh();
    await expect(row("row-5001").locator(".t")).toHaveText("cards row-5001 rev 1");
    await expect(page.locator("#rows")).toHaveAttribute("data-turbo-virtual-rendered", "");
    await expectPlace(page, "row-5000", 10);
  });
});

test.describe("what the host states without a morph", () => {
  test("a script that sets count and version together proposes the order, without rows", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, { ...cards, turbo: false });
    const { admin, row, list } = fixture;
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    seen.pages.length = 0;
    await admin("move", { from: 299, to: 4000 });
    const { count, version } = await admin("state");
    await list.evaluate(
      (host, [count, version]) => {
        host.setAttribute("count", count);
        host.setAttribute("version", version);
        // Nothing of its own: only where the pages come from.
        host.setAttribute("offset", "40");
      },
      [String(count), version] as const,
    );
    await expect.poll(() => committed(list)).toMatchObject({ version });
    await expectPlace(page, "row-300", 15);
    await expect(row("row-300")).toHaveAttribute("data-index", "4000");
    // Where the reader is in the new order, and nothing where they were in the old one.
    expect(seen.pages).toContain(4000);
    expect(seen.pages.every((offset) => offset >= 3980 && offset <= 4020)).toBe(true);
    expect(await events(page)).toEqual([["refreshed", "list", { count, version }]]);
    await fixture.expectKeysMatchServer();
  });

  test("the offset alone, or where rows are looked up, proposes nothing", async ({ page }) => {
    const seen = watch(page);
    const { list } = await openList(page, cards);
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    seen.pages.length = 0;
    seen.lookups.length = 0;
    await list.evaluate((host) => {
      host.setAttribute("offset", "200");
      host.setAttribute("locate", "/locate?elsewhere");
      host.removeAttribute("locate");
    });
    await frames(page);
    expect(await events(page)).toEqual([]);
    expect(seen).toEqual({ pages: [], lookups: [] });
    await expectPlace(page, "row-300", 15);
  });
});

test.describe("a proposal that cannot be", () => {
  /** Opens at v7 with a draft in view, and answers what the list had then. */
  async function openWithDraft(page: Page) {
    const fixture = await openList(page, { ...cards, n: 100 });
    await goTo(page, "row-40", 10);
    const input = fixture.row("row-41").locator("input");
    await input.fill("kept");
    await watchEvents(page);
    const before = await committed(fixture.list);
    const editor = await fixture.row("row-41").elementHandle();
    const expectUntouched = async () => {
      await frames(page);
      expect(await committed(fixture.list)).toEqual(before);
      expect(await editor.evaluate((row) => row === document.getElementById("row-41"))).toBe(true);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("kept");
      await expectPlace(page, "row-40", 10);
    };
    return { ...fixture, before, expectUntouched };
  }

  /** The host as the fixture would send it now, for a morph of the test's own making. */
  const hostHtml = async (list: Fixture["list"]) => {
    const html = await (await list.page().request.get(list.page().url())).text();
    return /<turbo-virtual-list id="list"[\s\S]*?<\/turbo-virtual-list>/.exec(html)![0];
  };

  test("malformed metadata leaves the list, and the host says again what that is", async ({
    page,
  }) => {
    const { list, stream, expectUntouched } = await openWithDraft(page);
    const html = (await hostHtml(list))
      .replace(/ count="\d+"/, ' count="lots"')
      .replace('class="summary">', 'class="summary">changed: ');
    await stream("replace", "list", html, 'method="morph"');
    await expectUntouched();
    // What is around the list is as the server sent it.
    await expect(page.locator("#list .summary")).toContainText("changed: ");
    expect(await events(page)).toEqual([]);
  });

  test("a list too long to lay out leaves the list", async ({ page }) => {
    const { list, stream, expectUntouched } = await openWithDraft(page);
    const html = (await hostHtml(list))
      .replace(/ count="\d+"/, ' count="1000001"')
      .replace(/ version="[^"]*"/, ' version="v-long"');
    await stream("replace", "list", html, 'method="morph"');
    await expectUntouched();
    expect(await events(page)).toEqual([]);
  });

  test("rows elsewhere than they are under the same version make the list stale", async ({
    page,
  }) => {
    const { list, stream, expectUntouched } = await openWithDraft(page);
    // The slice claims to start one row later than it does.
    const html = (await hostHtml(list)).replace(/ offset="\d+"/, ' offset="1"');
    await stream("replace", "list", html, 'method="morph"');
    await expectUntouched();
    expect(await events(page)).toEqual([["stale", "list", { reason: "rows" }]]);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  });

  test("another count under the same version makes the list stale", async ({ page }) => {
    const { list, stream, expectUntouched } = await openWithDraft(page);
    const html = (await hostHtml(list)).replace(/ count="\d+"/, ' count="101"');
    await stream("replace", "list", html, 'method="morph"');
    await expectUntouched();
    expect(await events(page)).toEqual([["stale", "list", { reason: "rows" }]]);
  });

  test("a lookup that answers for another order than the host states makes the list stale", async ({
    page,
  }) => {
    const { list, stream, expectUntouched } = await openWithDraft(page);
    // The server knows nothing of this version, and answers for its own.
    const html = (await hostHtml(list)).replace(/ version="[^"]*"/, ' version="v-other"');
    await stream("replace", "list", html, 'method="morph"');
    await expect.poll(() => eventNames(page)).toEqual(["stale"]);
    await expectUntouched();
    expect(await events(page)).toEqual([["stale", "list", { reason: "version" }]]);
  });
});

// The first lookup belongs to the pending reveal. The frame's own lookup confirms that its
// row is gone from the new order. A pin keeps that second lookup necessary also after the
// other list has taken the scroller. The page and the lookup of the old order are let
// through only after the commit, so that anything they still write shows.
for (const scenario of ["local", "fixed", "flow"] as const) {
  const takeover = scenario !== "local";
  const flow = scenario === "flow";
  const title = takeover
    ? `a completed second reveal keeps its position and focus during a Frame commit (${scenario})`
    : "an indexed Place survives a failed reveal and a Frame reorder";

  test(title, async ({ page }) => {
    const { list, row, admin, refresh } = await openList(page, {
      mode: "frame",
      scroller: "shared",
      twin: true,
      locate: true,
      n: 10_003,
      inline: 20,
      pageSize: 20,
      heightProfile: "uniform",
    });
    const scroller = page.locator("#scroller");
    const top = list.locator('[data-turbo-virtual-placeholder][data-index="440"]');
    const initial = await list.evaluate((host: TurboVirtualListElement) => host.version);
    const sizing = flow ? "" : "#list { height: 881000px }";
    await page.addStyleTag({ content: `${sizing} #row-440 { height: 320px !important }` });
    const control = await list.evaluateHandle((host: TurboVirtualListElement) => {
      function gate() {
        let open!: () => void;
        const wait = new Promise<void>((resolve) => {
          open = resolve;
        });
        return { wait, open };
      }
      const above = gate();
      const oldPage = gate();
      const original = gate();
      const preservation = gate();
      let claimed = false;
      const http = host.source!;
      const log = {
        held: false,
        count: 0,
        calls: [] as string[][],
        events: [] as string[],
        reveal: "pending",
        version: "",
        positions: {} as Record<string, number>,
      };
      for (const name of ["refreshed", "stale", "error", "locate-error"]) {
        host.addEventListener(`turbo-virtual:${name}`, () => log.events.push(name));
      }
      host.source = {
        async load(request) {
          if (request.offset === 440 && !claimed) {
            claimed = true;
            const page = await http.load({ ...request, signal: new AbortController().signal });
            log.held = true;
            await oldPage.wait;
            return page;
          }
          if (request.offset === 420) await above.wait;
          return http.load(request);
        },
        async locate({ keys }) {
          log.calls.push([...keys]);
          if (log.calls.length === 1) {
            await original.wait;
            throw new Error("retired reveal lookup failed");
          }
          await preservation.wait;
          return {
            count: log.count,
            version: log.version,
            positions: keys.map((key): RowLocation => {
              const index = log.positions[key];
              return index === undefined ? { key, missing: true } : { key, index };
            }),
          };
        },
      };
      return { above, oldPage, original, preservation, log };
    });
    const log = () => control.evaluate((c) => c.log);
    await scroller.evaluate((s) => {
      const start = document.getElementById("rows")!.getBoundingClientRect().top;
      s.scrollTop += start - s.getBoundingClientRect().top - s.clientTop + 440 * 88 + 12;
    });
    const offset = () =>
      top.evaluate((r) => {
        const s = document.getElementById("scroller")!;
        return Math.round(
          s.getBoundingClientRect().top + s.clientTop - r.getBoundingClientRect().top,
        );
      });
    await expect.poll(async () => (await log()).held).toBe(true);
    await expect.poll(offset).toBe(12);
    const estimated = await scroller.evaluate((s) => s.scrollTop);
    await control.evaluate((c) => c.above.open());
    await expect(row("row-440")).toHaveCSS("height", "320px");
    await expect.poll(offset).toBe(12);
    expect(
      Math.abs((await scroller.evaluate((s) => s.scrollTop)) - estimated - 232),
    ).toBeLessThanOrEqual(1);
    await expect.poll(() => list.evaluate((h: TurboVirtualListElement) => h.place)).toBeNull();
    // A pin keeps the preservation batch necessary even after takeover.
    const pinned = await row("row-440").evaluateHandle((r) => {
      r.setAttribute("data-turbo-virtual-pin", "");
      return r;
    });
    const focusBefore = await page.evaluateHandle(() => document.activeElement);
    await control.evaluate((c) => {
      const host = document.getElementById("list") as TurboVirtualListElement;
      void (async () => {
        const r = await host.reveal("row-9000", { focus: true });
        c.log.reveal = r?.id ?? "null";
      })();
    });
    await expect.poll(async () => (await log()).calls[0]).toEqual(["row-9000"]);
    if (!takeover) {
      await admin("remove", { id: "row-100" });
      await admin("append");
    }
    await admin("remove", { id: "row-441" });
    await admin("remove", { id: "row-9000" });
    await admin("append");
    if (flow) await admin("append");
    const next = await admin("append");
    expect(next.count).toBe(flow ? 10_004 : 10_003);
    expect(next.keys[takeover ? 440 : 439]).toBe("row-442");
    expect(next.version).not.toBe(initial);
    await refresh(1, "frame");
    await expect
      .poll(async () => (await log()).calls[1])
      .toEqual(expect.arrayContaining(["row-440", "row-9000"]));
    expect((await log()).reveal).toBe("pending");
    expect(await list.evaluate((h: TurboVirtualListElement) => h.version)).toBe(initial);
    await expect.poll(offset).toBe(12);

    if (takeover) {
      const winner = await page
        .locator("#list-2")
        .evaluate(
          async (h: TurboVirtualListElement) =>
            (await h.reveal("t-row-481", { align: "start", focus: true }))?.id,
        );
      expect(winner).toBe("t-row-481");
      await expect(row("t-row-481")).toBeFocused();
      await expect.poll(async () => (await log()).reveal).toBe("null");
    }
    const geometry = () =>
      scroller.evaluate((s) => ({
        scroll: s.scrollTop,
        origin:
          document.getElementById("list-2")!.getBoundingClientRect().top -
          s.getBoundingClientRect().top -
          s.clientTop +
          s.scrollTop,
      }));
    if (takeover) await expectPlace(page, "t-row-481", 0, "list-2");
    const before = await geometry();
    const keys = (await log()).calls[1]!;
    const positions: Record<string, number> = {};
    for (const key of keys) {
      const index = next.keys.indexOf(key);
      if (index >= 0) positions[key] = index;
    }
    await control.evaluate(
      (c, answer) => {
        Object.assign(c.log, answer);
        c.preservation.open();
      },
      { count: next.count, version: next.version, positions },
    );
    await expect
      .poll(() => list.evaluate((h: TurboVirtualListElement) => h.version))
      .toBe(next.version);
    await expect.poll(async () => (await log()).reveal).toBe("null");
    await control.evaluate(async (c) => {
      c.oldPage.open();
      c.original.open();
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    });
    expect((await log()).events).toEqual(["refreshed"]);
    expect(await pinned.evaluate((r) => r === document.getElementById("row-440"))).toBe(true);
    await pinned.dispose();
    if (takeover) {
      const after = await geometry();
      const shift = after.origin - before.origin;
      expect(Math.abs(shift - (flow ? 88 : 0))).toBeLessThanOrEqual(1);
      expect(Math.abs(after.scroll - before.scroll - shift)).toBeLessThanOrEqual(1);
      await expect(row("t-row-481")).toBeFocused();
      await expectPlace(page, "t-row-481", 0, "list-2");
    } else {
      await expect(row("row-440")).toHaveAttribute("data-index", "438");
      await expect(row("row-442")).toHaveAttribute("data-index", "439");
      await expect
        .poll(() =>
          row("row-440").evaluate((r) => {
            const s = document.getElementById("scroller")!;
            return Math.round(
              s.getBoundingClientRect().top + s.clientTop - r.getBoundingClientRect().top,
            );
          }),
        )
        .toBe(332);
      await expectPlace(page, "row-442", 12);
      await expect
        .poll(() =>
          row("row-442").evaluate((r) => {
            const s = document.getElementById("scroller")!;
            return Math.round(
              s.getBoundingClientRect().top + s.clientTop - r.getBoundingClientRect().top,
            );
          }),
        )
        .toBe(12);
      await expect(row("row-9000")).not.toBeAttached();
      expect(await focusBefore.evaluate((node) => node === document.activeElement)).toBe(true);
    }
    await focusBefore.dispose();
  });
}

test.describe("while the new order waits for its rows to be found", () => {
  /**
   * Opens with a draft pinned far from the reader, and a source whose lookups wait until
   * the test lets them through. Answers come from the fixture, as it is by then.
   */
  async function openHeld(page: Page) {
    const fixture = await openList(page, cards);
    const { list, row } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    const control = await list.evaluateHandle((host: TurboVirtualListElement) => {
      const http = host.source!;
      const state = {
        lookups: [] as string[][],
        loads: [] as number[],
        /** Pages asked for and not yet answered. */
        pending: 0,
        open: [] as Array<() => void>,
      };
      const source: PageSource = {
        async load(request) {
          state.loads.push(request.offset);
          state.pending++;
          try {
            return await http.load(request);
          } finally {
            state.pending--;
          }
        },
        async locate(request) {
          state.lookups.push([...request.keys]);
          await new Promise<void>((resolve) => state.open.push(resolve));
          return http.locate!(request);
        },
      };
      host.source = source;
      return { state, source, http };
    });
    // Another source has every page in view asked for again: answered before the server changes.
    await expect.poll(() => control.evaluate(({ state }) => state.pending)).toBe(0);
    await frames(page);
    const lookups = () => control.evaluate(({ state }) => state.lookups);
    const letThrough = () =>
      control.evaluate(({ state }) => state.open.splice(0).forEach((open) => open()));
    return { ...fixture, control, lookups, letThrough };
  }

  test("the list stays as it is, asks its source for nothing of the old order, and reports nothing", async ({
    page,
  }) => {
    const { admin, refresh, list, control, lookups, letThrough } = await openHeld(page);
    const before = await committed(list);
    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    await control.evaluate(({ state }) => state.loads.splice(0));

    // The host says what is to come, the list what it has.
    expect(await committed(list)).toEqual({
      count: before.count,
      version: before.version,
      attributes: [String(next.count), next.version],
    });
    await expectPlace(page, "row-300", 15);
    // Scrolled meanwhile: placeholders, and no page that would tell of another version.
    await list.evaluate((host) => {
      host.scrollTop += 3000;
    });
    await frames(page, 5);
    expect(await control.evaluate(({ state }) => state.loads)).toEqual([]);
    expect(await events(page)).toEqual([]);

    await letThrough();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect(page.locator("#row-9000 input")).toHaveValue("unsent");
    await expect(page.locator("#row-9000")).toHaveAttribute("data-index", "4000");
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("the same order again shares the lookup that is under way", async ({ page }) => {
    const { admin, refresh, list, lookups, letThrough } = await openHeld(page);
    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    await admin("bump", { id: "row-3" });
    await refresh();
    await frames(page, 5);
    expect(await lookups()).toHaveLength(1);
    await letThrough();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    expect(await eventNames(page)).toEqual(["refreshed"]);
    // The rows of the later response are the ones that count.
    await goTo(page, "row-3");
    await expect(page.locator("#row-3 .t")).toHaveText("cards row-3 rev 1");
  });

  test("a newer order takes over, and the answer for the older one counts for nothing", async ({
    page,
  }) => {
    const { admin, refresh, list, lookups, letThrough } = await openHeld(page);
    await admin("move", { from: 8999, to: 4000 });
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    await admin("move", { from: 4000, to: 6000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(lookups).toHaveLength(2);
    await letThrough();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect(page.locator("#row-9000")).toHaveAttribute("data-index", "6000");
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
  });

  test("a row that is revealed meanwhile is looked up as well, before the order is taken over", async ({
    page,
  }) => {
    const { admin, refresh, list, row, lookups, letThrough } = await openHeld(page);
    await admin("move", { from: 8999, to: 4000 });
    await admin("move", { from: 7000, to: 20 });
    const next = await admin("state");
    expect(next.keys.indexOf("row-7000")).toBe(20);
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    // Asked for once the first batch is out: nobody has asked where it goes.
    await page.evaluate(() => {
      const host = document.getElementById("list") as TurboVirtualListElement;
      window.morphLog = [];
      void (async () => {
        const found = await host.reveal("row-7000");
        window.morphLog.push(found?.id ?? "null");
      })();
    });
    await letThrough();
    await expect.poll(lookups).toHaveLength(2);
    expect((await lookups())[1]).toEqual(["row-7000"]);
    expect((await committed(list)).version).not.toBe(next.version);
    await letThrough();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect.poll(() => page.evaluate(() => window.morphLog)).toEqual(["row-7000"]);
    await expect(row("row-7000")).toHaveAttribute(
      "data-index",
      String(next.keys.indexOf("row-7000")),
    );
    await expectPlace(page, "row-7000", 0);
    expect(await lookups()).toHaveLength(2);
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("another source is asked anew, and the answer of the one that is gone counts for nothing", async ({
    page,
  }) => {
    const { admin, refresh, list, control, lookups, letThrough } = await openHeld(page);
    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    // The list's own source again, which answers at once.
    await list.evaluate((host: TurboVirtualListElement) => {
      host.source = null;
    });
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await letThrough();
    await frames(page, 5);
    await expect(page.locator("#row-9000")).toHaveAttribute("data-index", "4000");
    expect(await events(page)).toEqual([
      ["refreshed", "list", { count: next.count, version: next.version }],
    ]);
    expect(await control.evaluate(({ state }) => state.lookups)).toHaveLength(1);
  });

  test("a list that is taken out meanwhile ends there", async ({ page }) => {
    const { admin, refresh, list, lookups, letThrough } = await openHeld(page);
    await admin("move", { from: 8999, to: 4000 });
    await refresh();
    await expect.poll(lookups).toHaveLength(1);
    const host = await list.elementHandle();
    await list.evaluate((element) => element.remove());
    await letThrough();
    await frames(page, 5);
    expect(await events(page)).toEqual([]);
    expect(await host.evaluate((element: TurboVirtualListElement) => element.count)).toBe(0);
  });
});

test.describe("requests of the old order are given up once the new one is in place", () => {
  test("a listener for that finds the new list in place", async ({ page }) => {
    const fixture = await openList(page, cards);
    const { list, admin, refresh } = fixture;
    await watchEvents(page);
    await admin("hold");
    // The page in view is under way again, with the reader where the list opens: nothing
    // has to be found before the new order can be taken over.
    await list.evaluate((host: TurboVirtualListElement) => {
      window.morphLog = [];
      const http = host.source!;
      host.source = {
        load(request) {
          request.signal.addEventListener("abort", () => {
            const rows = host.querySelector<HTMLElement>("[data-turbo-virtual-list]")!;
            window.morphLog.push(
              `aborted ${request.offset}: count ${host.count}, version ${host.version}, ` +
                `attribute ${host.getAttribute("version")}, rows ${rows.children.length}`,
            );
            // What a listener starts is not given up with the rest.
            host.invalidate("row-1");
          });
          return http.load(request);
        },
        locate: (request) => http.locate!(request),
      };
    });
    await expect.poll(async () => (await admin("state")).held).toBe(1);
    await admin("remove", { id: "row-9" });
    const next = await admin("state");
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    const log = await page.evaluate(() => window.morphLog);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(
      `aborted 0: count ${next.count}, version ${next.version}, attribute ${next.version}`,
    );
    // The request that the listener caused is under way, for the new order.
    await expect.poll(async () => (await admin("state")).held).toBe(2);
    await admin("release");
    expect(await eventNames(page)).toEqual(["refreshed"]);
    await fixture.expectKeysMatchServer();
    expect(await page.evaluate(() => window.morphLog)).toHaveLength(1);
  });

  for (const [what, act] of [
    [
      "sets another source",
      "host.source = { load: (r) => window.http.load(r), locate: (r) => window.http.locate(r) };",
    ],
    ["takes the list out", "host.remove();"],
    [
      "reveals a row in the other list",
      "void document.getElementById('list-2').reveal('t-row-250');",
    ],
  ] as const) {
    test(`a listener that ${what} leaves a list that is whole`, async ({ page }) => {
      const fixture = await openList(page, { ...cards, scroller: "shared", twin: true });
      const { list, admin, refresh } = fixture;
      await goTo(page, "row-300", 15);
      await watchEvents(page);
      await admin("hold");
      const host = await list.elementHandle();
      await list.evaluate((host: TurboVirtualListElement, act) => {
        const http = host.source!;
        Object.assign(window, { http });
        let done = false;
        // oxlint-disable-next-line no-implied-eval, typescript/no-implied-eval -- what the listener does is the test's to say
        const run = new Function("host", act) as (host: TurboVirtualListElement) => void;
        host.source = {
          load(request) {
            request.signal.addEventListener("abort", () => {
              // Not for the requests that setting the source and scrolling give up: only
              // for the one that the new order retires.
              if (done || !window.listens) return;
              done = true;
              window.listened = true;
              run(host);
            });
            return http.load(request);
          },
          locate: (request) => http.locate!(request),
        };
        const scroller = document.getElementById("scroller")!;
        scroller.scrollTop += 2000;
      }, act);
      await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
      await admin("remove", { id: "row-9" });
      const next = await admin("state");
      await page.evaluate(() => {
        window.listens = true;
      });
      await refresh();
      await expect.poll(() => page.evaluate(() => window.listened)).toBe(true);
      await admin("release");
      if (what === "takes the list out") {
        await frames(page, 5);
        expect(await host.evaluate((element: TurboVirtualListElement) => element.count)).toBe(0);
        const own = (await events(page)).filter(([, host]) => host === "list");
        expect(own.map(([name]) => name)).toEqual([]);
        return;
      }
      await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
      // The other list is morphed as well, and says so for itself.
      const own = (await events(page)).filter(([, host]) => host === "list");
      expect(own.map(([name]) => name)).toEqual(["refreshed"]);
      if (what === "reveals a row in the other list") {
        // The other list has the scroller, and this one does not take it back.
        await expectPlace(page, "t-row-250", 0, "list-2");
      }
      // Every row that is mounted is of the new order, with its content.
      await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
      await fixture.expectKeysMatchServer();
    });
  }
});

test.describe("where rows are looked up, when a morph changes that too", () => {
  test("the batch goes to where the host says in the end, for the order it states then", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, { ...cards, mode: "frame" });
    const { admin, refresh, row, list } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    seen.lookups.length = 0;

    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    // The frame's response names another place to look rows up, with another count and version.
    await page.route("**/frame?**", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        / locate(="[^"]*")?/,
        (_all: string) =>
          ` locate="/locate?${new URL(route.request().url()).searchParams.toString().replace(/&/g, "&amp;")}"`,
      );
      await route.fulfill({ response, body });
    });
    await refresh();
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect(row("row-9000")).toHaveAttribute("data-index", "4000");
    await expect(row("row-9000").locator("input")).toHaveValue("unsent");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/locate"]);
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });

  test("an answer from where the batch began counts, though the host names another place since", async ({
    page,
  }) => {
    const seen = watch(page);
    const fixture = await openList(page, cards);
    const { admin, refresh, row, list } = fixture;
    await goTo(page, "row-9000");
    await row("row-9000").locator("input").fill("unsent");
    await goTo(page, "row-300", 15);
    await watchEvents(page);
    seen.lookups.length = 0;
    await admin("holdlookups");
    await admin("move", { from: 8999, to: 4000 });
    const next = await admin("state");
    await refresh();
    await expect.poll(() => seen.lookups.length).toBe(1);
    await list.evaluate((host) => host.setAttribute("locate", "/nowhere"));
    await frames(page);
    await admin("releaselookups");
    await expect.poll(() => committed(list)).toMatchObject({ version: next.version });
    await expect(row("row-9000")).toHaveAttribute("data-index", "4000");
    expect(seen.lookups.map((url) => url.pathname)).toEqual(["/rows"]);
    expect(await eventNames(page)).toEqual(["refreshed"]);
  });
});

test("no refresh is reported for a list that opens, scrolls or reveals", async ({ page }) => {
  await page.addInitScript(() => {
    window.morphEvents = [];
    document.addEventListener("turbo-virtual:refreshed", (event) => {
      window.morphEvents.push(["refreshed", (event.target as Element).id, null]);
    });
  });
  const { list } = await openList(page, cards);
  await goTo(page, "row-9000");
  await list.evaluate((host) => {
    host.scrollTop -= 5000;
  });
  await frames(page, 5);
  expect(await events(page)).toEqual([]);
  expect(await place(page)).not.toBeNull();
});

import { expect, type Page, test } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/index.ts";
import { type Fixture, type ListOptions, openList, place } from "./helpers.ts";

/** Without lookup: what the list knows of its rows, it knows from the pages it has had. */
const cards: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform" };

const scrollTo = (list: Fixture["list"], index: number) =>
  list.evaluate((host, top) => {
    host.scrollTop = top;
  }, index * 88);

const frames = (page: Page, count = 5) =>
  page.evaluate(async (count) => {
    for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
  }, count);

/** A pinned draft in row-9001, and the reader back at row-451. */
async function openWithDraft(page: Page, options: ListOptions = {}) {
  const fixture = await openList(page, { ...cards, ...options });
  const { list, row } = fixture;
  await scrollTo(list, 9000);
  const input = row("row-9001").locator("input");
  await input.fill("unsent draft");
  await input.evaluate((element: HTMLInputElement) => element.setSelectionRange(2, 6));
  await row("row-9001").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  await scrollTo(list, 450);
  await expect(row("row-451").locator(".t")).toBeAttached();
  await frames(page);
  return { ...fixture, input };
}

test("moving a live host keeps its editor", async ({ page }) => {
  const fixture = await openWithDraft(page);
  const { admin, list, row, input } = fixture;
  const draft = await input.elementHandle();
  const before = await place(page);
  await admin("bump", { id: "row-452" });
  await admin("hold");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const first = await list.evaluate(async (host: TurboVirtualListElement) => {
    const top = host.scrollTop;
    host.parentElement!.append(host);
    // Where a browser forgets how far an element was scrolled, the page puts it back.
    host.scrollTop = top;
    await new Promise(requestAnimationFrame);
    const editor = document.getElementById("row-9001");
    const beside = document.getElementById("row-452");
    return {
      editor: editor?.getAttribute("data-index") ?? null,
      beside: beside?.getAttribute("data-index") ?? null,
      text: beside?.querySelector(".t")?.textContent ?? null,
    };
  });
  // At the first render: the rows that stayed, where they were, as they were.
  expect(first).toEqual({ editor: "9000", beside: "451", text: "cards row-452 rev 0" });
  expect(await input.evaluate((element, old) => element === old, draft)).toBe(true);
  expect(await place(page)).toEqual(before);

  await admin("release");
  // What stayed is asked for again, and the draft is left as it is.
  await expect(row("row-452").locator(".t")).toHaveText("cards row-452 rev 1");
  expect(
    await input.evaluate(
      (element: HTMLInputElement, old) =>
        element === old &&
        element.value === "unsent draft" &&
        element.selectionStart === 2 &&
        element.selectionEnd === 6,
      draft,
    ),
  ).toBe(true);
  // Far from the reader, and still held by its Pin.
  await scrollTo(list, 3000);
  await expect(row("row-3001").locator(".t")).toBeAttached();
  await expect(input).toHaveValue("unsent draft");
  await fixture.expectKeysMatchServer();
  expect(errors).toEqual([]);
});

/** Takes the host out, states another count and version on it, and puts it back. */
const comeBackWith = (list: Fixture["list"], count: number, version: string) =>
  list.evaluate(
    (host: TurboVirtualListElement, [count, version]) => {
      const parent = host.parentElement!;
      const top = host.scrollTop;
      host.remove();
      // As a page does that has kept the element and knows the list to have changed.
      host.setAttribute("count", count);
      host.setAttribute("version", version);
      parent.append(host);
      host.scrollTop = top;
    },
    [String(count), version] as const,
  );

const isSameDraft = (input: Fixture["list"], draft: unknown) =>
  input.evaluate(
    (element, old) => element === old && element.isConnected && (element as HTMLInputElement).value,
    draft,
  );

test.describe("a host that comes back to another order", () => {
  test("takes it over as a refresh, once it knows where the draft's row is", async ({ page }) => {
    const fixture = await openWithDraft(page, { locate: true });
    const { admin, list, row, input } = fixture;
    const draft = await input.elementHandle();
    await admin("move", { from: 100, to: 9500 });
    const next = await admin("state");
    await admin("holdlookups");
    await comeBackWith(list, next.count, next.version);
    await expect.poll(async () => (await admin("state")).heldLookups).toBeGreaterThan(0);
    // Until then the list is as it was, with the draft in it.
    expect(await list.evaluate((host: TurboVirtualListElement) => host.version)).not.toBe(
      next.version,
    );
    expect(await isSameDraft(input, draft)).toBe("unsent draft");
    await admin("releaselookups");
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.version))
      .toBe(next.version);
    expect(await isSameDraft(input, draft)).toBe("unsent draft");
    await expect(row("row-9001")).toHaveAttribute(
      "data-index",
      String(next.keys.indexOf("row-9001")),
    );
    await fixture.expectKeysMatchServer();
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);
  });

  test("waits with it, without lookup, for as long as the draft is pinned", async ({ page }) => {
    const fixture = await openWithDraft(page);
    const { admin, list, row, input } = fixture;
    const draft = await input.elementHandle();
    const before = await list.evaluate((host: TurboVirtualListElement) => host.version);
    await admin("move", { from: 100, to: 9500 });
    const next = await admin("state");
    await comeBackWith(list, next.count, next.version);
    await frames(page, 10);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.version)).toBe(before);
    expect(await isSameDraft(input, draft)).toBe("unsent draft");
    await row("row-9001").evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.version))
      .toBe(next.version);
    await scrollTo(list, 450);
    await expect(row("row-452")).toHaveAttribute("data-index", "450");
    await fixture.expectKeysMatchServer();
  });

  test("does not take another count under the same version for an order", async ({ page }) => {
    const fixture = await openWithDraft(page);
    const { list, input } = fixture;
    const draft = await input.elementHandle();
    const before = await list.evaluate((host: TurboVirtualListElement) => ({
      count: host.count,
      version: host.version!,
    }));
    await comeBackWith(list, before.count + 1, before.version);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale))
      .toBe(true);
    expect(
      await list.evaluate((host: TurboVirtualListElement) => ({
        count: host.count,
        version: host.version,
        stated: host.getAttribute("count"),
      })),
    ).toEqual({ ...before, stated: String(before.count) });
    expect(await isSameDraft(input, draft)).toBe("unsent draft");
  });
});

test("a host that was out of date when it left is so when it comes back, with its draft", async ({
  page,
}) => {
  const fixture = await openWithDraft(page);
  const { admin, list, input } = fixture;
  const draft = await input.elementHandle();
  await admin("move", { from: 100, to: 9500 });
  await scrollTo(list, 2000);
  await expect.poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  await list.evaluate((host) => {
    const top = host.scrollTop;
    host.parentElement!.append(host);
    host.scrollTop = top;
  });
  await frames(page, 10);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  expect(await isSameDraft(input, draft)).toBe("unsent draft");
});

test.describe("a host that is out of date and is moved", () => {
  /** Makes the list stale for its version, and counts how often it says so from then on. */
  async function openStale(page: Page) {
    const fixture = await openList(page, cards);
    const { admin, list } = fixture;
    await list.evaluate((host) => {
      Object.assign(window, { staleEvents: 0 });
      host.addEventListener("turbo-virtual:stale", () => {
        (window as unknown as { staleEvents: number }).staleEvents++;
      });
    });
    await admin("move", { from: 100, to: 9500 });
    await scrollTo(list, 2000);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale))
      .toBe(true);
    return fixture;
  }
  const told = (page: Page) =>
    page.evaluate(() => (window as unknown as { staleEvents: number }).staleEvents);

  test("is out of date as soon as it is back, and does not say so again", async ({ page }) => {
    const { list } = await openStale(page);
    const atOnce = await list.evaluate((host: TurboVirtualListElement) => {
      host.parentElement!.append(host);
      const once = host.stale;
      // And once more before anything else runs.
      host.parentElement!.append(host);
      return [once, host.stale];
    });
    expect(atOnce).toEqual([true, true]);
    await frames(page, 10);
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
    expect(await told(page)).toBe(1);
  });

  test("takes the order that it states as it comes back, without a word of the old one", async ({
    page,
  }) => {
    const { admin, list } = await openStale(page);
    const { version } = await admin("state");
    await list.evaluate((host: TurboVirtualListElement, version) => {
      const parent = host.parentElement!;
      host.remove();
      host.setAttribute("version", version);
      parent.append(host);
    }, version);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => [host.version, host.stale]))
      .toEqual([version, false]);
    expect(await told(page)).toBe(1);
  });
});

test("a host that comes back stating what cannot be a list is as it was when it left", async ({
  page,
}) => {
  const fixture = await openWithDraft(page);
  const { list, input } = fixture;
  const draft = await input.elementHandle();
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const result = await list.evaluate(async (host: TurboVirtualListElement) => {
    const before = [host.count, host.version];
    const parent = host.parentElement!;
    const top = host.scrollTop;
    host.remove();
    // More rows than a list can be laid out with.
    host.setAttribute("count", "100000001");
    parent.append(host);
    host.scrollTop = top;
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    const after = [host.count, host.version];
    return { same: String(before) === String(after), states: host.getAttribute("count") };
  });
  expect(result).toEqual({ same: true, states: "10003" });
  expect(await isSameDraft(input, draft)).toBe("unsent draft");
  expect(errors).toHaveLength(1);
});

test("a copy of the host knows nothing of where the rows of the original were", async ({
  page,
}) => {
  const fixture = await openWithDraft(page);
  const { list, row } = fixture;
  const requests: number[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/rows") requests.push(Number(url.searchParams.get("offset")));
  });
  await list.evaluate((host) => host.replaceWith(host.cloneNode(true)));
  // As a snapshot of the page is: the rows are asked for by where the reader is.
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  expect(requests).toContain(0);
  await scrollTo(list, 450);
  await expect(row("row-452")).toHaveAttribute("data-index", "451");
  await fixture.expectKeysMatchServer();
  expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);
});

test.describe("a copy of the host with a pinned row", () => {
  /** Puts a copy in the place of the host, as a snapshot of the page does. */
  const copy = (list: Fixture["list"]) =>
    list.evaluate((host) => host.replaceWith(host.cloneNode(true)));

  /** Whether the draft's row is in the list, shown, and what is typed in it. */
  const draftRow = (page: Page, id: string) =>
    page.evaluate((id) => {
      const row = document.getElementById(id);
      if (!row) return null;
      return {
        shown: row.getClientRects().length > 0,
        index: row.getAttribute("data-index"),
        value: row.querySelector("input")!.value,
      };
    }, id);

  test("keeps a row of the page it opens with, and shows it once that page says where it is", async ({
    page,
  }) => {
    const { admin, list, row } = await openList(page, cards);
    await row("row-2").locator("input").fill("unsent draft");
    await row("row-2").evaluate((element) => {
      element.setAttribute("data-turbo-virtual-pin", "");
      // The page's own, which is not the list's to lose.
      (element as HTMLElement).style.display = "grid";
    });
    await admin("hold");
    await copy(list);
    // And a copy of that copy, as a snapshot that is taken while the row still waits.
    await copy(list);
    await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
    await frames(page);
    // There, and out of the way: nobody knows yet that it is the second row.
    expect(await draftRow(page, "row-2")).toEqual({
      shown: false,
      index: null,
      value: "unsent draft",
    });
    const kept = await row("row-2").elementHandle();
    // Nothing else of the copy is taken for a row of the list until its page has come.
    await expect(page.locator("#rows > [id]:not([data-turbo-virtual-unplaced])")).toHaveCount(0);

    await admin("release");
    await expect(row("row-2")).toHaveAttribute("data-index", "1");
    expect(await draftRow(page, "row-2")).toEqual({
      shown: true,
      index: "1",
      value: "unsent draft",
    });
    expect(await row("row-2").evaluate((element, old) => element === old, kept)).toBe(true);
    await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
    await expect(row("row-2")).toHaveAttribute("style", /display: grid;/);
    await expect(row("row-2")).not.toHaveAttribute("data-turbo-virtual-unplaced");
  });

  for (const { name, pin } of [
    { name: "its attribute", pin: null },
    { name: "a selector of the host's", pin: ".editing" },
  ]) {
    test(`shows a row pinned by ${name} for good, also in a copy of a copy`, async ({ page }) => {
      const { admin, list, row } = await openWithDraft(page, { locate: true });
      const held = row("row-9001");
      await held.evaluate((element: HTMLElement) => {
        // The page's own, in the strongest form that there is.
        element.style.setProperty("display", "grid", "important");
      });
      if (pin !== null) {
        // The row first, so that it is pinned throughout.
        await held.evaluate((element) => element.classList.add("editing"));
        await list.evaluate((host, pin) => host.setAttribute("pin", pin), pin);
        await frames(page);
        await held.evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
        await frames(page);
      }
      await admin("hold");
      await admin("holdlookups");
      await copy(list);
      // Of a list that has the row hidden, as nobody knows yet where it goes.
      expect(await draftRow(page, "row-9001")).toMatchObject({ shown: false });
      await copy(list);
      await frames(page);
      expect(await draftRow(page, "row-9001")).toEqual({
        shown: false,
        index: null,
        value: "unsent draft",
      });
      const before = await held.elementHandle();

      // Found before any page has come: all there is of the row is what the copy had.
      await admin("releaselookups");
      await expect(held).toHaveAttribute("data-index", "9000");
      await frames(page);
      const placed = { shown: true, index: "9000", value: "unsent draft" };
      expect(await draftRow(page, "row-9001")).toEqual(placed);
      expect(await held.evaluate((element, old) => element === old, before)).toBe(true);

      // Let go of and come back to, it is built from what was kept of it.
      await held.evaluate((element) => {
        element.classList.remove("editing");
        element.removeAttribute("data-turbo-virtual-pin");
      });
      await expect(held).toHaveCount(0);
      await scrollTo(list, 9000);
      await expect(held).toHaveAttribute("data-index", "9000");
      await frames(page);
      expect(await draftRow(page, "row-9001")).toMatchObject({ shown: true, index: "9000" });
      await expect(held).not.toHaveAttribute("data-turbo-virtual-unplaced");
      expect(
        await held.evaluate((element: HTMLElement) => [
          element.style.getPropertyValue("display"),
          element.style.getPropertyPriority("display"),
        ]),
      ).toEqual(["grid", "important"]);
      await admin("release");
    });
  }

  test("asks where a row far from the reader is, and keeps it there", async ({ page }) => {
    const { list, row } = await openWithDraft(page, { locate: true });
    const lookups: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.searchParams.has("locate")) lookups.push(url.searchParams.getAll("locate").join());
    });
    await copy(list);
    await expect(row("row-9001")).toHaveAttribute("data-index", "9000");
    expect(lookups).toEqual(["row-9001"]);
    expect(await draftRow(page, "row-9001")).toMatchObject({ value: "unsent draft" });
    // Where the reader is, the pages are asked for as for any list.
    await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
    expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);
  });

  test("without lookup, keeps it until the reader comes to its page", async ({ page }) => {
    const { list, row } = await openWithDraft(page);
    await copy(list);
    await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
    await frames(page);
    expect(await draftRow(page, "row-9001")).toEqual({
      shown: false,
      index: null,
      value: "unsent draft",
    });
    const kept = await row("row-9001").elementHandle();
    await scrollTo(list, 9000);
    await expect(row("row-9001")).toHaveAttribute("data-index", "9000");
    expect(await draftRow(page, "row-9001")).toMatchObject({ shown: true, value: "unsent draft" });
    expect(await row("row-9001").evaluate((element, old) => element === old, kept)).toBe(true);
  });

  test("a lookup that fails is made once more, told of once, and asked again by retry()", async ({
    page,
  }) => {
    const { admin, list, row } = await openWithDraft(page, { locate: true });
    await page.evaluate(() => {
      Object.assign(window, { locateErrors: [] });
      document.addEventListener("turbo-virtual:locate-error", (event) => {
        (window as unknown as { locateErrors: string[][] }).locateErrors.push([
          ...event.detail.keys,
        ]);
      });
    });
    const errors = () =>
      page.evaluate(() => (window as unknown as { locateErrors: string[][] }).locateErrors);
    const before = (await admin("state")).lookups;
    await admin("faillookups", { count: 2 });
    await copy(list);
    await expect.poll(errors).toEqual([["row-9001"]]);
    expect((await admin("state")).lookups - before).toBe(2);
    // The pages come all the same, and the row waits.
    await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
    expect(await draftRow(page, "row-9001")).toMatchObject({ shown: false, index: null });

    await list.evaluate((host: TurboVirtualListElement) => host.retry());
    await expect(row("row-9001")).toHaveAttribute("data-index", "9000");
    expect(await draftRow(page, "row-9001")).toMatchObject({ value: "unsent draft" });
    expect(await errors()).toEqual([["row-9001"]]);
  });
  for (const { name, change, index } of [
    { name: "is found in an order that a refresh brings", change: "prepend", index: "9001" },
    {
      name: "is taken out when a refresh brings an order without it",
      change: "remove",
      index: null,
    },
  ] as const) {
    test(`a row that is still asked for ${name}`, async ({ page }) => {
      const { admin, list, row } = await openWithDraft(page, { locate: true });
      const before = (await admin("state")).lookups;
      await admin("holdlookups");
      await copy(list);
      await expect.poll(async () => (await admin("state")).lookups - before).toBe(1);
      const kept = await row("row-9001").elementHandle();
      // Another order, while nobody knows yet where the row was in the one before.
      await admin(change, change === "remove" ? { id: "row-9001" } : {});
      const refreshed = list.evaluate(async (host: TurboVirtualListElement) => {
        return (await host.refresh()).status;
      });
      // Asked of the new order, as any row that must not be lost is.
      await expect.poll(async () => (await admin("state")).lookups - before).toBe(2);
      await admin("releaselookups");
      expect(await refreshed).toBe("committed");
      if (index === null) {
        await expect(row("row-9001")).toHaveCount(0);
        return;
      }
      await expect(row("row-9001")).toHaveAttribute("data-index", index);
      expect(await draftRow(page, "row-9001")).toMatchObject({ value: "unsent draft" });
      expect(await row("row-9001").evaluate((element, old) => element === old, kept)).toBe(true);
    });
  }

  test("a row that the list is told to be gone, as what showed it to be stale is asked again, is taken out", async ({
    page,
  }) => {
    const { list, row } = await openWithDraft(page, { locate: true });
    const { count, version } = await list.evaluate((host: TurboVirtualListElement) => ({
      count: host.count,
      version: host.version,
    }));
    const answer = (version: string | null, entry: string) =>
      `<turbo-virtual-list count="${count}" version="${version}"><template data-turbo-virtual-locate>
        <data value="row-9001" ${entry}></data></template></turbo-virtual-list>`;
    let lookups = 0;
    await page.route(
      (url) => url.searchParams.has("locate"),
      async (route) => {
        // First of another version, by which the list is out of date. Then of its own,
        // with the row gone.
        const body =
          ++lookups === 1
            ? answer("another", 'data-index="9000"')
            : answer(version, "data-missing");
        await route.fulfill({ contentType: "text/html", body });
      },
    );
    await copy(list);
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale))
      .toBe(true);
    expect(await draftRow(page, "row-9001")).toMatchObject({ shown: false });
    // The order that the list has, stated anew: what showed it to be stale is asked again.
    expect(
      await list.evaluate(async (host: TurboVirtualListElement) => (await host.refresh()).status),
    ).toBe("committed");
    await expect
      .poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale))
      .toBe(false);
    expect(lookups).toBe(2);
    await expect(row("row-9001")).toHaveCount(0);
  });
});

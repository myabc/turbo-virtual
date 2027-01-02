import { expect, test, type Locator, type Page } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  mountedKeys,
  openList as open,
  place,
  rowRequests,
  showRow,
  toEnd,
  type ListOptions,
} from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

const placeholders = (page: Page) => page.locator("#rows > .placeholder");

/** Scrolls the list to half its extent and waits for real rows there. */
async function scrollToMiddle(page: Page): Promise<void> {
  await page.locator("#list").evaluate((host) => {
    host.scrollTop = host.scrollHeight / 2;
  });
  // Past the 32 rows the server rendered inline.
  await expect
    .poll(async () => Number((await place(page))?.key.replace("row-", "")))
    .toBeGreaterThan(32);
  await expect(placeholders(page)).toHaveCount(0);
}

interface Changes {
  /** Attributes to set on the host, or to remove when null. */
  attributes?: Record<string, string | null>;
  /** Removes the id of one inline row. */
  dropRowId?: boolean;
  /** Gives one inline row the id of another. */
  duplicateRow?: boolean;
}

/** Replaces the host with the server's markup for it, changed before it connects. */
async function connectFresh(page: Page, changes: Changes): Promise<void> {
  await page.evaluate(async ({ attributes = {}, dropRowId = false, duplicateRow = false }) => {
    const html = await (await fetch(location.href)).text();
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const host = document.importNode(parsed.querySelector("#list")!, true);
    for (const [name, value] of Object.entries(attributes)) {
      if (value === null) host.removeAttribute(name);
      else host.setAttribute(name, value);
    }
    if (dropRowId) host.querySelector("#row-5")!.removeAttribute("id");
    if (duplicateRow) host.querySelector("#row-5")!.id = "row-4";
    // A property, unlike an attribute, does not outlive the element.
    for (const row of host.querySelectorAll("li")) Object.assign(row, { inline: true });
    document.querySelector("#list")!.replaceWith(host);
  }, changes);
}

for (const n of [2000, 10000]) {
  test(`mounts only rows near the viewport at ${n} rows`, async ({ page }) => {
    await openList(page, { n });
    await scrollToMiddle(page);
    const mounted = await page.locator("#rows > *").count();
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThanOrEqual(40);
  });
}

test("the node count does not grow with the list", async ({ page }) => {
  const counts: number[] = [];
  for (const n of [2000, 10000]) {
    await openList(page, { n });
    await scrollToMiddle(page);
    // The same place in both lists: a row's top edge at the top of the viewport.
    await expect
      .poll(async () => {
        const { offset } = (await place(page))!;
        await page.locator("#list").evaluate((host, offset) => {
          host.scrollTop -= offset;
        }, offset);
        return Math.abs(offset);
      })
      .toBeLessThan(1);
    await expect(placeholders(page)).toHaveCount(0);
    counts.push(await page.evaluate(() => document.querySelectorAll("*").length));
  }
  expect(counts[1]).toBe(counts[0]);
});

test("rows stay direct children of the list", async ({ page }) => {
  await openList(page);
  await scrollToMiddle(page);
  await expect(page.locator("#rows > li").first()).toBeAttached();
  await expect(page.locator("#rows > :not(li)")).toHaveCount(0);
});

test("scrolling shows the rows for that position", async ({ page }) => {
  const { row } = await openList(page);
  // The extent settles as rows are measured, so keep asking for the bottom.
  await expect
    .poll(async () => {
      await page.locator("#list").evaluate((host) => {
        host.scrollTop = host.scrollHeight;
      });
      return (await mountedKeys(page)).at(-1);
    })
    .toBe("row-2000");
  await expect(row("row-2000")).toBeInViewport();
  await expect(row("row-2000").locator(".t")).toHaveText("cards row-2000 rev 0");
});

// Fractional heights are common under browser zoom and relative line heights.
for (const height of ["auto", "43.6px"]) {
  test(`the scroll extent is exactly the list, row height ${height}`, async ({ page }) => {
    const { list } = await openList(page);
    await page.addStyleTag({ content: `#rows > li { height: ${height} }` });
    await toEnd(page);
    await expect
      .poll(() =>
        list.evaluate((host) => {
          host.scrollTop = host.scrollHeight;
          const last = document.getElementById("row-2000");
          if (!last) return Infinity;
          const bottom = host.getBoundingClientRect().top + host.clientTop + host.clientHeight;
          return Math.abs(last.getBoundingClientRect().bottom - bottom);
        }),
      )
      .toBeLessThanOrEqual(1);
  });
}

test("a thread opens at its end", async ({ page }) => {
  const { list, row } = await openList(page, { kind: "thread" });
  await expect(row("row-500")).toBeInViewport();
  await expect
    .poll(() =>
      list.evaluate((host) => Math.abs(host.scrollHeight - host.scrollTop - host.clientHeight)),
    )
    .toBeLessThanOrEqual(2);
});

/** How far the list is scrolled from its end, in px. */
const distanceFromEnd = (list: Locator) =>
  list.evaluate((host) => Math.abs(host.scrollHeight - host.scrollTop - host.clientHeight));

/**
 * Gives the list each height in turn and answers its distance from the end.
 * Reads it as soon as the last resize is reported: a render for another reason,
 * such as virtual-core's timer after a scroll, would hide a missed one.
 */
const distanceAfterResize = (list: Locator, heights: number[]) =>
  list.evaluate(
    (host, heights) =>
      new Promise<number>((resolve) => {
        const observer = new ResizeObserver(() => {
          const next = heights.shift();
          if (next !== undefined) {
            host.style.height = `${next}px`;
            return;
          }
          observer.disconnect();
          resolve(Math.abs(host.scrollHeight - host.scrollTop - host.clientHeight));
        });
        observer.observe(host);
      }),
    heights,
  );

// 580 leaves the same rows in view, so virtual-core reports no change.
// The second of two shrinks comes before the scroll event caused by the first.
for (const heights of [[580], [300], [500, 300]]) {
  test(`a thread stays at its end when the viewport shrinks to ${heights.join(", then ")} px`, async ({
    page,
  }) => {
    const { list, row } = await openList(page, { kind: "thread" });
    await expect(row("row-500")).toBeInViewport();
    expect(await distanceAfterResize(list, heights)).toBeLessThanOrEqual(2);
  });
}

for (const change of ["grows", "is added"] as const) {
  test(`a thread stays at its end when content above it ${change}`, async ({ page }) => {
    const { list, row } = await openList(page, { kind: "thread" });
    await expect(row("row-500")).toBeInViewport();
    await list.evaluate((host, change) => {
      const summary = host.querySelector<HTMLElement>(".summary")!;
      const target = change === "grows" ? summary : (summary.cloneNode(true) as HTMLElement);
      target.style.height = "100px";
      host.prepend(target);
    }, change);
    await expect.poll(() => distanceFromEnd(list)).toBeLessThanOrEqual(2);

    await list.evaluate((host) => {
      host.style.height = "300px";
    });
    await expect.poll(() => distanceFromEnd(list)).toBeLessThanOrEqual(2);
  });
}

test("a reader who left the end of a thread is not taken back", async ({ page }) => {
  const { list, row } = await openList(page, { kind: "thread" });
  await expect(row("row-500")).toBeInViewport();
  await list.evaluate(
    (host) =>
      new Promise((resolve) => {
        host.addEventListener("scroll", resolve, { once: true });
        host.scrollTop -= 100;
      }),
  );
  const before = (await place(page))!;
  expect(await distanceAfterResize(list, [500])).toBeGreaterThan(100);
  await expectPlace(page, before.key, before.offset);
});

test("a page of another count than the list's is not shown", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  await admin("remove", { id: "row-500" });
  await showRow(page, 500);
  // Under the same version it cannot be: nothing of it is believed, row or position.
  await expect.poll(() => list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  await expect(row("row-501")).toHaveCount(0);
  await expect(
    page.locator('#rows > [data-index="500"][data-turbo-virtual-placeholder]'),
  ).toHaveCount(1);
  await expect(page.locator("#rows > [id]")).toHaveCount(0);
});

test("requests settle when the window is larger than several pages", async ({ page }) => {
  let requests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/rows") requests++;
  });
  const { list } = await openList(page, { pageSize: 2 });
  // Rows are mounted on both sides of the viewport there: more than ten pages.
  await list.evaluate((host) => {
    host.scrollTop = host.scrollHeight / 2;
  });
  let before = -1;
  await expect
    .poll(
      () => {
        const settled = requests === before;
        before = requests;
        return settled;
      },
      { intervals: [250] },
    )
    .toBe(true);
  await expect(placeholders(page)).toHaveCount(0);
  const mounted = await page.locator("#rows > *").count();
  expect(mounted).toBeGreaterThan(20);
  expect(requests).toBeLessThanOrEqual(2 * mounted);
});

test("placeholders without a template take the tag of the rows", async ({ page }) => {
  const { admin, list } = await openList(page, { tags: ["div", "article"] });
  await expect(page.locator("#rows > article[data-index]").first()).toBeAttached();
  await admin("hold");
  await list.evaluate((host) => {
    host.scrollTop = host.scrollHeight / 2;
  });
  await expect(page.locator("#rows > [data-turbo-virtual-placeholder]").first()).toBeAttached();
  await expect(page.locator("#rows > :not(article)")).toHaveCount(0);
  await admin("release");
  await expect(page.locator("#rows > article .t").first()).toBeAttached();
});

test("unloaded rows show the placeholder, then content", async ({ page }) => {
  const { admin, list } = await openList(page);
  await admin("delay", { ms: 400 });
  await list.evaluate((host) => {
    host.scrollTop = host.scrollHeight / 2;
  });
  await expect(placeholders(page).first()).toBeAttached();
  const top = await place(page);
  expect(top?.key).not.toBe("row-1");
  await expect(placeholders(page).filter({ visible: true }).first()).toBeVisible();

  await expect(placeholders(page)).toHaveCount(0);
  const { key } = (await place(page))!;
  await expect(page.locator(`[id="${key}"] .t`)).toHaveText(`cards ${key} rev 0`);
});

test("row heights are remembered", async ({ page }) => {
  const { list } = await openList(page, { kind: "thread" });
  await toEnd(page);
  await expect(placeholders(page)).toHaveCount(0);
  const before = (await place(page))!;

  // In steps shorter than the rows mounted above the viewport, so that each row
  // is measured before the reader reaches it and 3000 px up is really 3000 px.
  for (let step = 0; step < 10; step++) {
    await list.evaluate((host) => {
      host.scrollTop -= 300;
    });
    await expect
      .poll(() =>
        list.evaluate((host) => {
          const first = host.querySelector("#rows > :first-child")!;
          return host.getBoundingClientRect().top - first.getBoundingClientRect().top;
        }),
      )
      .toBeGreaterThan(300);
    await expect(placeholders(page)).toHaveCount(0);
  }
  await expect(page.locator("#row-500")).not.toBeAttached();

  // In one jump, over rows that are no longer mounted: only right from memory.
  await list.evaluate((host) => {
    host.scrollTop += 3000;
  });
  await expect
    .poll(async () => {
      const after = await place(page);
      return after?.key === before.key ? Math.abs(after.offset - before.offset) : after;
    })
    .toBeLessThanOrEqual(1);
});

test("a render measures each row once", async ({ page }) => {
  // Not scrolled, as virtual-core leaves measuring for later then.
  const { list, row } = await openList(page);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  const measured = await list.evaluate((host: TurboVirtualListElement) => {
    // oxlint-disable-next-line typescript/unbound-method -- called on each element below
    const { get } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
    const reads = new Map<Element, number>();
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.matches("#rows > *")) reads.set(this, (reads.get(this) ?? 0) + 1);
        return get!.call(this) as number;
      },
    });
    // Renders at once.
    host.retry();
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get });
    const mounted = host.querySelectorAll("#rows > *").length;
    return { missed: mounted - reads.size, most: Math.max(...reads.values()) };
  });
  expect(measured).toEqual({ missed: 0, most: 1 });
});

const mistakes: Record<string, [Changes, error: string]> = {
  "the keys of earlier releases": [
    { attributes: { keys: "row-1 row-2" } },
    "The keys attribute is no longer read",
  ],
  "no count": [{ attributes: { count: null } }, "The count attribute is required"],
  "a count that is no number": [
    { attributes: { count: "1e3" } },
    'The count attribute has to be an unsigned whole number, not "1e3"',
  ],
  "more rows than the count": [
    { attributes: { count: "31" } },
    "32 rows from the offset 0 do not fit in a list of 31",
  ],
  "an offset that is no number": [
    { attributes: { offset: "-1" } },
    'The offset attribute has to be an unsigned whole number, not "-1"',
  ],
  "rows past the end": [
    { attributes: { offset: "1990" } },
    "32 rows from the offset 1990 do not fit in a list of 2000",
  ],
  "a list too long to lay out": [
    { attributes: { count: "9007199254740991" } },
    "A list of 9007199254740991 rows is too long to lay out",
  ],
  "a row without id": [{ dropRowId: true }, "Every row needs an id"],
  "a row twice": [{ duplicateRow: true }, "The id of every row has to be unique"],
  "no src": [{ attributes: { src: null } }, "The src attribute is required"],
  "no version": [{ attributes: { version: null } }, "The version attribute is required"],
};
for (const [name, [changes, error]] of Object.entries(mistakes)) {
  test(`mistakes leave the server markup alone: ${name}`, async ({ page }) => {
    await openList(page);
    const consoleErrors: string[] = [];
    const pageErrors: Error[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => pageErrors.push(error));

    await connectFresh(page, changes);

    await expect.poll(() => consoleErrors.length).toBe(1);
    // Scrolling would make a running element render.
    await page.locator("#list").evaluate(
      (host) =>
        new Promise((resolve) => {
          host.addEventListener("scroll", resolve, { once: true });
          host.scrollTop = 200;
        }),
    );
    expect(consoleErrors).toHaveLength(1);
    expect(consoleErrors[0]).toContain(`turbo-virtual-list: ${error}`);
    await expect(page.locator("#rows > li")).toHaveCount(32);
    await expect(page.locator("#rows > [data-index]")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });
}

for (const kind of ["cards", "thread"] as const) {
  test(`mounts when shown after connecting hidden: ${kind}`, async ({ page }) => {
    const { list, row } = await openList(page, { kind });
    await connectFresh(page, { attributes: { style: "display: none" } });
    await expect(page.locator("#rows > li")).toHaveCount(32);
    await expect(page.locator("#rows > [data-index]")).toHaveCount(0);

    await list.evaluate((host) => {
      host.style.display = "";
    });
    const edge = kind === "cards" ? "row-1" : "row-500";
    await expect(row(edge)).toHaveAttribute("data-index", kind === "cards" ? "0" : "499");
    await expect(row(edge)).toBeInViewport();
    expect(await page.locator("#rows > *").count()).toBeLessThanOrEqual(40);
  });
}

test("an inline element that is its own scroller warns once", async ({ page }) => {
  const { list } = await openList(page);
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  await connectFresh(page, { attributes: { style: "display: inline" } });
  await list.evaluate((host) => {
    host.parentElement!.append(host);
    console.warn("reconnected");
  });
  await expect.poll(() => warnings.at(-1)).toBe("reconnected");
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("turbo-virtual-list: ");
  expect(warnings[0]).toContain("display: inline");
});

test("rows that are forms warn once", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  const { list } = await openList(page, { tags: ["div", "form"] });
  // Past the rows in the markup.
  await scrollToMiddle(page);
  await list.evaluate((host) => {
    host.parentElement!.append(host);
    console.warn("reconnected");
  });
  await expect.poll(() => warnings.at(-1)).toBe("reconnected");
  // Only ours: Firefox has a warning of its own for a page that scrolls.
  const ours = warnings.filter((text) => text.startsWith("turbo-virtual-list: "));
  expect(ours).toHaveLength(1);
  expect(ours[0]).toContain("form");
});

test("a row that is a form with a control named id warns", async ({ page }) => {
  await openList(page, { tags: ["div", "form"] });
  const warnings: string[] = [];
  page.on("console", (message) => {
    // Only ours: a browser may have warnings of its own.
    if (message.text().startsWith("turbo-virtual-list: ")) warnings.push(message.text());
  });
  await page.evaluate(() => {
    const fresh = document.querySelector("#list")!.cloneNode(true) as HTMLElement;
    fresh.querySelector("#row-2 input")!.setAttribute("name", "id");
    document.querySelector("#list")!.replaceWith(fresh);
  });
  await expect.poll(() => warnings.length).toBe(1);
  expect(warnings[0]).toContain("form");
});

test("rows that are forms warn when they are only loaded", async ({ page }) => {
  await openList(page, { tags: ["div", "form"] });
  const warnings: string[] = [];
  page.on("console", (message) => {
    // Only ours: a browser may have warnings of its own.
    if (message.text().startsWith("turbo-virtual-list: ")) warnings.push(message.text());
  });
  await page.evaluate(() => {
    const fresh = document.querySelector("#list")!.cloneNode(true) as HTMLElement;
    fresh.querySelector("#rows")!.replaceChildren();
    document.querySelector("#list")!.replaceWith(fresh);
  });
  await expect.poll(() => warnings.length).toBe(1);
  expect(warnings[0]).toContain("form");
});

test("rows that are forms warn when they come after a comment", async ({ page }) => {
  const { list } = await openList(page, { tags: ["div", "form"] });
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.text().startsWith("turbo-virtual-list: ")) warnings.push(message.text());
  });
  await page.evaluate(() => {
    const old = document.querySelector<TurboVirtualListElement>("#list")!;
    const fresh = old.cloneNode(true) as HTMLElement;
    fresh.querySelector("#rows")!.replaceChildren();
    const server = old.source!;
    old.replaceWith(fresh);
    document.querySelector<TurboVirtualListElement>("#list")!.source = {
      async load(request) {
        const page = await server.load(request);
        const rows = page.rows.map((row) => ({ ...row, html: `<!-- a row -->\n${row.html}` }));
        return { ...page, rows };
      },
    };
  });
  await expect(list.locator("#rows > form").first()).toBeAttached();
  await expect.poll(() => warnings.length).toBe(1);
  expect(warnings[0]).toContain("form");
});

test("rows that are forms warn when a refresh brings them", async ({ page }) => {
  const { admin, refresh } = await openList(page, { tags: ["div", "form"] });
  const warnings: string[] = [];
  page.on("console", (message) => {
    // Only ours: a browser may have warnings of its own.
    if (message.text().startsWith("turbo-virtual-list: ")) warnings.push(message.text());
  });
  // No page arrives, so that only the list of the refresh can tell.
  await admin("hold");
  await page.evaluate(() => {
    const fresh = document.querySelector("#list")!.cloneNode(true) as HTMLElement;
    fresh.querySelector("#rows")!.replaceChildren();
    document.querySelector("#list")!.replaceWith(fresh);
  });
  await refresh();
  await expect.poll(() => warnings.length).toBe(1);
  expect(warnings[0]).toContain("form");
});

test("rows with a vertical margin warn once", async ({ page }) => {
  const { list } = await openList(page);
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  // As where borders of neighboring rows are made to overlap.
  await page.addStyleTag({ content: "#rows > li { margin-top: -1px }" });
  await connectFresh(page, {});
  await list.evaluate((host) => {
    host.parentElement!.append(host);
    console.warn("reconnected");
  });
  await expect.poll(() => warnings.at(-1)).toBe("reconnected");
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("turbo-virtual-list: ");
  expect(warnings[0]).toContain("margin");
});

test("a margin on every row but the first warns once more rows have content", async ({ page }) => {
  // One row in the markup, and each of the others on a page of its own.
  await openList(page, { n: 5, pageSize: 1 });
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  await page.addStyleTag({ content: "#rows > li + li { margin-top: -1px }" });
  await connectFresh(page, {});
  await expect(page.locator("#row-5 .t")).toBeAttached();
  await expect(placeholders(page)).toHaveCount(0);
  await page.evaluate(() => console.warn("loaded"));
  await expect.poll(() => warnings.at(-1)).toBe("loaded");
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("margin");
});

test("a margin on every row but the first warns once a row is prepended", async ({ page }) => {
  const { admin, refresh, row } = await openList(page, { n: 1 });
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  await page.addStyleTag({ content: "#rows > li + li { margin-top: -1px }" });
  await connectFresh(page, {});
  await expect(row("row-1").locator(".t")).toBeAttached();
  // The row that has been looked at is no longer the first.
  await admin("prepend");
  await refresh();
  await expect(row("row-2").locator(".t")).toBeAttached();
  await expect(row("row-1")).toHaveAttribute("data-index", "1");
  await page.evaluate(() => console.warn("prepended"));
  await expect.poll(() => warnings.at(-1)).toBe("prepended");
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("margin");
});

test("another order reorders the mounted rows", async ({ page }) => {
  const { admin, refresh, row } = await openList(page);
  await expect(row("row-2")).toHaveAttribute("data-index", "1");
  await row("row-2").evaluate((element) => element.setAttribute("data-tagged", ""));
  await admin("move", { from: 1, to: 0 });
  await refresh();
  await expect
    .poll(async () => (await mountedKeys(page)).slice(0, 3))
    .toEqual(["row-2", "row-1", "row-3"]);
  await expect(row("row-2")).toHaveAttribute("data-index", "0");
  await expect(row("row-2")).toHaveAttribute("data-tagged");
});

for (const kind of ["cards", "thread"] as const) {
  test(`the server's inline rows are kept: ${kind}`, async ({ page }) => {
    const { row } = await openList(page, { kind });
    const edge = kind === "cards" ? "row-1" : "row-500";
    const requests = await rowRequests(page, async () => {
      await connectFresh(page, {});
      await expect(row(edge)).toHaveAttribute("data-index", kind === "cards" ? "0" : "499");
      await expect(row(edge)).toBeInViewport();
    });
    expect(requests).toBe(0);
    expect(await row(edge).evaluate((element) => "inline" in element)).toBe(true);
  });
}

test("rows left by an earlier connection are shown and refetched", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  await admin("bump", { id: "row-1" });
  await list.evaluate((host) => {
    Object.assign(document.getElementById("row-1")!, { inline: true });
    host.parentElement!.append(host);
  });
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 1");
  // Updated in place, and still marked as a windowed row.
  expect(await row("row-1").evaluate((element) => "inline" in element)).toBe(true);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
});

for (const action of ["invalidate", "retry", "changing source"] as const) {
  test(`${action} during a brief hide refetches once shown`, async ({ page }) => {
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const { admin, list, row } = await openList(page);
    const text = row("row-1").locator(".t");
    await expect(row("row-1")).toHaveAttribute("data-index", "0");
    await admin("bump", { id: "row-1" });
    if (action === "retry") {
      await admin("fail", { count: 1 });
      await list.evaluate(async (host: TurboVirtualListElement) => {
        const failed = new Promise<void>((resolve) => {
          host.addEventListener("turbo-virtual:error", () => resolve(), { once: true });
        });
        host.invalidate("row-1");
        await failed;
      });
      await expect(text).toHaveText("cards row-1 rev 0");
    }

    // Hide and show within one task so the main ResizeObserver sees no change.
    await list.evaluate((host: TurboVirtualListElement, action) => {
      host.style.display = "none";
      if (action === "invalidate") host.invalidate("row-1");
      else if (action === "retry") host.retry();
      else {
        const original = host.source!;
        host.source = { load: (request) => original.load(request) };
      }
      host.style.display = "";
    }, action);
    await expect(text).toHaveText("cards row-1 rev 1");
    expect(errors).toEqual([]);
  });
}

test("hidden invalidation arms one wake-up ResizeObserver without spinning", async ({ page }) => {
  type ObserverWindow = Window & { __resizeObserverCount?: number };
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.addInitScript(() => {
    const Real = window.ResizeObserver;
    let count = 0;
    window.ResizeObserver = class extends Real {
      constructor(callback: ResizeObserverCallback) {
        count++;
        super(callback);
      }
    };
    Object.defineProperty(window, "__resizeObserverCount", { get: () => count });
  });
  const observerCount = () =>
    page.evaluate(() => (window as ObserverWindow).__resizeObserverCount ?? -1);
  const waitFrames = () =>
    page.evaluate(async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  const { admin, list, row } = await openList(page);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  await admin("bump", { id: "row-1" });
  const beforeHide = await observerCount();
  expect(beforeHide).toBeGreaterThan(0);

  // Hiding alone (delivered via ResizeObserver) must not arm a wake-up observer.
  await list.evaluate((host) => {
    host.style.display = "none";
  });
  await waitFrames();
  expect(await observerCount()).toBe(beforeHide);

  // Repeated invalidations of the same and different rows share one wake-up observer.
  await list.evaluate((host: TurboVirtualListElement) => {
    host.invalidate("row-1");
    host.invalidate("row-1");
    host.invalidate("row-2");
  });
  const afterInvalidate = await observerCount();
  expect(afterInvalidate).toBe(beforeHide + 1);
  await waitFrames();
  expect(await observerCount()).toBe(afterInvalidate);

  // Showing the list wakes it up and settles without creating more observers.
  await list.evaluate((host) => {
    host.style.display = "";
  });
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 1");
  await waitFrames();
  expect(await observerCount()).toBe(afterInvalidate);
  expect(errors).toEqual([]);
});

for (const change of ["removes", "moves"] as const) {
  test(`a render ends when a row ${change} the list as it connects`, async ({ page }) => {
    const { list, row } = await openList(page, {
      tags: ["div", "leaving-row"],
      pageSize: 64,
      scroller: "shared",
    });
    await page.addStyleTag({ content: "leaving-row { display: block; height: 88px }" });
    await expect(row("row-1")).toHaveAttribute("data-index", "0");
    const after = await list.evaluate(async (host: TurboVirtualListElement, change) => {
      const scroller = document.getElementById("scroller")!;
      let hasLeft = false;
      // Those with a signal go when it aborts, and are the element's own.
      const listeners = new Set<unknown>();
      const add = scroller.addEventListener.bind(scroller);
      const remove = scroller.removeEventListener.bind(scroller);
      scroller.addEventListener = (type: string, ...rest: [never, AddEventListenerOptions?]) => {
        if (hasLeft && type === "scroll" && !rest[1]?.signal) listeners.add(rest[0]);
        add(type, ...rest);
      };
      scroller.removeEventListener = (type: string, ...rest: [never, never]) => {
        if (type === "scroll") listeners.delete(rest[0]);
        remove(type, ...rest);
      };
      const server = host.source!;
      let loads = 0;
      host.source = {
        load(request) {
          if (hasLeft) loads++;
          return server.load(request);
        },
      };
      let isArmed = false;
      customElements.define(
        "leaving-row",
        class extends HTMLElement {
          connectedCallback() {
            if (!isArmed) return;
            isArmed = false;
            hasLeft = true;
            // In place, which stops the list and starts it anew.
            if (change === "moves") host.parentElement!.insertBefore(host, host.nextSibling);
            else host.remove();
          }
        },
      );
      // By less than a page, so that the render mounts rows it has.
      scroller.scrollTop += 700;
      isArmed = true;
      host.retry();
      const indexes = [...host.querySelectorAll("#rows > *")].map((row) =>
        Number(row.getAttribute("data-index")),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { hasLeft, listeners: listeners.size, hasLoaded: loads > 0, indexes };
    }, change);
    // Moved, it has started anew. Removed, it leaves nothing behind.
    const isMoved = change === "moves";
    const { indexes, ...rest } = after;
    expect(rest).toEqual({ hasLeft: true, listeners: isMoved ? 1 : 0, hasLoaded: isMoved });
    // At once, as a later render would put the rows right.
    if (isMoved) expect(indexes).toEqual(indexes.map((_, i) => indexes[0]! + i));
  });
}

for (const callback of ["connectedCallback", "disconnectedCallback"] as const) {
  test(`a list moved in a row's ${callback} shows the rows of where it is now`, async ({
    page,
  }) => {
    const { list, row } = await openList(page, {
      tags: ["div", "leaving-row"],
      pageSize: 64,
      scroller: "shared",
    });
    await page.addStyleTag({ content: "leaving-row { display: block; height: 88px }" });
    await page.locator("#scroller").evaluate((scroller) => {
      scroller.scrollTop = 2000;
    });
    const first = page.locator("#rows > *").first();
    await expect
      .poll(async () => Number(await first.getAttribute("data-index")))
      .toBeGreaterThan(10);
    const { hasLeft, indexes } = await list.evaluate((host: TurboVirtualListElement, callback) => {
      const scroller = document.getElementById("scroller")!;
      let hasLeft = false;
      let isArmed = false;
      const leave = () => {
        if (!isArmed) return;
        isArmed = false;
        hasLeft = true;
        scroller.scrollTop = 0;
        host.parentElement!.insertBefore(host, host.nextSibling);
      };
      class LeavingRow extends HTMLElement {}
      Object.assign(LeavingRow.prototype, { [callback]: leave });
      customElements.define("leaving-row", LeavingRow);
      // Back up, so that the rows are mounted before others that the new start removes.
      scroller.scrollTop = 1500;
      isArmed = true;
      host.retry();
      const rows = [...host.querySelectorAll("#rows > *")];
      return { hasLeft, indexes: rows.map((row) => Number(row.getAttribute("data-index"))) };
    }, callback);
    expect(hasLeft).toBe(true);
    expect(indexes.length).toBeGreaterThan(5);
    expect(indexes).toEqual(indexes.map((_, i) => indexes[0]! + i));
    await expect(row("row-1")).toHaveAttribute("data-index", "0");
  });
}

for (const change of ["removes", "moves"] as const) {
  test(`a render ends when a placeholder ${change} the list as it is built`, async ({ page }) => {
    const { list, row } = await openList(page, {
      tags: ["div", "leaving-row"],
      scroller: "shared",
    });
    await page.addStyleTag({ content: "leaving-row { display: block; height: 88px }" });
    await expect(row("row-1")).toHaveAttribute("data-index", "0");
    const { hasLeft, indexes } = await list.evaluate((host: TurboVirtualListElement, change) => {
      let isArmed = false;
      let hasLeft = false;
      customElements.define(
        "leaving-row",
        class extends HTMLElement {
          static observedAttributes = ["data-turbo-virtual-placeholder"];
          attributeChangedCallback() {
            if (!isArmed) return;
            isArmed = false;
            hasLeft = true;
            if (change === "moves") host.parentElement!.insertBefore(host, host.nextSibling);
            else host.remove();
          }
        },
      );
      // To rows that are not loaded.
      document.getElementById("scroller")!.scrollTop = 20_000;
      isArmed = true;
      host.retry();
      const rows = [...host.querySelectorAll("#rows > *")];
      return { hasLeft, indexes: rows.map((row) => row.getAttribute("data-index")) };
    }, change);
    expect(hasLeft).toBe(true);
    // The placeholder is not in the list, where it would have no index.
    if (change === "removes") expect(indexes).toEqual([]);
    else {
      expect(indexes.length).toBeGreaterThan(5);
      expect(indexes).toEqual(indexes.map((_, i) => String(Number(indexes[0]) + i)));
    }
  });
}

test("a render ends when a listener removes the list as a row is focused", async ({ page }) => {
  const { list, row } = await openList(page);
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  const mounted = await list.evaluate(async (host: TurboVirtualListElement) => {
    const rows = host.querySelector("#rows")!;
    host.addEventListener(
      "focusin",
      () => {
        host.retry();
        host.remove();
        rows.replaceChildren();
      },
      { once: true },
    );
    await host.reveal("row-1", { focus: true });
    return { isConnected: host.isConnected, rows: rows.childElementCount };
  });
  expect(mounted).toEqual({ isConnected: false, rows: 0 });
});

test("a list that a row removes as it is measured leaves its scroller alone", async ({ page }) => {
  const { list, row } = await openList(page, {
    tags: ["div", "leaving-row"],
    pageSize: 64,
    scroller: "shared",
  });
  await expect(row("row-1")).toHaveAttribute("data-index", "0");
  const after = await list.evaluate((host: TurboVirtualListElement) => {
    const scroller = document.getElementById("scroller")!;
    let hasLeft = false;
    let listeners = 0;
    const add = scroller.addEventListener.bind(scroller);
    scroller.addEventListener = (type: string, ...rest: [never, AddEventListenerOptions?]) => {
      if (hasLeft && type === "scroll" && !rest[1]?.signal) listeners++;
      add(type, ...rest);
    };
    let isArmed = false;
    customElements.define(
      "leaving-row",
      class extends HTMLElement {
        override getBoundingClientRect() {
          if (isArmed) {
            isArmed = false;
            hasLeft = true;
            host.remove();
          }
          return super.getBoundingClientRect();
        }
      },
    );
    isArmed = true;
    host.retry();
    return { hasLeft, listeners };
  });
  expect(after).toEqual({ hasLeft: true, listeners: 0 });
});

test("a list that is removed by its first render leaves no observer", async ({ page }) => {
  const { list } = await openList(page);
  const after = await list.evaluate((host) => {
    const next = host.cloneNode(false) as HTMLElement;
    next.innerHTML = '<div data-turbo-virtual-list><leaving-row id="row-1"></leaving-row></div>';
    const observed = new Set<MutationObserver>();
    window.MutationObserver = class extends MutationObserver {
      override observe(target: Node, options?: MutationObserverInit) {
        if (next.contains(target)) observed.add(this);
        super.observe(target, options);
      }
      override disconnect() {
        observed.delete(this);
        super.disconnect();
      }
    };
    let hasLeft = false;
    customElements.define(
      "leaving-row",
      class extends HTMLElement {
        connectedCallback() {
          if (hasLeft || !this.hasAttribute("data-turbo-virtual-placeholder")) return;
          hasLeft = true;
          next.remove();
        }
      },
    );
    host.replaceWith(next);
    return { hasLeft, observers: observed.size };
  });
  expect(after).toEqual({ hasLeft: true, observers: 0 });
});

for (const change of ["removes", "moves"] as const) {
  test(`a reveal ends when a row ${change} the list as it catches up`, async ({ page }) => {
    const { list, row } = await openList(page, {
      tags: ["div", "leaving-row"],
      pageSize: 64,
      scroller: "shared",
    });
    await page.addStyleTag({ content: "leaving-row { display: block; height: 88px }" });
    await expect(row("row-1")).toHaveAttribute("data-index", "0");
    const answer = await list.evaluate(async (host: TurboVirtualListElement, change) => {
      let isArmed = false;
      customElements.define(
        "leaving-row",
        class extends HTMLElement {
          connectedCallback() {
            if (!isArmed) return;
            isArmed = false;
            if (change === "moves") host.parentElement!.insertBefore(host, host.nextSibling);
            else host.remove();
          }
        },
      );
      // Its scroll event is still to come, so the reveal is what renders for it.
      document.getElementById("scroller")!.scrollTop += 1500;
      isArmed = true;
      const revealed = host.reveal("row-1").then((row) => row?.id ?? null);
      const hasLeft = !isArmed;
      const tooLong = new Promise((resolve) => setTimeout(() => resolve("not settled"), 1000));
      return { hasLeft, row: await Promise.race([revealed, tooLong]) };
    }, change);
    expect(answer).toEqual({ hasLeft: true, row: null });
  });
}

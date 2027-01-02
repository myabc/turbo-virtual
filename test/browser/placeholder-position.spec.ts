import { expect, type Page, test } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/index.ts";
import type { Renderer, RenderItem } from "../../src/renderer.ts";
import { expectPlace, type ListOptions, openList, setDisplay } from "./helpers.ts";

/** The row whose page is held back; it stands at index 451. */
const ROW = "row-452";
const INDEX = 451;
/** Px that the reader is into the placeholder for it. */
const INTO = 12;

const options: ListOptions = { n: 10_003, pageSize: 20, heightProfile: "uniform", tall: 452 };

declare global {
  interface Window {
    /** Px that whatever stands at {@link INDEX} was above the scroller's top edge, a frame each. */
    depths: number[];
  }
}

/** The scroller of the list, and px that the element at `index` is above its top edge. */
const read = (page: Page, index: number) =>
  page.locator("#list").evaluate((host, index) => {
    const selector = host.getAttribute("scroller");
    const scroller = selector ? document.querySelector<HTMLElement>(selector)! : host;
    const row = host.querySelector(`[data-turbo-virtual-list] > [data-index="${index}"]`);
    const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
    return {
      depth: row ? edge - row.getBoundingClientRect().top : null,
      isPlaceholder: row?.hasAttribute("data-turbo-virtual-placeholder") ?? null,
    };
  }, index);

/**
 * Holds the pages back, and scrolls so that the reader is {@link INTO} px into the
 * placeholder at {@link INDEX}. Then records where that element is, frame by frame.
 */
async function park(page: Page, admin: (op: string) => Promise<unknown>): Promise<void> {
  await admin("hold");
  const scrollBy = (by: number) =>
    page.locator("#list").evaluate((host, by) => {
      const selector = host.getAttribute("scroller");
      const scroller = selector ? document.querySelector<HTMLElement>(selector)! : host;
      scroller.scrollTop += by;
    }, by);
  await scrollBy(INDEX * 88);
  await expect.poll(async () => (await read(page, INDEX)).isPlaceholder).toBe(true);
  const { depth } = await read(page, INDEX);
  await scrollBy(INTO - depth!);
  await expect.poll(async () => (await read(page, INDEX)).depth).toBeCloseTo(INTO, 0);
  expect((await read(page, INDEX)).isPlaceholder).toBe(true);

  await page.locator("#list").evaluate((host, index) => {
    const selector = host.getAttribute("scroller");
    const scroller = selector ? document.querySelector<HTMLElement>(selector)! : host;
    window.depths = [];
    const sample = () => {
      const row = host.querySelector(`[data-turbo-virtual-list] > [data-index="${index}"]`);
      const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
      if (row) window.depths.push(edge - row.getBoundingClientRect().top);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, INDEX);
}

/** The furthest that the element at {@link INDEX} was from `depth` px in any frame since {@link park}. */
async function furthestFrom(page: Page, depth: number): Promise<number> {
  // Some more frames, so that what was just rendered is among them.
  const before = await page.evaluate(() => window.depths.length);
  await expect.poll(() => page.evaluate(() => window.depths.length)).toBeGreaterThan(before + 3);
  const depths = await page.evaluate(() => window.depths);
  return Math.max(...depths.map((sample) => Math.abs(sample - depth)));
}

const hostPlace = (page: Page) =>
  page.locator("#list").evaluate((host: TurboVirtualListElement) => host.place);

test("pending position becomes an ID at the same pixel", async ({ page }) => {
  const { admin, row } = await openList(page, options);
  await park(page, admin);
  // Nobody knows the row at the top, so there is no place to name.
  expect(await hostPlace(page)).toBeNull();

  await admin("release");
  await expect(row(ROW).locator(".t")).toBeAttached();
  // It has grown from 88 to 320 px, and the reader is as far into it as before.
  await expectPlace(page, ROW, INTO);
  expect((await row(ROW).boundingBox())!.height).toBe(320);
  expect(await furthestFrom(page, INTO)).toBeLessThanOrEqual(1);
  const named = await hostPlace(page);
  expect(named!.key).toBe(ROW);
  expect(named!.offset).toBeCloseTo(INTO, 0);
});

test("a row that is named before it has content keeps the reader as far into it", async ({
  page,
}) => {
  const { admin, list, row } = await openList(page, options);
  let asked = 0;
  let release = () => {};
  await page.route(
    (url) => url.pathname === "/rows" && url.searchParams.get("offset") === "440",
    async (route) => {
      // The first is held by the server, the one after it here.
      if (++asked === 2) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      await route.continue();
    },
  );
  await park(page, admin);
  // Changed while its page is on the way: the page tells where it is, and its HTML is
  // asked for again.
  await list.evaluate((host: TurboVirtualListElement, key) => host.invalidate(key), ROW);
  await admin("release");
  await expect.poll(async () => (await hostPlace(page))?.key).toBe(ROW);
  await expect.poll(() => asked).toBe(2);
  expect((await read(page, INDEX)).isPlaceholder).toBe(true);
  expect((await hostPlace(page))!.offset).toBeCloseTo(INTO, 0);

  release();
  await expect(row(ROW).locator(".t")).toBeAttached();
  await expectPlace(page, ROW, INTO);
  expect((await row(ROW).boundingBox())!.height).toBe(320);
  expect(await furthestFrom(page, INTO)).toBeLessThanOrEqual(1);
});

test("rows above that change with it move the reader by all they change", async ({ page }) => {
  // The rows before it in its page are 48, 88 and 320 px in turn; it is 320 px itself.
  const { admin, row } = await openList(page, { ...options, heightProfile: "variable", tall: 0 });
  await park(page, admin);
  await admin("release");
  await expect(row(ROW).locator(".t")).toBeAttached();
  await expectPlace(page, ROW, INTO);
  expect((await row(ROW).boundingBox())!.height).toBe(320);
  expect((await row("row-450").boundingBox())!.height).toBe(48);
  expect(await furthestFrom(page, INTO)).toBeLessThanOrEqual(1);
});

test("a reader who scrolls on in the placeholder stays where they went", async ({ page }) => {
  const { admin, row } = await openList(page, options);
  await park(page, admin);
  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await page.mouse.wheel(0, 40);
  await expect.poll(async () => (await read(page, INDEX)).depth).toBeCloseTo(INTO + 40, 0);
  await page.evaluate(() => {
    window.depths = [];
  });

  await admin("release");
  await expect(row(ROW).locator(".t")).toBeAttached();
  await expectPlace(page, ROW, INTO + 40);
  expect(await furthestFrom(page, INTO + 40)).toBeLessThanOrEqual(1);
});

test("a page that arrives while the list is hidden leaves the reader in their row", async ({
  page,
}) => {
  const { admin, row, heldRequests } = await openList(page, options);
  await park(page, admin);
  await setDisplay(page, "none");
  await admin("release");
  await heldRequests(0);
  // The answers are taken in while nothing can be rendered.
  await page.waitForLoadState("networkidle");
  await setDisplay(page, "");
  await expect(row(ROW).locator(".t")).toBeAttached();
  await expectPlace(page, ROW, INTO);
});

test("in a scroller around the list the reader stays as far into the row", async ({ page }) => {
  const { admin, row } = await openList(page, { ...options, scroller: "outer" });
  await park(page, admin);
  await admin("release");
  await expect(row(ROW).locator(".t")).toBeAttached();
  expect(await furthestFrom(page, INTO)).toBeLessThanOrEqual(1);
  expect((await read(page, INDEX)).depth).toBeCloseTo(INTO, 0);
});

test("a page that comes after another list has taken the scroller leaves that list where it is", async ({
  page,
}) => {
  /**
   * Has the second list bring its first row to the bottom of the scroller, with the end
   * of the first list above it, whose pages are held back. Answers the index of the row
   * of the first list that the top edge is in, and where the second list's row ends.
   */
  const arrange = async (tall: number) => {
    const fixture = await openList(page, { ...options, tall, scroller: "shared", twin: true });
    await fixture.admin("hold");
    const found = await page
      .locator("#list-2")
      .evaluate(
        async (other: TurboVirtualListElement) =>
          (await other.reveal("t-row-1", { align: "end" }))?.id,
      );
    expect(found).toBe("t-row-1");
    const measure = () =>
      page.locator("#scroller").evaluate((scroller) => {
        const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
        const rows = [...document.querySelectorAll("#rows > [data-index]")];
        const top = rows.find((row) => row.getBoundingClientRect().bottom > edge + 1);
        return {
          index: Number(top?.getAttribute("data-index")),
          into: top ? edge - top.getBoundingClientRect().top : Number.NaN,
          isPlaceholder: top?.hasAttribute("data-turbo-virtual-placeholder") ?? false,
          bottom: document.getElementById("t-row-1")!.getBoundingClientRect().bottom - edge,
        };
      });
    // The scroll event of that has come, and the first list has rendered where it led.
    await expect.poll(async () => (await measure()).isPlaceholder).toBe(true);
    return { ...fixture, measure, at: await measure() };
  };

  const probe = await arrange(0);
  expect(probe.at.into).toBeGreaterThan(2);
  expect(probe.at.into).toBeLessThan(86);

  // Again, with that row of the first list one that grows as it arrives.
  const { admin, row, measure, at } = await arrange(probe.at.index + 1);
  expect(at).toEqual(probe.at);
  await admin("release");
  const grown = row(`row-${at.index + 1}`);
  await expect(grown.locator(".t")).toBeAttached();
  expect((await grown.boundingBox())!.height).toBe(320);
  // What is below the edge has not moved: the row has grown upwards, out of view.
  await expect.poll(async () => (await measure()).bottom).toBeCloseTo(at.bottom, 0);
  expect((await measure()).index).toBe(at.index);
});

test("private positions cannot collide with a row ID", async ({ page }) => {
  await openList(page);
  const found = await page.evaluate(async () => {
    // A variable, as the module is the fixture's, and not one that the compiler can find.
    const module: string = "/internal/renderer.js";
    const { Renderer: Built } = (await import(module)) as { Renderer: typeof Renderer };
    const list = document.createElement("ul");
    document.body.append(list);
    const renderer = new Built(list, null);
    const item = (key: string | undefined, index: number): RenderItem => ({
      key,
      index,
      start: index * 40,
      end: index * 40 + 40,
      size: 40,
    });
    const html = new Map([["451", '<li id="451">a row</li>']]);
    const render = (items: RenderItem[]) =>
      renderer.render(
        items,
        20_000,
        0,
        (key) => html.get(key),
        () => false,
        new AbortController().signal,
      )!;
    const describe = () =>
      [...list.children].map((row) => ({
        id: row.id,
        index: row.getAttribute("data-index"),
        isPlaceholder: row.hasAttribute("data-turbo-virtual-placeholder"),
      }));

    // A row whose id reads like an index, next to the index that nobody knows the row of.
    const first = render([item("451", 450), item(undefined, 451)]);
    const real = list.querySelector("#\\34 51")!;
    const unknown = list.children[1]!;
    const mounted = describe();
    // Again: each is kept as what it is.
    const second = render([item("451", 450), item(undefined, 451)]);
    const kept = list.children[0] === real && list.children[1] === unknown;
    // The row leaves, and the index stays: the placeholder is not taken for the row.
    const third = render([item(undefined, 451)]);
    const alone = list.children.length === 1 && list.children[0] === unknown;
    // Its row is known now.
    html.set("row-452", '<li id="row-452">another</li>');
    const fourth = render([item("row-452", 451)]);
    return {
      mounted,
      firstRows: [...first.rows.keys()],
      identifiedFirst: first.identified,
      kept,
      identifiedSecond: second.identified,
      removed: third.removed,
      alone,
      identified: fourth.identified,
      last: describe(),
    };
  });
  expect(found).toEqual({
    mounted: [
      { id: "451", index: "450", isPlaceholder: false },
      { id: "", index: "451", isPlaceholder: true },
    ],
    firstRows: ["451"],
    identifiedFirst: [],
    kept: true,
    identifiedSecond: [],
    removed: ["451"],
    alone: true,
    identified: [451],
    last: [{ id: "row-452", index: "451", isPlaceholder: false }],
  });
});

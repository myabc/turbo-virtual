import { expect, type Page, test } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/index.ts";
import { type ListOptions, openList, setDisplay } from "./helpers.ts";

const thread: ListOptions = {
  kind: "thread",
  n: 10_003,
  pageSize: 20,
  rowHeight: 88,
  turbo: false,
};

/** Every request for rows from now on, as the offset and the limit it asked for. */
function watchPages(page: Page): Array<{ offset: string | null; limit: string | null }> {
  const pages: Array<{ offset: string | null; limit: string | null }> = [];
  page.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname !== "/rows") return;
    expect(searchParams.getAll("offset")).toHaveLength(1);
    expect(searchParams.has("locate")).toBe(false);
    pages.push({ offset: searchParams.get("offset"), limit: searchParams.get("limit") });
  });
  return pages;
}

const mounted = (page: Page) =>
  page.locator("#rows > *").evaluateAll((rows) =>
    rows.map((row) => ({
      id: row.id,
      index: Number(row.getAttribute("data-index")),
    })),
  );

/** Scrolls so that the row at `index` of a list of rows 88 px high is at the top. */
const dragTo = (page: Page, index: number) =>
  page.locator("#list").evaluate((host, top) => {
    host.scrollTop = top;
  }, index * 88);

test("tail seed, then cold jump", async ({ page }) => {
  const pages = watchPages(page);
  const { list, row, expectKeysMatchServer } = await openList(page, thread);

  // The page has the count and where its rows start, and no list of ids.
  await expect(list).toHaveAttribute("count", "10003");
  await expect(list).toHaveAttribute("offset", "9983");
  expect(await list.getAttribute("keys")).toBeNull();
  expect(await list.evaluate((host) => "keys" in host)).toBe(false);
  const html = await (await page.request.get(page.url())).text();
  expect(html).not.toContain("row-9982");
  expect(html.length).toBeLessThan(20_000);

  // The reader is at the end, and the rows there came with the page.
  await expect(row("row-10003")).toHaveAttribute("data-index", "10002");
  await expect(row("row-10003")).toBeInViewport();
  await expect(page.locator("#rows > [data-turbo-virtual-placeholder]")).toHaveCount(0);
  expect(pages).toEqual([]);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.count)).toBe(10_003);

  await dragTo(page, 450);
  await expect(row("row-451")).toHaveAttribute("data-index", "450");
  await expect(row("row-451").locator(".t")).toHaveText("thread row-451 rev 0");
  expect(pages).toContainEqual({ offset: "440", limit: "20" });
  // Only the pages around it, each once.
  expect(pages.length).toBeLessThanOrEqual(3);
  expect(new Set(pages.map(({ offset }) => offset)).size).toBe(pages.length);
  for (const { offset, limit } of pages) {
    expect(Number(offset) % 20).toBe(0);
    expect(limit).toBe("20");
  }
  expect((await mounted(page)).length).toBeLessThanOrEqual(40);
  await expect(page.locator("#rows > [data-turbo-virtual-placeholder]")).toHaveCount(0);
  await expectKeysMatchServer();
});

test("a list without inline rows asks for those in view", async ({ page }) => {
  const pages = watchPages(page);
  const { list, row } = await openList(page, { ...thread, inline: 0 });
  await expect(list).toHaveAttribute("offset", "10003");
  await expect(row("row-10003")).toHaveAttribute("data-index", "10002");
  await expect(row("row-10003")).toBeInViewport();
  expect(pages).toContainEqual({ offset: "10000", limit: "20" });
  expect(new Set(pages.map(({ offset }) => offset)).size).toBe(pages.length);
});

test("a list of no rows asks for nothing", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const pages = watchPages(page);
  const { list } = await openList(page, { ...thread, n: 0 });
  await expect(list).toHaveAttribute("count", "0");
  await expect(page.locator("#rows")).toHaveAttribute("data-turbo-virtual-rendered", "");
  await expect(page.locator("#rows > *")).toHaveCount(0);
  await list.evaluate((host: TurboVirtualListElement) => host.retry());
  expect(await list.evaluate((host: TurboVirtualListElement) => [host.count, host.place])).toEqual([
    0,
    null,
  ]);
  expect(pages).toEqual([]);
  expect(errors).toEqual([]);
});

test("an inline slice that crosses pages is taken whole", async ({ page }) => {
  const pages = watchPages(page);
  // Indexes 9973 to 10002: the end of one page, a whole one, and the short last one.
  const { list, row } = await openList(page, { ...thread, inline: 30 });
  await expect(list).toHaveAttribute("offset", "9973");
  await expect(row("row-10003")).toBeInViewport();
  expect(pages).toEqual([]);

  // Up to the first of them: the rest of its page is asked for, and that page once.
  await dragTo(page, 9973);
  // That one was unmounted when the list opened at its end, and is shown as it came.
  await expect(row("row-9974")).toHaveAttribute("data-index", "9973");
  await expect(row("row-9973")).toHaveAttribute("data-index", "9972");
  expect(pages.filter(({ offset }) => offset === "9960")).toHaveLength(1);
  expect(pages.some(({ offset }) => Number(offset) >= 9980)).toBe(false);
});

/** A list as a server would write it, connected in place of the fixture's, and what came of it. */
async function connect(page: Page, markup: string): Promise<{ errors: string[]; intact: boolean }> {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const intact = await page.evaluate(async (markup) => {
    const parsed = new DOMParser().parseFromString(markup, "text/html");
    const host = document.importNode(parsed.body.firstElementChild!, true);
    const before = host.outerHTML;
    document.querySelector("#list")!.replaceWith(host);
    // Long enough for a list that had started to render and to ask for rows.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    host.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return host.outerHTML === before;
  }, markup);
  return { errors, intact };
}

const rowsOf = (ids: string[]) => ids.map((id) => `<li id="${id}">${id}</li>`).join("");
const hostOf = (attributes: string, list: string) =>
  `<turbo-virtual-list id="list" src="/rows?s=none" version="v1" ${attributes}>${list}</turbo-virtual-list>`;
const listOf = (ids: string[]) => `<ul id="rows" data-turbo-virtual-list>${rowsOf(ids)}</ul>`;

const refused: Record<string, [markup: string, error: string]> = {
  "the keys of earlier releases": [
    hostOf('keys="a b"', listOf(["a", "b"])),
    "The keys attribute is no longer read",
  ],
  "keys beside a count that fits them": [
    hostOf('keys="a b" count="2"', listOf(["a", "b"])),
    "The keys attribute is no longer read",
  ],
  "a count with an exponent": [
    hostOf('count="1e5"', listOf(["a", "b"])),
    'The count attribute has to be an unsigned whole number, not "1e5"',
  ],
  "a row twice": [hostOf('count="2"', listOf(["a", "a"])), "The id of every row has to be unique"],
  "an offset past the count": [
    hostOf('count="2" offset="3"', listOf([])),
    "0 rows from the offset 3 do not fit in a list of 2",
  ],
  "rows that reach past the count": [
    hostOf('count="3" offset="2"', listOf(["a", "b"])),
    "2 rows from the offset 2 do not fit in a list of 3",
  ],
  "a template in place of the list": [
    hostOf('count="2"', `<template data-turbo-virtual-list>${rowsOf(["a", "b"])}</template>`),
    "The list in the page has to be an element, not a template",
  ],
  "a list too long to lay out": [
    hostOf('count="9007199254740991"', listOf([])),
    "A list of 9007199254740991 rows is too long to lay out",
  ],
};
for (const [name, [markup, error]] of Object.entries(refused)) {
  test(`markup that is refused is left as it is, and nothing is asked for: ${name}`, async ({
    page,
  }) => {
    await openList(page);
    const pages = watchPages(page);
    const { errors, intact } = await connect(page, markup);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`turbo-virtual-list: ${error}`);
    expect(intact).toBe(true);
    expect(pages).toEqual([]);
    expect(
      await page.locator("#list").evaluate((host: TurboVirtualListElement) => host.count),
    ).toBe(0);
  });
}

test("a list too long to lay out is refused again when it is connected again", async ({ page }) => {
  await openList(page);
  const pages = watchPages(page);
  const { errors } = await connect(page, hostOf('count="9007199254740991"', listOf([])));
  expect(errors).toHaveLength(1);
  await page.locator("#list").evaluate((host) => host.parentElement!.append(host));
  await expect.poll(() => errors.length).toBe(2);
  expect(errors[1]).toContain("is too long to lay out");
  await expect(page.locator("#rows")).not.toHaveAttribute("data-turbo-virtual-rendered");
  await expect(page.locator("#rows > *")).toHaveCount(0);
  expect(pages).toEqual([]);
});

test("an empty list at the start of its rows opens, and asks for them", async ({ page }) => {
  const { admin } = await openList(page);
  const { count, version } = await admin("state");
  const src = await page.locator("#list").getAttribute("src");
  const pages = watchPages(page);
  const markup = `<turbo-virtual-list id="list" src="${src!.replaceAll("&", "&amp;")}" version="${version}" count="${count}" style="display: block; height: 600px; overflow-y: auto"><ul id="rows" data-turbo-virtual-list></ul></turbo-virtual-list>`;
  const { errors } = await connect(page, markup);
  expect(errors).toEqual([]);
  await expect(page.locator("#row-1")).toHaveAttribute("data-index", "0");
  expect(pages).toContainEqual({ offset: "0", limit: "32" });
});

test("a hidden list that is connected again twice stays marked as rendered", async ({ page }) => {
  const pages = watchPages(page);
  const { list } = await openList(page, thread);
  const rows = page.locator("#rows");
  await expect(rows).toHaveAttribute("data-turbo-virtual-rendered", "");
  await setDisplay(page, "none");
  for (let time = 0; time < 2; time++) {
    await list.evaluate((host) => host.parentElement!.append(host));
    await expect(rows).toHaveAttribute("data-turbo-virtual-rendered", "");
    await expect(list).toHaveAttribute("offset", "9983");
  }
  // What it kept is not taken for the slice at that offset again.
  await setDisplay(page, "");
  await expect(page.locator("#row-10003")).toHaveAttribute("data-index", "10002");
  await expect(page.locator("#row-10003 .t")).toHaveText("thread row-10003 rev 0");
  expect(pages.every(({ limit }) => limit === "20")).toBe(true);
  const indexes = await mounted(page);
  for (const { id, index } of indexes) {
    if (id) expect(id).toBe(`row-${index + 1}`);
  }
});

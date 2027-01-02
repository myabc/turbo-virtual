import { expect, test, type Page } from "@playwright/test";
import { type Fixture, goTo, openList as open, refreshRows, type ListOptions } from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

const errors: Error[] = [];

test.beforeEach(({ page }) => {
  errors.length = 0;
  page.on("pageerror", (error) => errors.push(error));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

const ARIA = "#rows > :is([aria-setsize], [aria-posinset], [aria-hidden])";

/** Scrolls on to rows whose pages the server holds back, so that placeholders mount. */
async function toPlaceholders(page: Page, { admin, list }: Fixture): Promise<void> {
  await admin("hold");
  await list.evaluate((host) => {
    host.scrollTop += 20_000;
  });
  await expect(page.locator("#rows > .placeholder").first()).toBeAttached();
}

/** Mounted rows whose attributes do not say where `data-index` puts them. */
const misplaced = (page: Page, size: number) =>
  page
    .locator("#rows > [data-index]")
    .evaluateAll(
      (rows, size) =>
        rows
          .filter(
            (row) =>
              row.getAttribute("aria-posinset") !==
                String(Number(row.getAttribute("data-index")) + 1) ||
              row.getAttribute("aria-setsize") !== String(size),
          )
          .map((row) => row.id),
      size,
    );

test("no ARIA attributes by default", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-900");
  await expect(fixture.row("row-900")).toBeAttached();
  await expect(page.locator(ARIA)).toHaveCount(0);

  await toPlaceholders(page, fixture);
  await expect(page.locator(ARIA)).toHaveCount(0);
});

test("the server's own positions are left alone without announce-position", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-900");
  const pinned = fixture.row("row-900");
  // Stays mounted, and is not rendered from its HTML again.
  await pinned.focus();
  await pinned.evaluate((row) => {
    row.setAttribute("aria-setsize", "7");
    row.setAttribute("aria-posinset", "3");
  });

  // Renders again.
  await toPlaceholders(page, fixture);

  await expect(pinned).toHaveAttribute("aria-setsize", "7");
  await expect(pinned).toHaveAttribute("aria-posinset", "3");
});

test("announce-position sets position on rows", async ({ page }) => {
  const fixture = await openList(page, { announce: true });
  await goTo(page, "row-900");
  await expect(fixture.row("row-900")).toHaveAttribute("aria-posinset", "900");
  await expect(fixture.row("row-900")).toHaveAttribute("aria-setsize", "2000");

  await toPlaceholders(page, fixture);
  const placeholder = page.locator("#rows > .placeholder").first();
  await expect(placeholder).toHaveAttribute("aria-hidden", "true");
});

for (const mode of ["frame", "page"] as const) {
  test(`positions follow a reorder by ${mode} refresh`, async ({ page }) => {
    const fixture = await openList(page, { announce: true, mode });
    const { admin, row } = fixture;
    await goTo(page, "row-264", 30);
    // Pinned, so not rendered from its HTML again.
    await row("row-265").focus();
    await expect(row("row-265")).toHaveAttribute("aria-posinset", "265");

    await admin("move", { from: 264, to: 266 });
    await admin("remove", { id: "row-1500" });
    await refreshRows(page, fixture, { visible: "row-268" });

    await expect(row("row-265")).toHaveAttribute("aria-posinset", "267");
    await expect.poll(() => misplaced(page, 1999)).toEqual([]);
  });
}

test("announce-position takes effect at once", async ({ page }) => {
  const fixture = await openList(page, { announce: true });
  await goTo(page, "row-900");
  const pinned = fixture.row("row-900");
  // Stays mounted among the placeholders.
  await pinned.focus();
  await toPlaceholders(page, fixture);
  const hidden = page.locator("#rows > .placeholder[aria-hidden]");
  await expect(hidden.first()).toBeAttached();
  await expect(pinned).toHaveAttribute("aria-posinset", "900");

  await fixture.list.evaluate((host) => host.removeAttribute("announce-position"));
  await expect(hidden).toHaveCount(0);
  await expect(page.locator(ARIA)).toHaveCount(0);

  await fixture.list.evaluate((host) => host.setAttribute("announce-position", ""));
  await expect(hidden.first()).toBeAttached();
  await expect(pinned).toHaveAttribute("aria-posinset", "900");
});

test("a list that starts again takes the attributes off its rows", async ({ page }) => {
  const fixture = await openList(page, { announce: true });
  await expect(fixture.row("row-1")).toHaveAttribute("aria-posinset", "1");

  // Hidden, it starts without rendering.
  await fixture.list.evaluate((host) => {
    host.style.display = "none";
    host.parentElement!.append(host);
  });

  await expect(fixture.row("row-1")).toBeAttached();
  await expect(page.locator(ARIA)).toHaveCount(0);
});

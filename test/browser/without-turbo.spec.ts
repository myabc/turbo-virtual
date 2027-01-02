import { expect, test, type Page } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  type Fixture,
  goTo,
  type ListOptions,
  type Markup,
  mountedKeys,
  openList as open,
  rowRequests,
  serveMarkup,
  showRow,
} from "./helpers.ts";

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

/** Opens a list on a page that does not load Turbo, and waits for its first render. */
async function openWithoutTurbo(page: Page, options: ListOptions = {}): Promise<Fixture> {
  const fixture = await openList(page, { ...options, turbo: false });
  expect(await page.evaluate(() => window.Turbo)).toBeUndefined();
  await expect(fixture.row("row-1")).toHaveAttribute("data-index", "0");
  return fixture;
}

/** The mounted rows are real, and are the server's rows at their indexes, without a gap. */
async function expectRowsMatchServer(page: Page, { admin }: Fixture): Promise<void> {
  const { keys } = await admin("state");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect
    .poll(async () => {
      const rows = await page
        .locator("#rows > *")
        .evaluateAll((rows) => rows.map((row) => [Number(row.getAttribute("data-index")), row.id]));
      const first = Number(rows[0]![0]);
      const expected = rows.map((_, i) => [first + i, keys[first + i]]);
      return JSON.stringify(rows) === JSON.stringify(expected) ? "as on the server" : rows;
    })
    .toBe("as on the server");
}

/** Sets the server's order on the host, as an application's own script would. */
async function takeOrder({ list }: Fixture, keys: string[], version: string): Promise<void> {
  await list.evaluate(
    (host, [keys, version]) => {
      host.setAttribute("count", keys);
      host.setAttribute("version", version);
    },
    [String(keys.length), version] as const,
  );
}

const reveal = ({ list }: Fixture, key: string, focus = false) =>
  list.evaluate(
    async (host: TurboVirtualListElement, [key, focus]) => (await host.reveal(key, { focus }))?.id,
    [key, focus] as const,
  );

const isStale = ({ list }: Fixture) => list.evaluate((host: TurboVirtualListElement) => host.stale);

/** Records the reasons of the `turbo-virtual:stale` events from now on. */
async function staleReasons(page: Page): Promise<() => Promise<string[]>> {
  const reasons = await page.evaluateHandle(() => {
    const reasons: string[] = [];
    document.addEventListener("turbo-virtual:stale", (event) => {
      reasons.push((event as CustomEvent<{ reason: string }>).detail.reason);
    });
    return reasons;
  });
  return () => reasons.jsonValue();
}

test("without Turbo, only rows near the viewport are mounted", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await expectRowsMatchServer(page, fixture);
  const mounted = await mountedKeys(page);
  expect(mounted.length).toBeGreaterThan(0);
  expect(mounted.length).toBeLessThanOrEqual(40);
  expect((await fixture.admin("state")).count).toBe(2000);
});

test("without Turbo, scrolling fetches the rows for that position", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  const text = fixture.row("row-900").locator(".t");
  const requests = await rowRequests(page, async () => {
    await showRow(page, 900);
    await expect(text).toHaveText("cards row-900 rev 0");
  });
  expect(requests).toBeGreaterThan(0);
  await expect(fixture.row("row-900")).toBeInViewport();
  await expectRowsMatchServer(page, fixture);
  await expect(fixture.row("row-1")).not.toBeAttached();
});

test("without Turbo, reveal shows a row far down the list", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  expect(await reveal(fixture, "row-1500")).toBe("row-1500");
  await expect(fixture.row("row-1500")).toBeInViewport();
  await expectPlace(page, "row-1500", 0);
  await expectRowsMatchServer(page, fixture);
});

test("without Turbo, reveal can focus the row", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  expect(await reveal(fixture, "row-1500", true)).toBe("row-1500");
  await expect(fixture.row("row-1500")).toBeFocused();
  await expect(fixture.row("row-1500")).toBeInViewport();
});

test("without Turbo, keys set by a script reorder the rows in place", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-264", 30);
  await fixture.row("row-266").evaluate((row) => row.setAttribute("data-tagged", ""));
  // From below the reader's row to above it.
  const { keys, version } = await fixture.admin("move", { from: 265, to: 262 });
  await takeOrder(fixture, keys, version);
  await expect(fixture.row("row-266")).toHaveAttribute("data-index", "262");
  await expect(fixture.row("row-264")).toHaveAttribute("data-index", "264");
  await expectRowsMatchServer(page, fixture);
  await expectPlace(page, "row-264", 30);
  // Moved, not built again.
  await expect(fixture.row("row-266")).toHaveAttribute("data-tagged");
  expect(await isStale(fixture)).toBe(false);
});

test("without Turbo, a mounted row takes its new content", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-900");
  await fixture.row("row-900").evaluate((row) => row.setAttribute("data-tagged", ""));
  await fixture.admin("bump", { id: "row-900" });
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-900"));
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
  await expect(fixture.row("row-900")).toHaveAttribute("data-tagged");
  await expectPlace(page, "row-900", 0);
});

test("without Turbo, a list that is moved keeps the elements in its rows, and what is typed there", async ({
  page,
}) => {
  const fixture = await openWithoutTurbo(page);
  const { admin, list, row } = fixture;
  const input = row("row-2").locator("input");
  await input.fill("unsent");
  await input.evaluate((field: HTMLInputElement) => {
    field.setSelectionRange(2, 4);
    // Nothing holds the row: it may take new content.
    field.blur();
  });
  const field = await input.elementHandle();
  const element = await row("row-2").elementHandle();
  // Only what stayed in the list can show.
  await admin("hold");
  await list.evaluate(async (host) => {
    host.parentElement!.append(host);
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  });
  const kept = () =>
    input.evaluate(
      (now: HTMLInputElement, [field, element]) => ({
        isSameRow: now.closest("li") === element,
        isSameField: now === field,
        value: now.value,
        selection: [now.selectionStart, now.selectionEnd],
      }),
      [field, element] as const,
    );
  const expected = { isSameRow: true, isSameField: true, value: "unsent", selection: [2, 4] };
  await expect(row("row-2")).toHaveAttribute("data-index", "1");
  expect(await kept()).toEqual(expected);
  // Nor does the page that is asked for again change what is the same.
  await admin("release");
  await admin("bump", { id: "row-3" });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(row("row-3").locator(".t")).toHaveText("cards row-3 rev 1");
  expect(await kept()).toEqual(expected);
});

test("without Turbo, a row that has focus takes its new content", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-900");
  await fixture.row("row-900").focus();
  await fixture.admin("bump", { id: "row-900" });
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-900"));
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
  await expect(fixture.row("row-900")).toBeFocused();
});

test("without Turbo, a row whose new HTML has another tag keeps its element", async ({ page }) => {
  const markup: Markup = {};
  await serveMarkup(page, markup);
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-900");
  await fixture.row("row-900").evaluate((row) => row.setAttribute("data-tagged", ""));
  markup.rowTag = ["row-900", "div"];
  await fixture.admin("bump", { id: "row-900" });
  const withTag = page.waitForResponse(
    async (response) =>
      new URL(response.url()).pathname === "/rows" &&
      (await response.text()).includes('<div id="row-900"'),
  );
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-900"));
  await withTag;
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
  await expect(page.locator("#rows > #row-900")).toHaveCount(1);
  await expect(page.locator("#rows > li#row-900")).toHaveAttribute("data-tagged");
});

test("without Turbo, a row with focus on a control inside stays as it is", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-900");
  const input = fixture.row("row-900").locator("input");
  await input.focus();
  await page.keyboard.type("draft");
  await input.evaluate((element) => Object.assign(element, { original: true }));
  await fixture.admin("bump", { id: "row-900" });
  await fixture.admin("bump", { id: "row-901" });
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(fixture.row("row-901").locator(".t")).toHaveText("cards row-901 rev 1");
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
  await expect(input).toHaveValue("draft");
  await expect(input).toBeFocused();
  expect(await input.evaluate((element) => "original" in element)).toBe(true);
  // Once focus has left the row, nothing in it is lost by the update.
  await fixture.row("row-901").focus();
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
});

const notTurbo: Record<string, () => void> = {
  // Browsers answer `window.Turbo` with it.
  "an element with the id Turbo": () => {
    document.body.appendChild(document.createElement("div")).id = "Turbo";
  },
  "a Turbo that is null": () => {
    Object.assign(window, { Turbo: null });
  },
};
for (const [name, define] of Object.entries(notTurbo)) {
  test(`${name} is not taken for Turbo`, async ({ page }) => {
    const fixture = await openWithoutTurbo(page);
    await page.evaluate(define);
    expect(await page.evaluate(() => typeof window.Turbo)).toBe("object");
    await goTo(page, "row-900");
    const input = fixture.row("row-900").locator("input");
    await input.focus();
    await page.keyboard.type("draft");
    await fixture.admin("bump", { id: "row-900" });
    await fixture.admin("bump", { id: "row-901" });
    await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate());
    await expect(fixture.row("row-901").locator(".t")).toHaveText("cards row-901 rev 1");
    await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
    await expect(input).toHaveValue("draft");
    await expect(input).toBeFocused();
  });

  test(`${name} is not asked about a form that is to be confirmed`, async ({ page }) => {
    // With this, the element follows what forms do.
    await openWithoutTurbo(page, { recover: true });
    await page.evaluate(define);
    // An error would fail the test: see `afterEach`.
    await page.evaluate(async () => {
      const form = document.body.appendChild(document.createElement("form"));
      form.setAttribute("data-turbo-confirm", "Sure?");
      form.addEventListener("submit", (event) => event.preventDefault());
      form.requestSubmit();
      // The element looks for Turbo in a timeout of its own.
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  });
}

async function openAdoptedList(
  page: Page,
  { turbo, shadow = false }: { turbo: boolean; shadow?: boolean },
) {
  const { admin, list } = await openList(page, { turbo });
  expect(await page.evaluate(() => typeof window.Turbo !== "undefined")).toBe(turbo);
  await expect(list.locator("#row-1")).toHaveAttribute("data-index", "0");
  await list.evaluate((host, shadow) => {
    const root = shadow
      ? document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" })
      : document.body;
    const frame = root.appendChild(document.createElement("iframe"));
    host.style.cssText = "display: block; height: 300px; overflow: auto";
    frame.contentDocument!.body.append(host);
  }, shadow);
  const frame = page.frameLocator("iframe");
  const adopted = frame.locator("#list");
  const editor = frame.locator("#row-3");
  return {
    admin,
    list: adopted,
    editor,
    neighbor: frame.locator("#row-4"),
    removeEditor: async (moveFocus = false) => {
      const { keys, version } = await admin("remove", { id: "row-3" });
      await adopted.evaluate(
        (host, { keys, version, moveFocus }) => {
          host.setAttribute("count", keys);
          host.setAttribute("version", version);
          // Leave the frame after focus was recorded but before the queued render.
          if (moveFocus) {
            const button = parent.document.body.appendChild(
              parent.document.createElement("button"),
            );
            button.id = "outside";
            button.focus();
          }
        },
        { keys: String(keys.length), version, moveFocus },
      );
      await expect(editor).not.toBeAttached();
    },
  };
}

test.describe("an adopted list in a shadow tree", () => {
  test.skip(({ browserName }) => browserName !== "chromium");

  // Chromium's headless shell keeps every page focused.
  const fullChromium = test.extend({ channel: "chromium" });
  fullChromium("focus moves to the next row while the window lacks focus", async ({ page }) => {
    const { removeEditor, editor, neighbor } = await openAdoptedList(page, {
      turbo: true,
      shadow: true,
    });
    const input = editor.locator("input");
    await input.focus();
    await expect(input).toBeFocused();
    const other = await page.context().newPage();
    await other.bringToFront();
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await expect.poll(() => input.evaluate(() => document.hasFocus())).toBe(false);
    expect(await input.evaluate((field) => document.activeElement === field)).toBe(true);

    await removeEditor();
    await expect.poll(() => neighbor.evaluate((row) => document.activeElement === row)).toBe(true);
  });
});

for (const turbo of [false, true]) {
  test.describe(`an adopted list ${turbo ? "with" : "without"} Turbo`, () => {
    for (const moveFocus of [false, true]) {
      const where = moveFocus ? "in the parent page" : "on the next row";
      test(`leaves focus ${where} after removal`, async ({ page }) => {
        const { removeEditor, editor, neighbor } = await openAdoptedList(page, { turbo });
        const input = editor.locator("input");
        await input.focus();
        await expect(input).toBeFocused();
        await removeEditor(moveFocus);
        await expect(moveFocus ? page.locator("#outside") : neighbor).toBeFocused();
      });
    }

    for (const field of ["input", "editable row"] as const) {
      test(`keeps the draft in an ${field}`, async ({ page }) => {
        const { admin, list, editor, neighbor } = await openAdoptedList(page, { turbo });
        if (field === "editable row") {
          await editor.evaluate((row) => row.setAttribute("contenteditable", ""));
          // Leaving the row must release its update even if the pinned set stays the same.
          await list.evaluate((host) => host.setAttribute("pin", "#row-3"));
        }
        const target = field === "input" ? editor.locator("input") : editor;
        await target.fill("draft");
        await expect(target).toBeFocused();
        // Turbo should still morph the neighbor in place.
        const sibling = neighbor.locator("input");
        await sibling.evaluate((input) => Object.assign(input, { original: true }));
        await admin("bump", { id: "row-3" });
        await admin("bump", { id: "row-4" });
        await list.evaluate((element: TurboVirtualListElement) => element.invalidate());
        await expect(neighbor.locator(".t")).toHaveText("cards row-4 rev 1");
        expect(await sibling.evaluate((input) => "original" in input)).toBe(turbo);
        await expect(target).toBeFocused();
        if (field === "input") {
          await expect(target).toHaveValue("draft");
          await expect(editor.locator(".t")).toHaveText("cards row-3 rev 0");
          // Shift+Tab can put focus on the row while the update is waiting.
          await editor.focus();
          await expect(editor).toBeFocused();
          await list.evaluate((element: TurboVirtualListElement) => element.retry());
          await expect(target).toHaveValue("draft");
        } else await expect(editor).toHaveText("draft");
        await neighbor.focus();
        await expect(neighbor).toBeFocused();
        await expect(editor.locator(".t")).toHaveText("cards row-3 rev 1");
      });
    }
  });
}

/**
 * Has row-900 miss an update, as an input in it has focus. It is pinned with or without
 * focus, as is row-902, so that focus leaving it changes no pinned rows.
 */
async function missUpdate(page: Page, { admin, list, row }: Fixture): Promise<void> {
  await list.evaluate((host) => host.setAttribute("pin", ":focus-within, .kept"));
  await goTo(page, "row-900");
  for (const key of ["row-900", "row-902"]) {
    await row(key).evaluate((element) => element.classList.add("kept"));
  }
  await row("row-900").locator("input").focus();
  // The end of the scrolling is reported late, and renders: that would update the row too.
  await page.waitForTimeout(300);
  await admin("bump", { id: "row-900" });
  await admin("bump", { id: "row-901" });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(row("row-901").locator(".t")).toHaveText("cards row-901 rev 1");
  await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
}

for (const [where, target] of [
  ["out of the list", "#outside"],
  ["to another pinned row", "#row-902"],
] as const) {
  test(`without Turbo, a row that stays pinned catches up when focus moves ${where}`, async ({
    page,
  }) => {
    const fixture = await openWithoutTurbo(page);
    await page.evaluate(() => {
      const outside = document.body.appendChild(document.createElement("button"));
      outside.id = "outside";
    });
    await missUpdate(page, fixture);
    await page
      .locator(target)
      .evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
    await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
    await expect(page.locator(target)).toBeFocused();
  });
}

test("a row that stays pinned catches up when Turbo has gone since the start", async ({ page }) => {
  const fixture = await openList(page);
  await page.evaluate(() => {
    Object.assign(window, { Turbo: undefined });
  });
  await missUpdate(page, fixture);
  await fixture
    .row("row-902")
    .evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
  await expect(fixture.row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
  await expect(fixture.row("row-902")).toBeFocused();
});

test("without Turbo, a draft is kept when focus moves within its row", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  const { row } = fixture;
  await missUpdate(page, fixture);
  const input = row("row-900").locator("input");
  await input.fill("draft");
  await row("row-900").locator("button").focus();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(input).toHaveValue("draft");
  await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
  await expect(row("row-900").locator("button")).toBeFocused();
});

test("without Turbo, a draft is kept when focus moves onto its row", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  const { row } = fixture;
  await missUpdate(page, fixture);
  const input = row("row-900").locator("input");
  await input.fill("draft");
  // As Shift+Tab does from the first control of a row that takes focus.
  await row("row-900").evaluate((element) => element.focus({ preventScroll: true }));
  await expect(row("row-900")).toBeFocused();
  // Render again while the row itself has focus.
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.retry());
  await expect(input).toHaveValue("draft");
  await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
  await row("row-902").evaluate((element) => element.focus({ preventScroll: true }));
  await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 1");
});

test("without Turbo, a draft is kept when a control of its row removes itself", async ({
  page,
}) => {
  const fixture = await openWithoutTurbo(page);
  const { row } = fixture;
  // Out of the flow: a row whose height changes is measured, and that renders too.
  await page.addStyleTag({ content: "#rows button { position: absolute }" });
  await missUpdate(page, fixture);
  const input = row("row-900").locator("input");
  await input.fill("draft");
  const button = row("row-900").locator("button");
  await button.focus();
  // By the time that focus arrives, nothing tells that it came from the same row.
  await button.evaluate((element) => {
    element.addEventListener("focusout", () => element.remove(), { once: true });
  });
  await row("row-900").evaluate((element) => element.focus({ preventScroll: true }));
  await expect(row("row-900")).toBeFocused();
  await expect(button).not.toBeAttached();
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.retry());
  await expect(input).toHaveValue("draft");
  await expect(row("row-900").locator(".t")).toHaveText("cards row-900 rev 0");
});

test("without Turbo, a row that is itself being edited stays as it is", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  await goTo(page, "row-900");
  const row = fixture.row("row-900");
  await row.evaluate((element) => element.setAttribute("contenteditable", ""));
  await row.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("draft");
  await fixture.admin("bump", { id: "row-900" });
  await fixture.admin("bump", { id: "row-901" });
  await fixture.list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(fixture.row("row-901").locator(".t")).toHaveText("cards row-901 rev 1");
  await expect(row).toHaveText("draft");
  await expect(row).toBeFocused();
});

test("without Turbo, a stale list says so until a script sets the new keys", async ({ page }) => {
  const fixture = await openWithoutTurbo(page);
  const reasons = await staleReasons(page);
  expect(await isStale(fixture)).toBe(false);
  const { keys, version } = await fixture.admin("move", { from: 1500, to: 10 });
  await showRow(page, 900);
  await expect.poll(reasons).toEqual(["version"]);
  expect(await isStale(fixture)).toBe(true);

  await takeOrder(fixture, keys, version);
  await expect.poll(() => isStale(fixture)).toBe(false);
  expect(await reveal(fixture, "row-1501")).toBe("row-1501");
  await expect(fixture.row("row-1501")).toHaveAttribute("data-index", "10");
  await expectRowsMatchServer(page, fixture);
  expect(await reasons()).toEqual(["version"]);
});

for (const mode of ["page", "frame"] as const) {
  test(`without Turbo, recover="auto" only says that the list is stale (${mode})`, async ({
    page,
  }) => {
    const fixture = await openWithoutTurbo(page, { mode, recover: true });
    const reasons = await staleReasons(page);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
    await fixture.admin("move", { from: 1500, to: 10 });
    await showRow(page, 900);
    await expect.poll(reasons).toEqual(["version"]);

    // At once, not after the 10 s that it allows a refresh to take.
    const answer = await fixture.list.evaluate((host: TurboVirtualListElement) =>
      Promise.race([
        host.reveal("row-600"),
        new Promise((resolve) => setTimeout(resolve, 5000, "still waiting")),
      ]),
    );
    expect(answer).toBeNull();
    // Pages of another order are not shown: where none are held, placeholders stay.
    await showRow(page, 600);
    await expect(page.locator("#rows > .placeholder").first()).toBeAttached();
    await expect(fixture.row("row-600")).not.toBeAttached();
    expect(await isStale(fixture)).toBe(true);
    expect(await reasons()).toEqual(["version"]);
    expect(requests.filter((path) => path !== "/rows")).toEqual([]);
  });
}

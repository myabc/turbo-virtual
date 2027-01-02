import { expect, test, type Page } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  goTo,
  handFocusBack,
  openList as open,
  place,
  roundsPlaces,
  serveMarkup,
  setDisplay,
  showRow,
  toEnd,
  wheelAway,
  type ListOptions,
} from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

type RevealOptions = Parameters<TurboVirtualListElement["reveal"]>[1];

declare global {
  interface Window {
    /** What the reveals made during an event resolve with, as ids. */
    revealed: Promise<(string | null)[]>;
  }
}

// The rows mounted around row-900 are on two pages.
const PAGES_AROUND_ROW_900 = 2;

/** What `reveal` resolves with, as the row's id and text; it has to be in the document. */
const reveal = (page: Page, key: string, options?: RevealOptions) =>
  page.evaluate(
    async ([key, options]) => {
      const host = document.querySelector<TurboVirtualListElement>("#list")!;
      const row = await host.reveal(key, options);
      return row && { id: row.id, text: row.querySelector(".t")!.textContent, in: row.isConnected };
    },
    [key, options] as const,
  );

const rowNumber = async (page: Page) => Number((await place(page))?.key.replace("row-", ""));

test("reveal resolves with the mounted row at the top @pixel-ratio", async ({ page }) => {
  await openList(page);
  expect(await reveal(page, "row-900")).toEqual({
    id: "row-900",
    text: "cards row-900 rev 0",
    in: true,
  });
  await expectPlace(page, "row-900", 0);
});

test("reveal resolves null for an unknown key", async ({ page }) => {
  await openList(page);
  expect(await reveal(page, "row-9999")).toBeNull();
  await expectPlace(page, "row-1", -(await page.locator(".summary").boundingBox())!.height);
});

test("reveal with focus moves focus to the row", async ({ page }) => {
  const { row } = await openList(page);
  await reveal(page, "row-900", { focus: true });
  await expect(row("row-900")).toBeFocused();
  await expectPlace(page, "row-900", 0);
});

test("reveal with focus moves focus into a row that cannot take it", async ({ page }) => {
  await serveMarkup(page, { focusableRows: false });
  const { row } = await openList(page);
  await reveal(page, "row-900", { focus: true });
  await expect(row("row-900").locator("input")).toBeFocused();
  await expectPlace(page, "row-900", 0);
});

test("reveal with focus leaves focus where the row passes it on", async ({ page }) => {
  const { row } = await openList(page);
  await page.evaluate(() => {
    document.addEventListener(
      "focus",
      ({ target }) => {
        if ((target as Element).id === "row-900") {
          (target as Element).querySelector("button")!.focus();
        }
      },
      { capture: true },
    );
  });
  await reveal(page, "row-900", { focus: true });
  await expect(row("row-900").locator("button")).toBeFocused();
});

test("reveal with focus leaves focus where the row hands it back", async ({ page }) => {
  await openList(page);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<button id="outside">Outside</button>');
  });
  await page.locator("#outside").focus();
  await handFocusBack(page, "row-900");
  await reveal(page, "row-900", { focus: true });
  await expect(page.locator("#outside")).toBeFocused();
  expect(await page.evaluate(() => window.handedBack)).toBe(1);
});

test("reveal with focus resolves where controls hide the methods of their form", async ({
  page,
}) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await serveMarkup(page, { focusableRows: false });
  const { admin, list, row } = await openList(page);
  await goTo(page, "row-900");
  // A form has its controls as properties, by their names.
  await row("row-900").evaluate((element) => {
    const names = ["focus", "addEventListener", "removeEventListener"];
    names.push("matches", "closest", "checkVisibility");
    const controls = names.map((name) => `<input name="${name}">`).join("");
    element.insertAdjacentHTML("afterbegin", `<form tabindex="0">${controls}</form>`);
  });
  const reveal = () =>
    list.evaluate((host: TurboVirtualListElement) =>
      Promise.race([
        host.reveal("row-900", { focus: true }).then((found) => found?.id),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 1000)),
      ]),
    );
  expect(await reveal()).toBe("row-900");
  await expect(row("row-900").locator("form")).toBeFocused();
  // Again, now that the form is the active element.
  expect(await reveal()).toBe("row-900");
  await expect(row("row-900").locator("form")).toBeFocused();
  // An update of another row asks what has focus, too.
  await admin("bump", { id: "row-901" });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate("row-901"));
  await expect(row("row-901").locator(".t")).toHaveText("cards row-901 rev 1");
  expect(errors).toEqual([]);
});

test("reveal with focus settles before a listener reveals another row", async ({ page }) => {
  const { list } = await openList(page);
  const [first, second] = await list.evaluate(async (host: TurboVirtualListElement) => {
    const bounded = (found: Promise<HTMLElement | null>) =>
      Promise.race([
        found.then((row) => row?.id ?? null),
        new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 5000)),
      ]);
    let another: Promise<HTMLElement | null> | undefined;
    // Runs inside the call that focuses the row, so while the first reveal is being settled.
    const revealAnother = ({ target }: FocusEvent) => {
      if ((target as Element).id !== "row-900") return;
      document.removeEventListener("focus", revealAnother, { capture: true });
      another = host.reveal("row-500");
    };
    document.addEventListener("focus", revealAnother, { capture: true });
    const first = await bounded(host.reveal("row-900", { focus: true }));
    return [first, another ? await bounded(another) : "not revealed"];
  });
  expect(first).toBe("row-900");
  expect(second).toBe("row-500");
  await expectPlace(page, "row-500", 0);
});

test("reveal with focus resolves when focusing the row throws", async ({ page }) => {
  const { list } = await openList(page);
  await goTo(page, "row-900");
  const [found, reported] = await list.evaluate(async (host: TurboVirtualListElement) => {
    const failure = new Error("This row cannot be focused");
    let reported = 0;
    window.addEventListener("error", (event) => {
      if (event.error !== failure) return;
      reported++;
      event.preventDefault();
    });
    document.getElementById("row-900")!.focus = () => {
      throw failure;
    };
    const found = await Promise.race([
      host.reveal("row-900", { focus: true }).then((row) => row?.id ?? null),
      new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 5000)),
    ]);
    return [found, reported] as const;
  });
  expect(found).toBe("row-900");
  expect(reported).toBe(1);
});

for (const align of ["center", "end"] as const) {
  test(`reveal aligns the row to the ${align} of the viewport @pixel-ratio`, async ({ page }) => {
    const { list, row } = await openList(page, { kind: "thread" });
    await reveal(page, "row-252", { align });
    await expect
      .poll(async () => {
        const viewport = (await list.boundingBox())!;
        const box = (await row("row-252").boundingBox())!;
        const above = box.y - viewport.y;
        const below = viewport.height - above - box.height;
        return Math.abs(align === "center" ? above - below : below);
      })
      .toBeLessThanOrEqual(1);
  });
}

for (const align of ["center", "end"] as const) {
  test(`reveal aligns a row taller than the viewport to its ${align} @pixel-ratio`, async ({
    page,
  }) => {
    const { list, row } = await openList(page, { kind: "thread" });
    // Mounted, and at the top already: only the alignment is left to move it.
    await goTo(page, "row-252");
    await row("row-252").evaluate((element: HTMLElement) => {
      element.style.minHeight = "800px";
    });
    await reveal(page, "row-252", { align });
    const sides = async () => {
      const viewport = (await list.boundingBox())!;
      const box = (await row("row-252").boundingBox())!;
      const above = box.y - viewport.y;
      return {
        above,
        below: viewport.height - above - box.height,
        spare: viewport.height - box.height,
      };
    };
    const tolerance = (await roundsPlaces(page)) ? 2 : 1;
    await expect
      .poll(async () => {
        const { above, below } = await sides();
        return Math.abs(align === "center" ? above - below : below);
      })
      .toBeLessThanOrEqual(tolerance);
    const { above, spare } = await sides();
    expect(spare).toBeLessThan(0);
    expect(above).toBeLessThan(-1);
  });
}

test("reveal leaves the end of a thread", async ({ page }) => {
  const { list, row } = await openList(page, { kind: "thread" });
  await expect(row("row-500")).toBeInViewport();
  // Mounted already, so nothing but the reveal itself moves the reader.
  await reveal(page, "row-495");
  await expectPlace(page, "row-495", 0);
  await list.evaluate((host) => {
    host.style.height = "500px";
  });
  await expect.poll(() => list.evaluate((host) => host.clientHeight)).toBe(500);
  await expectPlace(page, "row-495", 0);
});

test("a row that cannot reach the top is revealed and then let go", async ({ page }) => {
  const { list, row } = await openList(page);
  expect(await reveal(page, "row-2000")).toMatchObject({ id: "row-2000" });
  await expect(row("row-2000")).toBeInViewport();
  await list.evaluate((host) => {
    host.scrollTop -= 3000;
  });
  await expect(row("row-2000")).not.toBeAttached();
});

test("a focused row stays mounted when scrolled away", async ({ page }) => {
  const { row } = await openList(page);
  await goTo(page, "row-264");
  const input = row("row-265").locator("input");
  await input.focus();
  await wheelAway(page);
  await expect(row("row-265")).toBeAttached();
  await expect(input).toBeFocused();
  await page.keyboard.type("draft");
  await expect(input).toHaveValue("draft");
});

test("a pinned row stays mounted", async ({ page }) => {
  const { list, row } = await openList(page);
  await row("row-10").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  await wheelAway(page);
  await expect(row("row-10")).toBeAttached();
  await expect(row("row-11")).not.toBeAttached();

  await goTo(page, "row-1");
  await list.evaluate((host) => host.setAttribute("pin", "[data-keep]"));
  await row("row-12").evaluate((element) => element.setAttribute("data-keep", ""));
  await wheelAway(page);
  await expect(row("row-12")).toBeAttached();
  await expect(row("row-10")).not.toBeAttached();
});

test("a pinned row is updated once it is no longer pinned", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  await row("row-1").evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
  await admin("bump", { id: "row-1" });
  await admin("bump", { id: "row-2" });
  // Assigning a source requests the rows again.
  await list.evaluate((host: TurboVirtualListElement) => {
    host.source = null;
  });
  await expect(row("row-2").locator(".t")).toHaveText("cards row-2 rev 1");
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 0");
  await row("row-1").evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 1");
});

test("moving focus inside a row does not update it", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  const input = row("row-1").locator("input");
  await input.focus();
  await page.keyboard.type("draft");
  await admin("bump", { id: "row-1" });
  await admin("bump", { id: "row-2" });
  await list.evaluate((host: TurboVirtualListElement) => {
    host.source = null;
  });
  await expect(row("row-2").locator(".t")).toHaveText("cards row-2 rev 1");
  await row("row-1").locator("button").focus();
  await expect(input).toHaveValue("draft");
  await row("row-2").locator("button").focus();
  await expect(row("row-1").locator(".t")).toHaveText("cards row-1 rev 1");
});

test("the place is tracked while scrolling inside the mounted range", async ({ page }) => {
  const { list } = await openList(page);
  await goTo(page, "row-264", 30);
  const recorded = await list.evaluate(async (host: TurboVirtualListElement) => {
    for (const px of [7, 5]) {
      const scrolled = new Promise((resolve) => {
        host.addEventListener("scroll", resolve, { once: true });
      });
      host.scrollTop += px;
      await scrolled;
    }
    return host.place;
  });
  expect(recorded?.key).toBe("row-264");
  expect(Math.abs(recorded!.offset - 42)).toBeLessThanOrEqual(1);
});

test("the place is tracked on 1px scrolls", async ({ page }) => {
  const { list } = await openList(page);
  await goTo(page, "row-264", 30);
  await expect
    .poll(() =>
      list.evaluate((host: TurboVirtualListElement) => Math.abs((host.place?.offset ?? 0) - 30)),
    )
    .toBeLessThanOrEqual(1);
  const before = await list.evaluate((host: TurboVirtualListElement) => host.place);
  const after = await list.evaluate(async (host: TurboVirtualListElement) => {
    const scrolled = new Promise((resolve) => {
      host.addEventListener("scroll", resolve, { once: true });
    });
    host.scrollTop += 1;
    await scrolled;
    return host.place;
  });
  expect(after?.key).toBe("row-264");
  expect(after!.offset).toBeCloseTo(before!.offset + 1, 0);
});

for (const by of ["another reveal", "the wheel"] as const) {
  test(`a superseded reveal resolves null: ${by}`, async ({ page }) => {
    const { admin, heldRequests, list } = await openList(page);
    await admin("hold");
    const first = reveal(page, "row-900", { focus: true });
    await heldRequests(PAGES_AROUND_ROW_900);
    if (by === "the wheel") {
      await list.hover({ position: { x: 5, y: 300 } });
      await page.mouse.wheel(0, 10);
      expect(await first).toBeNull();
      await admin("release");
    } else {
      const second = reveal(page, "row-1500");
      expect(await first).toBeNull();
      await admin("release");
      expect(await second).toMatchObject({ id: "row-1500" });
    }
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  });
}

/** Has the next event of `type` reveal each of `keys` from a listener that it reaches first. */
const revealDuring = (page: Page, type: string, keys: string[]) =>
  page.evaluate(
    ([type, keys]) => {
      document.addEventListener(
        type,
        (event) => {
          // Or the key would scroll the list, which is the reader taking over.
          event.preventDefault();
          const host = document.querySelector<TurboVirtualListElement>("#list")!;
          window.revealed = Promise.all(
            keys.map(async (key) => (await host.reveal(key))?.id ?? null),
          );
        },
        { capture: true, once: true },
      );
    },
    [type, keys] as const,
  );

/** What the reveals of {@link revealDuring} resolved with, as ids. */
const revealedDuring = (page: Page) => page.evaluate(() => window.revealed);

const takeovers: Record<string, (page: Page) => Promise<void>> = {
  keydown: (page) => page.keyboard.press("End"),
  pointerdown: (page) => page.mouse.click(200, 300),
};
for (const [type, act] of Object.entries(takeovers)) {
  test(`a reveal from a ${type} listener is not canceled by that event`, async ({ page }) => {
    const { row } = await openList(page);
    await row("row-1").focus();
    await revealDuring(page, type, ["row-900"]);
    await act(page);
    expect(await revealedDuring(page)).toEqual(["row-900"]);
    await expectPlace(page, "row-900", 0);
  });
}

/**
 * Opens a feed of six rows whose last row loads only when the function that is answered
 * is called. Until then the list is too short for row-2, which is in the markup, to
 * reach the top: a reveal of it settles at once, and its place is held for the row to come.
 */
async function openShortFeed(page: Page) {
  let load!: () => void;
  const held = new Promise<void>((resolve) => {
    load = resolve;
  });
  await page.route(
    (url) => url.pathname === "/rows",
    async (route) => {
      await held;
      await route.continue();
    },
  );
  const fixture = await openList(page, { kind: "feed", n: 6, pageSize: 5 });
  await expect(fixture.row("row-2")).toBeAttached();
  await fixture.row("row-6").focus();
  return { ...fixture, load };
}

/** Lets the last row of {@link openShortFeed} load, and answers the top row once it has. */
async function topRowOnceLoaded(page: Page, load: () => void) {
  load();
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect(page.locator("#row-1 .t")).toBeAttached();
  return (await place(page))?.key;
}

for (const [type, act] of Object.entries(takeovers)) {
  test(`a place held after a reveal from a ${type} listener outlasts that event`, async ({
    page,
  }) => {
    const { load } = await openShortFeed(page);
    await revealDuring(page, type, ["row-2"]);
    await act(page);
    expect(await revealedDuring(page)).toEqual(["row-2"]);
    load();
    await expectPlace(page, "row-2", 0);
  });
}

test("a place held after a reveal from a keydown listener is let go at the next key", async ({
  page,
}) => {
  const { load } = await openShortFeed(page);
  await revealDuring(page, "keydown", ["row-2"]);
  await page.keyboard.press("End");
  expect(await revealedDuring(page)).toEqual(["row-2"]);
  await page.keyboard.press("Shift");
  expect(await topRowOnceLoaded(page, load)).not.toBe("row-2");
});

test("a place held after a reveal outside any event is let go at the next key", async ({
  page,
}) => {
  const { load } = await openShortFeed(page);
  expect(await reveal(page, "row-2")).toMatchObject({ id: "row-2" });
  await page.keyboard.press("Shift");
  expect(await topRowOnceLoaded(page, load)).not.toBe("row-2");
});

test("the later of two reveals from one keydown listener wins", async ({ page }) => {
  const { row } = await openList(page);
  await row("row-1").focus();
  await revealDuring(page, "keydown", ["row-900", "row-1500"]);
  await page.keyboard.press("End");
  expect(await revealedDuring(page)).toEqual([null, "row-1500"]);
  await expectPlace(page, "row-1500", 0);
});

test("a reveal from a keydown listener resolves null at the next key", async ({ page }) => {
  const { admin, heldRequests, row } = await openList(page);
  await row("row-1").focus();
  await admin("hold");
  await revealDuring(page, "keydown", ["row-900"]);
  await page.keyboard.press("End");
  await heldRequests(PAGES_AROUND_ROW_900);
  expect(
    await page.evaluate(() => Promise.race([window.revealed, Promise.resolve("pending")])),
  ).toBe("pending");
  // A key that scrolls nothing, so that only the event can tell.
  await page.keyboard.press("Shift");
  expect(await revealedDuring(page)).toEqual([null]);
  await admin("release");
});

test("a key in the document that adopted the list cancels a reveal", async ({ page }) => {
  const { list, admin } = await openList(page, { turbo: false });
  await admin("hold");
  await list.evaluate((host: TurboVirtualListElement) => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    host.style.cssText = "display: block; height: 300px; overflow: auto";
    host.tabIndex = -1;
    frame.contentDocument!.body.append(host);
    host.focus();
    // The original page has been open a minute longer than the frame.
    const now = performance.now.bind(performance);
    performance.now = () => now() + 60_000;
    window.revealed = host.reveal("row-900").then((row) => [row?.id ?? null]);
  });
  await expect.poll(async () => (await admin("state")).held).toBeGreaterThan(0);
  const result = () =>
    page.evaluate(() => Promise.race([window.revealed, Promise.resolve("pending" as const)]));
  try {
    expect(await result()).toBe("pending");
    await page.keyboard.press("Shift");
    await expect.poll(result).toEqual([null]);
  } finally {
    await admin("release");
  }
});

/** Each with the count and the version of the list once the server has let go of row-900. */
const endings: Record<
  string,
  (host: TurboVirtualListElement, next: readonly [count: string, version: string]) => void
> = {
  "the list disconnects": (host) => host.remove(),
  "src changes": (host) => host.setAttribute("src", `${host.getAttribute("src")}&other=1`),
  "its key leaves the list": (host, [count, version]) => {
    host.setAttribute("count", count);
    host.setAttribute("version", version);
  },
};
for (const [name, end] of Object.entries(endings)) {
  test(`a reveal resolves null when ${name}`, async ({ page }) => {
    const { admin, heldRequests, list } = await openList(page);
    await admin("hold");
    const revealed = reveal(page, "row-900");
    await heldRequests(PAGES_AROUND_ROW_900);
    const { count, version } = await admin("remove", { id: "row-900" });
    await list.evaluate(end, [String(count), version] as const);
    expect(await revealed).toBeNull();
    await admin("release");
  });
}

test("a reveal resolves null when its page fails or lacks the row", async ({ page }) => {
  const { admin } = await openList(page);
  await admin("fail", { count: PAGES_AROUND_ROW_900 });
  expect(await reveal(page, "row-900")).toBeNull();
  // Known to have failed by now, so there is no request to wait for.
  expect(await reveal(page, "row-901")).toBeNull();
  await admin("remove", { id: "row-1500" });
  expect(await reveal(page, "row-1500")).toBeNull();
});

test("a reveal finds a row that is held although its page failed", async ({ page }) => {
  const { admin, row } = await openList(page, { kind: "thread" });
  await expect(row("row-500")).toBeInViewport();
  await admin("fail", { count: 1 });
  // On the same page as row-475, which the server rendered inline.
  expect(await reveal(page, "row-460")).toBeNull();
  await toEnd(page);
  await expect(row("row-475")).not.toBeAttached();

  expect(await reveal(page, "row-475", { focus: true })).toMatchObject({ id: "row-475" });
  await expect(row("row-475")).toBeFocused();
  await expectPlace(page, "row-475", 0);
});

test("a reveal in the same task as a scroll is not canceled by it", async ({ page }) => {
  const { list } = await openList(page);
  const id = await list.evaluate(async (host: TurboVirtualListElement) => {
    host.scrollTop += 50;
    return (await host.reveal("row-900"))?.id;
  });
  expect(id).toBe("row-900");
  await expectPlace(page, "row-900", 0);
});

test("scrolling in an animation frame right after a reveal is not undone", async ({ page }) => {
  const { list } = await openList(page);
  await list.evaluate(async (host: TurboVirtualListElement) => {
    const frame = () => new Promise(requestAnimationFrame);
    let settled = false;
    // Asks for each frame ahead of virtual-core, so it scrolls before that has its turn,
    // and the event of the scroll comes only after both.
    const scrolled = new Promise<void>((resolve) => {
      const step = () => {
        if (!settled) return void requestAnimationFrame(step);
        host.scrollTop += 30;
        resolve();
      };
      requestAnimationFrame(step);
    });
    await host.reveal("row-264");
    settled = true;
    await scrolled;
    // As many as virtual-core goes on for, and some more.
    for (let i = 0; i < 5; i++) await frame();
  });
  await expectPlace(page, "row-264", 30);
});

test("scrolling after a reveal that settles before its scroll event is not undone", async ({
  page,
}) => {
  const { list } = await openList(page);
  // As high as placeholders, but for two rows that mount once the reveal has scrolled.
  await page.addStyleTag({
    content: "#rows > li { height: 88px } #rows > :is(#row-264, #row-265) { height: 138px }",
  });
  const settledBeforeEvent = await list.evaluate(async (host: TurboVirtualListElement) => {
    const frame = () => new Promise(requestAnimationFrame);
    const server = host.source!;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    // The page of rows 257 to 288, held back once it has arrived.
    const arrived = new Promise<void>((resolve) => {
      host.source = {
        async load(request) {
          const page = await server.load(request);
          if (request.offset === 256) {
            resolve();
            await gate;
          }
          return page;
        },
        locate: (request) => server.locate!(request),
      };
    });
    host.scrollTop = 270 * 88 + 40;
    await arrived;
    // Past the time after which virtual-core takes the scrolling to have ended.
    await new Promise((resolve) => setTimeout(resolve, 300));

    let settled = false;
    let events = 0;
    host.addEventListener("scroll", () => events++);
    // Asks for each frame ahead of virtual-core, as in the test above.
    const scrolled = new Promise<void>((resolve) => {
      const step = () => {
        if (!settled) return void requestAnimationFrame(step);
        host.scrollTop += 30;
        resolve();
      };
      requestAnimationFrame(step);
    });
    // Mounted above the view, as a placeholder that nobody knows the row of.
    const revealed = host.reveal("row-269");
    open();
    await revealed;
    settled = true;
    const before = events === 0;
    await scrolled;
    for (let i = 0; i < 5; i++) await frame();
    return before;
  });
  expect(settledBeforeEvent).toBe(true);
  await expectPlace(page, "row-269", 30);
});

for (const hidden of [false, true]) {
  const name = hidden ? "a reveal in a list hidden after" : "a reveal after";
  test(`${name} a little scrolling is not canceled by it`, async ({ page }) => {
    const { list } = await openList(page);
    await list.hover({ position: { x: 5, y: 300 } });
    // In the page, as rendering once the scrolling has ended would hide the mistake.
    await list.evaluate((host: TurboVirtualListElement, hidden) => {
      const revealed = new Promise<string | undefined>((resolve) => {
        const listener = async () => {
          if (host.scrollTop < 30) return;
          host.removeEventListener("scroll", listener);
          if (hidden) host.style.display = "none";
          const row = host.reveal("row-900");
          host.style.display = "";
          resolve((await row)?.id);
        };
        host.addEventListener("scroll", listener);
      });
      Object.assign(window, { revealed });
    }, hidden);
    for (let step = 1; step <= 3; step++) {
      await page.mouse.wheel(0, 10);
      // One event for each step: only the first makes the element render.
      if (step < 3) {
        await expect.poll(() => list.evaluate((host) => host.scrollTop)).toBe(step * 10);
      }
    }
    const id = await page.evaluate(() => (window as unknown as { revealed: unknown }).revealed);
    expect(id).toBe("row-900");
    await expectPlace(page, "row-900", 0);
  });
}

test("a reveal waits for a hidden list to be shown", async ({ page }) => {
  const { list } = await openList(page);
  await list.evaluate((host) => {
    host.style.display = "none";
  });
  const revealed = reveal(page, "row-900");
  await list.evaluate((host) => {
    host.style.display = "";
  });
  expect(await revealed).toMatchObject({ id: "row-900" });
  await expectPlace(page, "row-900", 0);
});

test("a pin added by the application counts at once", async ({ page }) => {
  const { list, row } = await openList(page);
  await goTo(page, "row-264");
  await list.evaluate((host) => {
    document.getElementById("row-270")!.setAttribute("data-turbo-virtual-pin", "");
    host.scrollTop += 60_000;
  });
  await expect.poll(() => rowNumber(page)).toBeGreaterThan(900);
  await expect(row("row-270")).toBeAttached();
});

for (const [where, long] of [
  ["in view", true],
  ["scrolled away", true],
  ["in view", false],
  ["scrolled away", false],
] as const) {
  test(`a hidden list keeps its pinned editor: ${where}, ${long ? "long" : "briefly"}`, async ({
    page,
  }) => {
    // Time still passes by itself; this allows skipping ahead.
    if (long) await page.clock.install();
    const { row } = await openList(page);
    await goTo(page, "row-264", 30);
    const input = row("row-265").locator("input");
    await input.focus();
    await page.keyboard.type("draft");
    await input.evaluate((element) => Object.assign(element, { original: true }));
    if (where === "scrolled away") await wheelAway(page);
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    const before = (await place(page))!;

    // Hidden while virtual-core still has to read the offset once more, which it does
    // some time after a scroll.
    await setDisplay(page, "none", long ? 1 : 0);
    if (long) {
      await page.clock.runFor(10_000);
      await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    }
    await setDisplay(page, "");
    await expectPlace(page, before.key, before.offset + (long ? 1 : 0));
    // Renders again, by which time hiding has taken the focus.
    await page.locator("#list").evaluate((host) => {
      host.scrollTop += 2000;
    });
    await expect.poll(async () => (await place(page))?.key).not.toBe(before.key);
    await expect(input).toHaveValue("draft");
    expect(await input.evaluate((element) => "original" in element)).toBe(true);
  });
}

test("a hidden list keeps its held editor when its content has changed", async ({ page }) => {
  // Time still passes by itself; this allows skipping ahead.
  await page.clock.install();
  const { admin, list, row } = await openList(page);
  await goTo(page, "row-264", 30);
  const input = row("row-265").locator("input");
  await input.focus();
  await page.keyboard.type("draft");
  await input.evaluate((element) => Object.assign(element, { original: true }));
  await setDisplay(page, "none", 1);
  await page.clock.runFor(10_000);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  await admin("bump", { id: "row-265" });
  await admin("bump", { id: "row-266" });
  await setDisplay(page, "");
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  // On the same page as row-265.
  await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 1");
  await expect(row("row-265").locator(".t")).toHaveText("cards row-265 rev 0");
  await expect(input).toHaveValue("draft");
  expect(await input.evaluate((element) => "original" in element)).toBe(true);
});

test("a row growing above the viewport does not move the reader @pixel-ratio", async ({ page }) => {
  const { row } = await openList(page);
  await goTo(page, "row-264", 30);
  await row("row-262").evaluate((element) => {
    element.style.minHeight = "300px";
  });
  await expect.poll(async () => (await row("row-262").boundingBox())?.height).toBe(300);
  await expectPlace(page, "row-264", 30);
});

// Rows of the feed are about 45 to 355 px high, and 180 px as placeholders. In all, the rows
// mounted above the edge differ from that by more than the 60 px from the edge to the next row.
// Nobody knows the row that the edge is in: the reader stays as far into it as they are, 120 px.
for (const [than, key, atEdge] of [
  // The 6 rows above are 375 px higher in all, and row-232 is about 135 px lower.
  ["higher", "row-232", "row-233"],
  // The 5 rows above row-235 are about 245 px lower in all, and row-235, at the edge, 85 px higher.
  ["lower", "row-234", "row-235"],
] as const) {
  test(`rows that load above, ${than} than the estimate, do not move the reader @pixel-ratio`, async ({
    page,
  }) => {
    const { admin, list, row } = await openList(page, { kind: "feed" });
    await admin("hold");
    await showRow(page, 500 - Number(key.replace("row-", "")) + 1);
    await list.evaluate((host) => {
      host.scrollTop -= 60;
    });
    await expectPlace(page, key, -60);

    await admin("release");
    await expect(row(key)).toBeAttached();
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    await expectPlace(page, atEdge, 120);
  });
}

test("rows that load during the scroll event keep the reader's place @pixel-ratio", async ({
  page,
}) => {
  const { list, row } = await openList(page, { kind: "feed" });
  const scroll = await list.evaluateHandle((host: TurboVirtualListElement) => {
    // Reconnect with a listener just after the list's first scroll listener.
    // A page can settle between listeners, before the next one sees the scroll.
    let release: (() => void) | undefined;
    const add = host.addEventListener.bind(host);
    host.addEventListener = (...args: Parameters<typeof add>) => {
      add(...args);
      if (args[0] === "scroll") {
        host.addEventListener = add;
        add("scroll", () => release?.());
      }
    };
    host.parentElement!.insertBefore(host, host.nextSibling);

    const server = host.source!;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const arrived = new Promise<void>((resolve) => {
      host.source = {
        async load(request) {
          const page = await server.load(request);
          if (page.rows.some((row) => row.key === "row-232")) {
            resolve();
            await gate;
          }
          return page;
        },
      };
    });
    return async () => {
      await arrived;
      release = open;
      host.scrollTop -= 60;
    };
  });

  // The feed counts down from 500. Put the placeholder for row-232 at the top.
  await showRow(page, 269);
  await scroll.evaluate((run) => run());
  await expect(row("row-232")).toBeAttached();
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  // In the row that the edge is in, 120 px of whose placeholder were above it.
  await expectPlace(page, "row-233", 120);
});

test("rows that grow in one render, above and at the edge, do not move the reader @pixel-ratio", async ({
  page,
}) => {
  const { list } = await openList(page);
  await goTo(page, "row-264", 30);
  await list.evaluate((host: TurboVirtualListElement) => {
    for (const id of ["row-262", "row-263", "row-264"]) {
      document.getElementById(id)!.style.minHeight = "300px";
    }
    // Renders at once, before the element hears of the new heights.
    host.retry();
  });
  await expectPlace(page, "row-264", 30);
});

/**
 * Has the pages that are opened from now on zoomed by CSS. Skips the test in a browser that
 * does not tell the zoom, where it is not supported: WebKit on Linux, as in CI, is one.
 */
async function zoomPages(page: Page, zoom: number): Promise<void> {
  const tellsZoom = await page.evaluate(() => "currentCSSZoom" in Element.prototype);
  test.skip(!tellsZoom, "The browser has no currentCSSZoom");
  await page.addInitScript((zoom) => {
    document.addEventListener("DOMContentLoaded", () => {
      document.documentElement.style.zoom = `${zoom}`;
    });
  }, zoom);
}

for (const [zoom, scroller] of [
  [0.9, undefined],
  [1.1, undefined],
  [1.1, "outer"],
] as const) {
  test(`a reveal and the place are kept at zoom ${zoom}: ${scroller ?? "own"} scroller`, async ({
    page,
  }) => {
    await zoomPages(page, zoom);
    const { list, row } = await openList(page, scroller ? { scroller } : {});
    const view = scroller ? page.locator("#scroller") : list;
    // Within 2 px on the screen, as WebKit scrolls by whole px of the zoomed page.
    /** Px on the screen from the top of the view to the row's, and from its bottom to the row's. */
    const distances = async (id: string) => {
      const viewport = (await view.boundingBox())!;
      const box = (await row(id).boundingBox())!;
      const above = box.y - viewport.y;
      return { above, below: viewport.height - above - box.height };
    };

    await reveal(page, "row-264", { align: "center" });
    await expect
      .poll(async () => {
        const { above, below } = await distances("row-264");
        return Math.abs(above - below);
      })
      .toBeLessThanOrEqual(4);
    await reveal(page, "row-600", { align: "end" });
    await expect
      .poll(async () => Math.abs((await distances("row-600")).below))
      .toBeLessThanOrEqual(2);
    await reveal(page, "row-900");
    await expect
      .poll(async () => Math.abs((await distances("row-900")).above))
      .toBeLessThanOrEqual(2);

    await view.evaluate((element) => {
      element.scrollTop += 30;
    });
    await expect
      .poll(async () => Math.abs((await distances("row-900")).above + 30 * zoom))
      .toBeLessThanOrEqual(2);
    await row("row-898").evaluate((element) => {
      element.style.minHeight = "300px";
    });
    await expect
      .poll(async () => (await row("row-898").boundingBox())?.height)
      .toBeCloseTo(300 * zoom, 0);
    await expect
      .poll(async () => Math.abs((await distances("row-900")).above + 30 * zoom))
      .toBeLessThanOrEqual(2);
  });
}

/**
 * Scrolls by `px`, and makes a row 100 px higher in the same task or animation frame. In a
 * frame, the row is measured before the event of the scroll. Answers the place in between.
 */
const scrollAndGrow = (page: Page, when: "task" | "frame", px: number, id: string) =>
  page.locator("#list").evaluate(
    async (host, [when, px, id]) => {
      const frame = () => new Promise(requestAnimationFrame);
      if (when === "frame") await frame();
      host.scrollTop += px;
      const edge = host.getBoundingClientRect().top + host.clientTop;
      const top = [...host.querySelectorAll("#rows > *")].find(
        (row) => row.getBoundingClientRect().bottom > edge + 0.5,
      )!;
      const place = { key: top.id, offset: edge - top.getBoundingClientRect().top };
      const row = document.getElementById(id)!;
      row.style.minHeight = `${row.offsetHeight + 100}px`;
      for (let i = 0; i < 5; i++) await frame();
      return place;
    },
    [when, px, id] as const,
  );

for (const when of ["task", "frame"] as const) {
  test(`scrolling is kept when a row grows in the same ${when} @pixel-ratio`, async ({ page }) => {
    await openList(page);
    await goTo(page, "row-264", 30);
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    // In view before the scroll, and above the view after it.
    const { key, offset } = await scrollAndGrow(page, when, 300, "row-265");
    expect(key).not.toBe("row-264");
    await expectPlace(page, key, offset);
  });

  test(`leaving the end is kept when a row grows in the same ${when} @pixel-ratio`, async ({
    page,
  }) => {
    await openList(page, { kind: "thread" });
    await toEnd(page);
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    const { key, offset } = await scrollAndGrow(page, when, -300, "row-500");
    await expectPlace(page, key, offset);
  });
}

/** Opens a list that starts at a fraction of a pixel in its scroller, with rows of whole pixels. */
async function openAtFraction(page: Page, kind: "cards" | "feed", fraction: number, zoom = 1) {
  const fixture = await openList(page, { kind, scroller: "outer" });
  await fixture.admin("banner", { height: 21 + fraction });
  await page.reload();
  await page.addStyleTag({
    // The rows of the feed have a min-height of their own.
    content: `.summary { height: 30px } #rows > li { height: ${kind === "cards" ? 100 : 0}px }`,
  });
  const margin = await page.locator("#scroller").evaluate((scroller) => {
    const list = scroller.querySelector("#rows")!;
    return list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });
  expect((margin / zoom) % 1).toBe(fraction);
  return fixture;
}

// The scroller rounds each correction, so one by a fraction moves the edge among the rows.
for (const [name, more] of [
  ["", 0],
  [", after a change by a fraction", 0.375],
] as const) {
  test(`a row that ends a fraction below the edge counts as above it when it grows${name} @pixel-ratio`, async ({
    page,
  }) => {
    await openAtFraction(page, "cards", 0.25);
    await goTo(page, "row-264", 10);
    // By the reader, as virtual-core remembers the fraction of its own scrolling. Each event
    // comes before the next frame, and two scrolls in one frame would share one.
    const below = await page.locator("#scroller").evaluate(async (scroller) => {
      const frame = () => new Promise(requestAnimationFrame);
      const row = document.getElementById("row-264")!;
      const distance = () => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      await frame();
      scroller.scrollTop = Math.floor(scroller.scrollTop + distance());
      await frame();
      return distance();
    });
    expect(below).toBe(0.25);
    await page.locator("#list").evaluate((host: TurboVirtualListElement, more) => {
      document.getElementById("row-259")!.style.minHeight = `${140 + more}px`;
      document.getElementById("row-263")!.style.minHeight = "400px";
      // Renders at once, before the element hears of the new heights.
      host.retry();
    }, more);
    await expectPlace(page, "row-264", 0);
  });
}

for (const [name, more] of [
  ["", 0],
  [", after a change by a fraction", 0.625],
] as const) {
  test(`a row that starts a fraction above the edge stays when it loads${name} @pixel-ratio`, async ({
    page,
  }) => {
    const { admin, row } = await openAtFraction(page, "feed", 0.75);
    // The row above it, which loads with it.
    await page.addStyleTag({
      content: `#rows > #row-234 { min-height: ${310 + more}px !important }`,
    });
    await admin("hold");
    const scroller = page.locator("#scroller");
    await scroller.evaluate((scroller) => {
      scroller.scrollTop = 267 * 180;
    });
    // Row-233, which is 175 px higher than its placeholder.
    const placeholder = page.locator('#rows > .placeholder[data-index="267"]');
    await placeholder.evaluate((row) => {
      const scroller = row.closest("#scroller")!;
      const below = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scroller.scrollTop = Math.ceil(scroller.scrollTop + below);
    });
    await expectPlace(page, "row-233", 0);

    await admin("release");
    await expect(row("row-233")).toBeAttached();
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    await expectPlace(page, "row-233", 0);
  });
}

test("a row that ends a fraction below the edge counts as above it on a zoomed page", async ({
  page,
}) => {
  await zoomPages(page, 2);
  // Less than half a px of the list, and more than half a px on the screen.
  const { admin, refresh, row } = await openAtFraction(page, "cards", 0.375, 2);
  await reveal(page, "row-264");
  const distance = () =>
    row("row-264").evaluate((element) => {
      const scroller = element.closest("#scroller")!;
      return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    });
  // By the reader, in an event of its own, so that this is the place and not the reveal's.
  await page.locator("#scroller").evaluate(async (scroller) => {
    const row = document.getElementById("row-264")!;
    scroller.scrollTop += 10;
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    const below = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop = Math.floor(scroller.scrollTop + below / 2);
  });
  await expect.poll(distance).toBeCloseTo(0.75, 1);
  // The row above it. Were that the reader's place, row-264 would take over how far it is
  // scrolled past, which is its whole height.
  await admin("remove", { id: "row-263" });
  await refresh();
  await expect(row("row-263")).not.toBeAttached();
  await expect.poll(async () => Math.abs(await distance())).toBeLessThanOrEqual(2);
});

test("a row that ends half a pixel below the edge counts as above it at any zoom", async ({
  page,
  browserName,
}) => {
  // Its heights have other fractions, with which the row ends further down, in view.
  test.skip(browserName === "firefox", "Firefox does not have the row end at half a pixel");
  await zoomPages(page, 1.5);
  const { list } = await openList(page);
  // 96.625 px on the screen. In px of the list that has no exact number, and six of them add
  // up to a little more than the 386.5 they are.
  await page.addStyleTag({ content: "#rows > li { height: 64.4167px }" });
  const rowAt = (index: number) => page.locator(`#rows > li[data-index="${index}"]`);
  await expect.poll(async () => (await rowAt(6).boundingBox())?.height).toBeCloseTo(96.625, 1);
  await list.evaluate(async (host) => {
    const frames = async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    };
    // The element hears of the new heights first.
    await frames();
    const row = host.querySelector('#rows > [data-index="6"]')!;
    const below = (row.getBoundingClientRect().top - host.getBoundingClientRect().top) / 1.5;
    host.scrollTop = Math.floor(host.scrollTop + below);
    await frames();
  });
  const distance = async () => (await rowAt(6).boundingBox())!.y - (await list.boundingBox())!.y;
  const before = await distance();
  expect(before).toBeCloseTo(0.75, 2);
  await rowAt(5).evaluate((element) => {
    element.style.height = "264.4167px";
  });
  await expect.poll(async () => (await rowAt(5).boundingBox())?.height).toBeCloseTo(396.625, 1);
  await expect.poll(async () => Math.abs((await distance()) - before)).toBeLessThanOrEqual(2);
});

test("the first row in view stays when a row at the edge grows after a reveal @pixel-ratio", async ({
  page,
}) => {
  await openAtFraction(page, "cards", 0.75);
  // The rows from 275 to 280 then fill the view but for 0.375 px, so that the reveal goes to
  // a fraction of a pixel. Most scrollers round it down, and virtual-core remembers it.
  await page.addStyleTag({ content: "#rows > #row-277 { height: 99.625px }" });
  await goTo(page, "row-280");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  const { below, rounds } = await page
    .locator("#list")
    .evaluate(async (host: TurboVirtualListElement) => {
      const frame = () => new Promise(requestAnimationFrame);
      await host.reveal("row-280", { align: "end" });
      // Its scroll event has come by then, but virtual-core still takes it to be scrolling.
      await frame();
      const row = document.getElementById("row-274")!;
      const scroller = host.closest("#scroller")!;
      const below = row.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top;
      const rounds = Number.isInteger(scroller.scrollTop);
      row.style.minHeight = "300px";
      // Renders at once, before the element hears of the new height.
      host.retry();
      return { below, rounds };
    });
  // More than half a pixel is in view, so the row is the first. In Firefox, which does not
  // round, it is less, so the next row is, and the scroller is where virtual-core has it.
  expect(below).toBeCloseTo(rounds ? 0.75 : 0.375, 1);
  if (rounds) await expectPlace(page, "row-274", 99.25);
  else await expectPlace(page, "row-275", -0.375);
});

test("a scroll from a row connecting during a render survives a height correction @pixel-ratio", async ({
  page,
}) => {
  const { list } = await openList(page, { tags: ["div", "scroll-row"], pageSize: 64 });
  await page.addStyleTag({ content: "scroll-row { display: block; height: 88px }" });
  await goTo(page, "row-280", 30);
  const scrolled = await list.evaluate((host: TurboVirtualListElement) => {
    let armed = false;
    customElements.define(
      "scroll-row",
      class extends HTMLElement {
        connectedCallback() {
          if (!armed) return;
          armed = false;
          host.scrollTop += 20;
          document.getElementById("row-279")!.style.height = "188px";
        }
      },
    );
    // Scroll by one row so the render mounts another row from the same page.
    armed = true;
    host.scrollTop += 88;
    host.retry();
    return !armed;
  });
  expect(scrolled).toBe(true);
  await expectPlace(page, "row-281", 50);
});

test("a render before the scroll event does not undo the scrolling", async ({ page }) => {
  const { row } = await openList(page);
  await goTo(page, "row-264", 30);
  await page.locator("#list").evaluate((host) => {
    // The pin causes the render, and the height a correction of the offset in it.
    const above = document.getElementById("row-262")!;
    above.setAttribute("data-turbo-virtual-pin", "");
    above.style.minHeight = "300px";
    host.scrollTop += 2000;
  });
  await expect.poll(async () => (await row("row-262").boundingBox())?.height).toBe(300);
  await expect.poll(() => rowNumber(page)).toBeGreaterThan(280);
});

for (const scroller of ["shared", "window"] as const) {
  test(`a reveal beside another list in one scroller: ${scroller}`, async ({ page }) => {
    await openList(page, { scroller, twin: true });
    // The first list measures rows on the way, and corrects the offset for them.
    await goTo(page, "t-row-100", 0, "list-2");
    await goTo(page, "row-900", 0);
    await goTo(page, "t-row-300", 0, "list-2");
  });

  test(`the later of two reveals in one scroller wins: ${scroller}`, async ({ page }) => {
    await openList(page, { scroller, twin: true });
    const found = await page.evaluate(() => {
      const [first, second] = ["list", "list-2"].map(
        (id) => document.getElementById(id) as TurboVirtualListElement,
      );
      return Promise.all([
        first!.reveal("row-900").then((row) => row?.id ?? null),
        second!.reveal("t-row-100").then((row) => row?.id ?? null),
      ]);
    });
    expect(found).toEqual([null, "t-row-100"]);
    await expectPlace(page, "t-row-100", 0, "list-2");
  });
}

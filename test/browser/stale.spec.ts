import { expect, test, type Page, type Route } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import {
  expectPlace,
  type Fixture,
  goTo,
  type ListOptions,
  openList as open,
  rowRequests,
  showRow,
} from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

/** An event of the element, as a listener on the document saw it. */
interface Seen {
  type: string;
  reason?: string;
  offset?: number;
  error?: string;
}

declare global {
  interface Window {
    seen: Seen[];
    /** How often Turbo has rendered the page or a frame. */
    renders: number;
    /** How often Turbo has finished loading a page. */
    loads: number;
    /** How many of Turbo's requests have been canceled. */
    canceled: number;
    /** How many visits Turbo has started. */
    visits: number;
    /** Whether each form submission that has ended was a success. */
    submitted: boolean[];
    /** Confirms a form, or sends what answers it. */
    answer(): void;
    /** Whether Turbo has had a response. */
    answered: boolean;
    /** Elements that a refresh has to keep. */
    kept: Element[];
    /** How many listeners tell the package what Turbo is doing. */
    activityListeners: number;
  }
}

const STALE_VERSION: Seen = { type: "turbo-virtual:stale", reason: "version" };

// The rows mounted around row-900 are on two pages, so each showing of them takes two requests.
const PAGES_AROUND_ROW_900 = 2;

const errors: Error[] = [];

test.beforeEach(({ page }) => {
  errors.length = 0;
  page.on("pageerror", (error) => errors.push(error));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

/** Opens a list that refreshes itself when it is stale. */
const openRecovering = (page: Page, options: ListOptions = {}) =>
  openList(page, { ...options, recover: true });

/** Records the element's events and Turbo's renders from now on. */
const watch = (page: Page) =>
  page.evaluate(() => {
    window.seen = [];
    window.renders = 0;
    window.loads = 0;
    window.submitted = [];
    window.canceled = 0;
    window.visits = 0;
    document.addEventListener("turbo:visit", () => window.visits++);
    document.addEventListener("turbo:before-fetch-request", ({ detail }) => {
      detail.fetchOptions.signal!.addEventListener("abort", () => window.canceled++);
    });
    document.addEventListener("turbo:load", () => window.loads++);
    document.addEventListener("turbo:submit-end", ({ detail }) => {
      window.submitted.push(detail.success);
    });
    document.addEventListener("turbo-virtual:stale", (event) => {
      const { reason } = (event as CustomEvent<{ reason: string }>).detail;
      window.seen.push({ type: event.type, reason });
    });
    document.addEventListener("turbo-virtual:error", (event) => {
      const { offset, error } = (event as CustomEvent<{ offset: number; error: unknown }>).detail;
      window.seen.push({ type: event.type, offset, error: (error as Error).message });
    });
    document.addEventListener("turbo:render", () => window.renders++);
    document.addEventListener("turbo:frame-render", () => window.renders++);
  });

const seen = (page: Page) => page.evaluate(() => window.seen);

const renders = (page: Page) => page.evaluate(() => window.renders);

/** The paths of the pages and frames requested from now on. */
function refreshRequests(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (["/", "/nested/list", "/frame", "/other"].includes(pathname)) paths.push(pathname);
  });
  return paths;
}

const text = ({ row }: Fixture, key: string) => row(key).locator(".t");

/** The host as the server renders it now, whatever the mode of the page. */
const hostHtml = (page: Page) =>
  page.evaluate(async () => {
    const source = await (await fetch(`/frame${location.search}`)).text();
    return new DOMParser().parseFromString(source, "text/html").querySelector("#list")!.outerHTML;
  });

test("a page with another version marks the list stale and reloads the frame", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  const requests = refreshRequests(page);
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  await goTo(page, "row-900");
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect(fixture.row("row-900")).toHaveAttribute("data-index", "900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 0");
  await expectPlace(page, "row-900", 0);
  expect(await seen(page)).toEqual([STALE_VERSION]);
  expect(requests).toEqual(["/frame"]);
});

test("removing a stale list from its frame prevents a page visit", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  await fixture.list.evaluate((host) => {
    host.addEventListener("turbo-virtual:stale", () => host.remove());
  });
  await goStale(page, fixture);
  expect(await page.evaluate(() => window.visits)).toBe(0);
  await expect(fixture.list).not.toBeAttached();
});

test("without a reloadable frame the page is refreshed", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  await goTo(page, "row-900");
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect(fixture.row("row-900")).toHaveAttribute("data-index", "900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 0");
  await expectPlace(page, "row-900", 0);
  await expect.poll(() => renders(page)).toBe(1);
  expect(await seen(page)).toEqual([STALE_VERSION]);
  expect(requests).toEqual(["/"]);
});

test("a page with a base URL is refreshed by a morph", async ({ page }) => {
  const fixture = await openRecovering(page, { base: true });
  await goTo(page, "row-264", 30);
  await fixture.row("row-265").focus();
  await watch(page);
  const requests = refreshRequests(page);
  const url = page.url();
  await page.evaluate(() => {
    window.kept = [...document.querySelectorAll("#list, #rows > li")];
  });
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  // Requests the rows in view, without scrolling.
  await invalidate(fixture);
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect.poll(() => renders(page)).toBe(1);
  await expect(fixture.row("row-265")).toHaveAttribute("data-index", "265");
  await expectPlace(page, "row-264", 30);
  await expect(fixture.row("row-265")).toBeFocused();
  // A page rendered or loaded anew would have others.
  expect(
    await page.evaluate(
      () => window.kept.length > 10 && window.kept.every((element) => element.isConnected),
    ),
  ).toBe(true);
  expect(page.url()).toBe(url);
  expect(await seen(page)).toEqual([STALE_VERSION]);
  expect(requests).toEqual(["/nested/list"]);
});

/**
 * Holds the next request for `path` until `release` is called.
 *
 * @param built - Whether the server answers right away, from its state at that time, and
 * only the response is held.
 */
async function holdNext(page: Page, path: string, { built = false } = {}) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const held = new Promise<void>((resolve) => (reached = resolve));
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      const response = built ? await route.fetch() : undefined;
      reached();
      await released;
      await (response ? route.fulfill({ response }) : route.fallback());
    },
    { times: 1 },
  );
  return { held, release };
}

/** Has the server answer `path` with the page as it is now, whatever changes later. */
async function freeze(page: Page, path: string, status = 200): Promise<void> {
  const body = await (await page.request.get(page.url())).text();
  await page.route(
    (url) => url.pathname === path,
    (route) => route.fulfill({ status, contentType: "text/html", body }),
  );
}

/** Scrolls to a row that a page of another version brings, which `reveal` would not answer. */
async function showStaleRow(page: Page, fixture: Fixture, n: number): Promise<void> {
  await showRow(page, n);
  // A page of another version is not shown: the list says that it is stale, and the row
  // comes with the refresh, if one is made.
  await expect
    .poll(async () => {
      const isStale = await fixture.list.evaluate((host: TurboVirtualListElement) => host.stale);
      return isStale || (await text(fixture, `row-${n}`).count()) > 0;
    })
    .toBe(true);
}

/** Has the list find out that it is stale, without scrolling. */
async function goStale(page: Page, fixture: Fixture): Promise<string> {
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  await invalidate(fixture);
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  return version;
}

/** Submits a form that is in no frame, or in a frame of its own beside the list. */
const submitForm = (
  page: Page,
  action: string,
  {
    confirm,
    framed = false,
    action: visit,
  }: { confirm?: string; framed?: boolean; action?: "advance" } = {},
) =>
  page.evaluate(
    ([action, confirm, framed, visit]) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      if (visit) form.dataset["turboAction"] = visit;
      if (confirm !== undefined) form.dataset["turboConfirm"] = confirm;
      const parent = framed ? document.createElement("turbo-frame") : document.body;
      parent.append(form);
      if (framed) {
        parent.id = "side";
        document.body.append(parent);
      }
      form.requestSubmit();
    },
    [action, confirm, framed, visit] as const,
  );

const canceled = (page: Page) => page.evaluate(() => window.canceled);

const visits = (page: Page) => page.evaluate(() => window.visits);

for (const mode of ["frame", "page"] as const) {
  test(`a stale list only says so by default (${mode})`, async ({ page }) => {
    const fixture = await openList(page, { mode });
    await watch(page);
    const requests = refreshRequests(page);
    const version = (await fixture.list.getAttribute("version"))!;
    await fixture.admin("move", { from: 1500, to: 10 });
    await showStaleRow(page, fixture, 900);
    await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
    // More pages of the other version.
    await showStaleRow(page, fixture, 600);
    expect(await seen(page)).toEqual([STALE_VERSION]);
    expect(requests).toEqual([]);
    expect(await visits(page)).toBe(0);
    await expect(fixture.list).toHaveAttribute("version", version);
  });

  test(`the application refreshes a stale list in place (${mode})`, async ({ page }) => {
    const fixture = await openList(page, { mode });
    await goTo(page, "row-264", 30);
    await watch(page);
    const requests = refreshRequests(page);
    const version = await goStale(page, fixture);
    expect(await visits(page)).toBe(0);
    await fixture.refresh();
    await expect(fixture.list).toHaveAttribute("version", version);
    await expect(fixture.row("row-264")).toHaveAttribute("data-index", "264");
    await expectPlace(page, "row-264", 30);
    expect(requests).toEqual([mode === "frame" ? "/frame" : "/"]);
    expect(await revealLog(page)).toEqual(["focus row-265", "row-265 at 265"]);
    await goTo(page, "row-900");
    await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 0");
    expect(await seen(page)).toEqual([STALE_VERSION]);
  });

  test(`a reveal does not wait for a refresh by default (${mode})`, async ({ page }) => {
    const fixture = await openList(page, { mode });
    const requests = refreshRequests(page);
    await fixture.admin("move", { from: 264, to: 270 });
    expect(await revealLog(page)).toEqual(["stale", "null"]);
    // Nobody could say where the row is, so the list has not moved; nor does the next reveal.
    await expect(fixture.row("row-265")).not.toBeAttached();
    expect(await revealLog(page)).toEqual(["null"]);
    await expect(page.locator("#rows > :focus")).toHaveCount(0);
    expect(requests).toEqual([]);
  });
}

test("a stale list says by default that a page has other rows", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { version } = await fixture.admin("remove", { id: "row-500" });
  await fixture.list.evaluate((host, version) => host.setAttribute("version", version), version);
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => seen(page)).toEqual([{ type: "turbo-virtual:stale", reason: "rows" }]);
  await showStaleRow(page, fixture, 1200);
  expect(requests).toEqual([]);
  expect(await visits(page)).toBe(0);
});

const activityListeners = (page: Page) => page.evaluate(() => window.activityListeners);

test("Turbo is not followed until a list is to refresh itself", async ({ page }) => {
  await page.addInitScript(() => {
    window.activityListeners = 0;
    // oxlint-disable-next-line typescript/unbound-method -- called on the document below
    const add = document.addEventListener;
    document.addEventListener = function (this: Document, ...args: Parameters<typeof add>) {
      // Turbo dispatches this one and does not listen for it.
      if (args[0] === "turbo:before-fetch-response") window.activityListeners++;
      return add.apply(this, args);
    } as typeof add;
  });
  const fixture = await openList(page);
  await fixture.admin("move", { from: 1500, to: 10 });
  await showStaleRow(page, fixture, 900);
  expect(await activityListeners(page)).toBe(0);
  await fixture.list.evaluate((host) => host.setAttribute("recover", "auto"));
  expect(await activityListeners(page)).toBe(1);
});

test("recover takes effect when a script sets it", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  const requests = refreshRequests(page);
  await fixture.list.evaluate((host) => host.setAttribute("recover", "auto"));
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit");
  await held;
  const version = await goStale(page, fixture);
  expect(requests).toEqual([]);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
  expect(requests).toEqual(["/"]);
});

test("a refresh waits for what a stale listener starts as it sets recover", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/other");
  await fixture.list.evaluate((host) => {
    host.addEventListener("turbo-virtual:stale", () => {
      host.setAttribute("recover", "auto");
      window.Turbo.visit("/other");
    });
  });
  const visits = () => page.evaluate(() => ({ made: window.visits, canceled: window.canceled }));
  await goStale(page, fixture);
  expect(await visits()).toEqual({ made: 1, canceled: 0 });
  await held;
  release();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
  // Nor does the list, which is gone, refresh the page that has come instead.
  expect(await visits()).toEqual({ made: 1, canceled: 0 });
  expect(requests).toEqual(["/other"]);
});

for (const isCanceled of [false, true]) {
  const name = isCanceled ? "was canceled" : "is under way";
  test(`new keys set by a script end the wait for a refresh that ${name}`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    const refresh = await holdNext(page, "/");
    const other = await holdNext(page, "/other");
    const start = Date.now();
    const version = await goStale(page, fixture);
    await refresh.held;
    if (isCanceled) {
      await page.evaluate(() => window.Turbo.visit("/other"));
      await other.held;
      expect(await page.evaluate(() => window.canceled)).toBe(1);
    }
    await fixture.admin("fail", { count: 1000 });
    const { keys } = await fixture.admin("state");
    const revealed = await fixture.list.evaluateHandle(
      (host: TurboVirtualListElement, [keys, version]) => {
        host.setAttribute("count", keys);
        host.setAttribute("version", version);
        // Undefined until the reveal has ended.
        const reveal: { result: string | null | undefined } = { result: undefined };
        // Once the new keys count. Its page fails, so only a refresh could still bring the row.
        queueMicrotask(async () => {
          reveal.result = (await host.reveal("row-1200"))?.id ?? null;
        });
        return reveal;
      },
      [String(keys.length), version] as const,
    );
    await expect
      .poll(async () => (await seen(page)).filter(({ type }) => type === "turbo-virtual:error"))
      .toContainEqual(expect.objectContaining({ offset: 1184 }));
    await expect.poll(() => revealed.evaluate(({ result }) => result)).toBeNull();
    // Before the list gives up waiting for a refresh, which ends the reveal as well.
    expect(Date.now() - start).toBeLessThan(10_000);
    refresh.release();
    other.release();
  });
}

test("a refresh that had to wait is not made once recover is gone", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit");
  await held;
  await goStale(page, fixture);
  await fixture.list.evaluate((host) => host.removeAttribute("recover"));
  release();
  await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([true]);
  await showStaleRow(page, fixture, 900);
  expect(requests).toEqual([]);
});

test("a stale list does not keep the reader from leaving", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/other");
  await page.evaluate(() => window.Turbo.visit("/other"));
  await held;
  await goStale(page, fixture);
  release();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
  // Nor does the list, which is gone, refresh the page that has come instead.
  expect(requests).toEqual(["/other"]);
});

/** What asks for `/submit`, which is answered with a stream, and can leave the page before that. */
const leavers: Record<string, (page: Page) => Promise<void>> = {
  "a form": (page) => submitForm(page, "/submit", { framed: true }),
  "a link that Turbo prefetches": (page) =>
    page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/submit";
      const parent = document.createElement("div");
      parent.id = "side";
      parent.append(link);
      document.body.append(parent);
      link.dispatchEvent(new MouseEvent("mouseenter"));
    }),
};
for (const [name, ask] of Object.entries(leavers)) {
  test(`the answer to ${name} that is gone does not end a visit`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    const requests = refreshRequests(page);
    const answer = await holdNext(page, "/submit");
    await ask(page);
    await answer.held;
    const visit = await holdNext(page, "/other");
    await page.evaluate(() => {
      document.querySelector("#side")!.remove();
      window.Turbo.visit("/other");
    });
    await visit.held;
    await goStale(page, fixture);
    await page.evaluate(() => {
      window.answered = false;
      document.addEventListener("turbo:before-fetch-response", () => (window.answered = true));
    });
    answer.release();
    await expect.poll(() => page.evaluate(() => window.answered)).toBe(true);
    visit.release();
    await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
    expect(requests).toEqual(["/other"]);
  });
}

test("a stale list does not abort a form submission", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit?to=/other");
  await held;
  await goStale(page, fixture);
  release();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  expect(requests).toEqual(["/other"]);
});

test("a refresh waits for a form submission that renders no page", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit");
  await held;
  const version = await goStale(page, fixture);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
  await goTo(page, "row-900");
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
  expect(requests).toEqual(["/"]);
  expect(await seen(page)).toEqual([STALE_VERSION]);
});

test("a form submission that brings the list up to date is enough", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { pathname, search } = new URL(page.url());
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, `/submit?to=${encodeURIComponent(pathname + search)}`);
  await held;
  const version = await goStale(page, fixture);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
  await goTo(page, "row-900");
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
  expect(requests).toEqual(["/"]);
  expect(await seen(page)).toEqual([STALE_VERSION]);
});

for (const { name, built, pages } of [
  { name: "an older response is followed by one more", built: true, pages: ["/", "/"] },
  { name: "a newer response is enough", built: false, pages: ["/"] },
]) {
  test(`when the list goes stale during a refresh, ${name}`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    const requests = refreshRequests(page);
    const { held, release } = await holdNext(page, "/", { built });
    await page.evaluate(() => window.Turbo.session.refresh(location.href));
    await held;
    const version = await goStale(page, fixture);
    release();
    await expect(fixture.list).toHaveAttribute("version", version);
    await expect.poll(() => page.evaluate(() => window.loads)).toBe(pages.length);
    await goTo(page, "row-900");
    await expect(fixture.row("row-900")).toHaveAttribute("data-index", "900");
    expect(requests).toEqual(pages);
    expect(await seen(page)).toEqual([STALE_VERSION]);
  });
}

for (const { name, built, requested } of [
  { name: "an older response is followed by one more", built: true, requested: 2 },
  { name: "a newer response is enough", built: false, requested: 1 },
]) {
  test(`when the list goes stale during a reload of its frame, ${name}`, async ({ page }) => {
    const fixture = await openRecovering(page, { mode: "frame" });
    await watch(page);
    const requests = refreshRequests(page);
    const { held, release } = await holdNext(page, "/frame", { built });
    await page.evaluate(() => void document.querySelector("turbo-frame")!.reload());
    await held;
    const version = await goStale(page, fixture);
    release();
    await expect(fixture.list).toHaveAttribute("version", version);
    await expect.poll(() => renders(page)).toBe(requested);
    await goTo(page, "row-900");
    await expect(fixture.row("row-900")).toHaveAttribute("data-index", "900");
    expect(requests).toEqual(Array.from({ length: requested }, () => "/frame"));
    expect(await canceled(page)).toBe(0);
    expect(await seen(page)).toEqual([STALE_VERSION]);
  });
}

test("a refresh still comes when the reload it waited for fails", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  const requests = refreshRequests(page);
  let fail = () => {};
  const failed = new Promise<void>((resolve) => (fail = resolve));
  await page.route(
    (url) => url.pathname === "/frame",
    async (route) => {
      await failed;
      await route.abort();
    },
    { times: 1 },
  );
  await page.evaluate(() => void document.querySelector("turbo-frame")!.reload());
  await expect.poll(() => requests).toEqual(["/frame"]);
  const version = await goStale(page, fixture);
  fail();
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(requests).toEqual(["/frame", "/frame"]);
  // Turbo throws a frame's network error for nobody to catch.
  expect(errors).toHaveLength(1);
  errors.length = 0;
});

test("a reveal resolves null when the reload of the frame fails", async ({ page }) => {
  const { admin } = await openRecovering(page, { mode: "frame" });
  await page.route(
    (url) => url.pathname === "/frame",
    (route) => route.abort(),
  );
  await admin("move", { from: 264, to: 270 });
  expect(await revealLog(page)).toEqual(["stale", "null"]);
  await expect.poll(() => errors.length).toBe(1);
  errors.length = 0;
});

for (const answer of ["a stream", "its frame", "nothing"] as const) {
  test(`a refresh waits for a form in a frame, answered with ${answer}`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    const requests = refreshRequests(page);
    if (answer !== "a stream") {
      const body = answer === "nothing" ? "" : `<turbo-frame id="side">Saved</turbo-frame>`;
      await page.route(
        (url) => url.pathname === "/submit",
        (route) => route.fulfill({ contentType: "text/html", body }),
      );
    }
    const { held, release } = await holdNext(page, "/submit");
    await submitForm(page, "/submit", { framed: true });
    await held;
    const version = await goStale(page, fixture);
    expect(requests).toEqual([]);
    release();
    await expect(fixture.list).toHaveAttribute("version", version);
    expect(await page.evaluate(() => window.submitted)).toEqual([true]);
    // The frame's answer, if it has one, and the refresh.
    await expect.poll(() => renders(page)).toBe(answer === "its frame" ? 2 : 1);
    expect(await canceled(page)).toBe(0);
    expect(requests).toEqual(["/"]);
  });
}

test("a list in a frame waits for a form submission", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit", { framed: true });
  await held;
  const version = await goStale(page, fixture);
  expect(requests).toEqual([]);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(requests).toEqual(["/frame"]);
});

test("a refresh waits for the answer to a form, whatever else happens", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  // The body stays open until then, so that the answer is not rendered.
  await page.evaluate(() => {
    document.addEventListener(
      "turbo:before-fetch-request",
      ({ detail }) => {
        const body = new ReadableStream({
          start(controller) {
            window.answer = () => {
              controller.enqueue(
                new TextEncoder().encode(`<turbo-frame id="side">Saved</turbo-frame>`),
              );
              controller.close();
            };
          },
        });
        const response = new Response(body, { headers: { "Content-Type": "text/html" } });
        Object.assign(detail, { fetchRequest: { response: Promise.resolve(response) } });
      },
      { once: true },
    );
  });
  await submitForm(page, "/submit", { framed: true });
  await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([true]);
  const version = await goStale(page, fixture);
  await page.route(
    (url) => url.pathname === "/another",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<turbo-frame id="another">Loaded</turbo-frame>`,
      }),
  );
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = `<form method="dialog"></form>`;
    const frame = document.createElement("turbo-frame");
    frame.id = "another";
    frame.src = "/another";
    document.body.append(dialog, frame);
    dialog.showModal();
    dialog.querySelector("form")!.requestSubmit();
  });
  await expect.poll(() => renders(page)).toBe(1);
  expect(requests).toEqual([]);
  await page.evaluate(() => window.answer());
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(requests).toEqual(["/"]);
});

test("a refresh waits for an answer that has yet to be confirmed", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  await page.evaluate(() => {
    window.Turbo.config.forms.confirm = () =>
      new Promise((resolve) => (window.answer = () => resolve(true)));
  });
  await submitForm(page, "/submit", { confirm: "Sure?" });
  const version = await goStale(page, fixture);
  expect(requests).toEqual([]);
  await page.evaluate(() => window.answer());
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
  expect(requests).toEqual(["/"]);
});

test("a refresh waits after a dialog of the application's own is declined", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  await page.evaluate(() => {
    window.Turbo.config.forms.confirm = () => Promise.resolve(false);
  });
  await submitForm(page, "/submit?declined", { confirm: "Sure?" });
  const version = await goStale(page, fixture);
  expect(requests).toEqual([]);
  // Nothing tells of the refusal, but the next submission ends the wait.
  await submitForm(page, "/submit");
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
});

/** Has the application put a signal of its own in Turbo's next request. */
const replaceSignal = (page: Page) =>
  page.evaluate(() => {
    document.addEventListener(
      "turbo:before-fetch-request",
      ({ detail }) => {
        detail.fetchOptions.signal = AbortSignal.timeout(60_000);
      },
      { once: true },
    );
  });

/** Browsers under test do not keep pages, so this only says that one has been restored. */
const returnFromCache = (page: Page) =>
  page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );

/** What leaves Turbo with nothing to do, without an event that says so. */
const quietEndings: Record<string, (page: Page) => Promise<void>> = {
  "a declined form": async (page) => {
    page.once("dialog", (dialog) => dialog.dismiss());
    await submitForm(page, "/submit", { confirm: "Sure?" });
  },
  "a form that is gone when the reader confirms it": async (page) => {
    await page.evaluate(() => {
      window.Turbo.config.forms.confirm = (_message, form) => {
        form.remove();
        return Promise.resolve(true);
      };
    });
    await submitForm(page, "/submit", { confirm: "Sure?", framed: true });
    await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([true]);
  },
  "a form with a signal of the application's own": async (page) => {
    await replaceSignal(page);
    await submitForm(page, "/submit");
    await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([true]);
  },
  "a visit that a declined form has canceled": async (page) => {
    const { held } = await holdNext(page, "/other");
    await page.evaluate(() => window.Turbo.visit("/other"));
    await held;
    page.once("dialog", (dialog) => dialog.dismiss());
    await submitForm(page, "/submit", { confirm: "Sure?" });
    await expect.poll(() => canceled(page)).toBe(1);
  },
  "a visit answered with a stream": async (page) => {
    const answered = page.waitForResponse((response) => response.url().endsWith("/submit"));
    await page.evaluate(() => window.Turbo.visit("/submit", { acceptsStreamResponse: true }));
    await answered;
  },
  "a form answered with nothing": async (page) => {
    await page.route(
      (url) => url.pathname === "/submit",
      (route) => route.fulfill({ status: 422, contentType: "text/html", body: "" }),
    );
    await submitForm(page, "/submit");
    await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([false]);
  },
  "a visit after a form that the application has canceled": async (page) => {
    await page.evaluate(() => {
      document.addEventListener("turbo:before-visit", (event) => event.preventDefault(), {
        once: true,
      });
    });
    await submitForm(page, "/submit?to=/other");
    await expect.poll(() => page.evaluate(() => window.submitted)).toEqual([true]);
  },
  "a visit that another one has canceled": async (page) => {
    const { held } = await holdNext(page, "/other");
    await page.evaluate(() => window.Turbo.visit("/other"));
    await held;
    await page.evaluate(() => window.Turbo.visit(location.href, { action: "replace" }));
    await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
  },
  "a return from the browser's page cache": async (page) => {
    const { held } = await holdNext(page, "/other");
    await page.evaluate(() => window.Turbo.visit("/other"));
    await held;
    await returnFromCache(page);
  },
  "a return from that cache with a form unanswered": async (page) => {
    const { held } = await holdNext(page, "/submit");
    await submitForm(page, "/submit", { framed: true });
    await held;
    await returnFromCache(page);
    const answered = page.waitForResponse((response) => response.url().endsWith("/submit?visit=1"));
    await page.evaluate(() => {
      document.querySelector("#side")!.remove();
      window.Turbo.visit("/submit?visit=1", { acceptsStreamResponse: true });
    });
    // The answer to the visit is not taken for one to the form.
    await answered;
  },
};
for (const [name, end] of Object.entries(quietEndings)) {
  test(`a stale list is refreshed after ${name}`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    await end(page);
    const version = await goStale(page, fixture);
    await expect(fixture.list).toHaveAttribute("version", version);
    expect(await seen(page)).toEqual([STALE_VERSION]);
  });
}

test("a refresh that a form cancels is asked for again", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held } = await holdNext(page, "/");
  const version = await goStale(page, fixture);
  await held;
  // Answered with a stream, so that no visit follows.
  await submitForm(page, "/submit");
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(await page.evaluate(() => window.submitted)).toEqual([true]);
  expect(requests).toEqual(["/", "/"]);
  expect(await seen(page)).toEqual([STALE_VERSION]);
});

test("a refresh that the visit of a form in a frame cancels is asked for again", async ({
  page,
}) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const original = page.url();
  // The visit takes the page to this path, which the refresh then requests.
  await page.route(
    (url) => url.pathname === "/submit",
    async (route) => {
      const body =
        route.request().method() === "POST"
          ? `<turbo-frame id="side">Saved</turbo-frame>`
          : await (await page.request.get(original)).text();
      await route.fulfill({ contentType: "text/html", body });
    },
  );
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit", { framed: true, action: "advance" });
  await held;
  const version = await goStale(page, fixture);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  expect(new URL(page.url()).pathname).toBe("/submit");
  expect(await seen(page)).toEqual([STALE_VERSION]);
  // The visit can cancel the refresh between the head and the body of its answer. Turbo
  // reads that body where nobody catches the AbortError, which no caller can prevent.
  const canceled = errors.findIndex(({ name }) => name === "AbortError");
  if (canceled !== -1) errors.splice(canceled, 1);
});

/** Has the next request of Turbo's for `path` answered with HTML that breaks off. */
const breakOffNext = (page: Page, path: string) =>
  page.evaluate((path) => {
    // As Turbo does for a link that it has prefetched.
    const listener = (event: DocumentEventMap["turbo:before-fetch-request"]) => {
      if (event.detail.url.pathname !== path) return;
      document.removeEventListener("turbo:before-fetch-request", listener);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<p>Half"));
          setTimeout(() => controller.error(new TypeError("broken off")), 100);
        },
      });
      const response = new Response(body, { headers: { "Content-Type": "text/html" } });
      Object.assign(event.detail, { fetchRequest: { response: Promise.resolve(response) } });
    };
    document.addEventListener("turbo:before-fetch-request", listener);
  }, path);

const brokenOff: Record<
  string,
  { mode: "page" | "frame"; path: string; start: (page: Page) => Promise<void> }
> = {
  "a form": {
    mode: "page",
    path: "/submit",
    start: (page) => submitForm(page, "/submit", { framed: true }),
  },
  "its frame": {
    mode: "frame",
    path: "/frame",
    start: (page) => page.evaluate(() => void document.querySelector("turbo-frame")!.reload()),
  },
  "a visit": {
    mode: "page",
    path: "/other",
    start: (page) => page.evaluate(() => window.Turbo.visit("/other")),
  },
};
for (const [name, { mode, path, start }] of Object.entries(brokenOff)) {
  test(`a stale list is refreshed when the answer to ${name} breaks off`, async ({ page }) => {
    const fixture = await openRecovering(page, { mode });
    await watch(page);
    await breakOffNext(page, path);
    await start(page);
    const version = await goStale(page, fixture);
    await expect(fixture.list).toHaveAttribute("version", version);
    // Turbo's own, which nobody catches; none of ours.
    await expect.poll(() => errors.map(String)).toHaveLength(1);
    errors.length = 0;
  });
}

/** Longer than Turbo is given to go on once nothing tells what it does. */
const PATIENCE = 11_000;
/** The same for the browser to load a page. */
const LOAD_PATIENCE = 61_000;

test("a stale list is refreshed after a visit that is a download", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  const downloaded = page.waitForEvent("download");
  await page.evaluate(() => window.Turbo.visit("/export"));
  await downloaded;
  const version = await goStale(page, fixture);
  const requests = refreshRequests(page);
  // It could as well be a page that takes long. The clock also runs by itself, so this
  // leaves room for a slow machine.
  await page.clock.fastForward(LOAD_PATIENCE - 16_000);
  await page.evaluate(() => fetch("/admin?op=state"));
  expect(requests).toEqual([]);
  await page.clock.fastForward(16_000);
  await expect(fixture.list).toHaveAttribute("version", version);
});

test("a stale list is refreshed when it is unclear whose answer has come", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  const { held } = await holdNext(page, "/submit");
  await leavers["a link that Turbo prefetches"]!(page);
  await page.clock.fastForward(1000);
  await held;
  const answered = page.waitForResponse((response) => response.url().endsWith("/submit?visit=1"));
  await page.evaluate(() => {
    document.querySelector("#side")!.remove();
    window.Turbo.visit("/submit?visit=1", { acceptsStreamResponse: true });
  });
  await answered;
  const version = await goStale(page, fixture);
  await page.clock.fastForward(LOAD_PATIENCE);
  await expect(fixture.list).toHaveAttribute("version", version);
});

for (const signal of ["Turbo's signal", "a signal of its own"]) {
  test(`a stale list is refreshed after a failed visit that the application handles, with ${signal}`, async ({
    page,
  }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    if (signal === "a signal of its own") await replaceSignal(page);
    await page.route(
      (url) => url.pathname === "/other",
      (route) => route.abort(),
    );
    await page.evaluate(() => {
      document.addEventListener("turbo:fetch-request-error", (event) => event.preventDefault());
      window.Turbo.visit("/other");
    });
    await expect.poll(() => errors.length).toBe(1);
    errors.length = 0;
    const version = await goStale(page, fixture);
    await expect(fixture.list).toHaveAttribute("version", version);
  });
}

test("a stale list is refreshed when Turbo fails to render a visit", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  await page.evaluate(() => {
    document.addEventListener(
      "turbo:before-render",
      ({ detail }) => {
        detail.render = () => {
          throw new Error("no render");
        };
      },
      { once: true },
    );
    window.Turbo.visit(location.href, { action: "replace" });
  });
  await expect.poll(() => errors.length).toBe(1);
  errors.length = 0;
  const version = await goStale(page, fixture);
  await page.clock.fastForward(PATIENCE);
  await expect(fixture.list).toHaveAttribute("version", version);
});

test("a refresh does not keep the reader from a page that Turbo cannot fetch", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  let fail = () => {};
  const failed = new Promise<void>((resolve) => (fail = resolve));
  // Turbo's request fails, and the browser then loads the page itself.
  await page.route(
    (url) => url.pathname === "/other",
    async (route) => {
      if (route.request().isNavigationRequest()) return route.continue();
      await failed;
      return route.abort();
    },
  );
  await page.evaluate(() => window.Turbo.visit("/other"));
  await goStale(page, fixture);
  fail();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  expect(requests).toEqual(["/other", "/other"]);
  // Turbo's, for the request that failed. It can be lost with the page.
  expect(errors.length).toBeLessThanOrEqual(1);
  errors.length = 0;
});

test("a refresh does not get in the way of a page with other assets", async ({ page }) => {
  const fixture = await openRecovering(page);
  await page.evaluate(() => {
    const asset = document.createElement("meta");
    asset.name = "asset";
    asset.dataset["turboTrack"] = "reload";
    document.head.append(asset);
  });
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/other");
  await page.evaluate(() => window.Turbo.visit("/other"));
  await held;
  await goStale(page, fixture);
  // Turbo says that it has loaded the page, and then has the browser load it.
  release();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  expect(requests).toEqual(["/other", "/other"]);
});

test("a reveal does not wait for a busy Turbo without end", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  const { held, release } = await holdNext(page, "/other");
  await page.evaluate(() => window.Turbo.visit("/other"));
  await held;
  await fixture.admin("move", { from: 264, to: 270 });
  const log = revealLog(page);
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  await page.clock.fastForward(PATIENCE);
  expect(await log).toEqual(["stale", "null"]);
  // The visit is not disturbed.
  release();
  await expect(page.getByRole("link", { name: "Back to the list" })).toBeVisible();
  expect(requests).toEqual(["/other"]);
});

test("the time that a list allowed a refresh does not end a reveal of the list after it", async ({
  page,
}) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  const { list } = fixture;
  await watch(page);
  const now = () => page.evaluate(() => Date.now());
  // Turbo is busy for as long as the test takes, so neither list is refreshed.
  const { held, release } = await holdNext(page, "/other");
  await page.evaluate(() => window.Turbo.visit("/other"));
  await held;
  await goStale(page, fixture);
  const firstIsStale = await now();
  await page.clock.runFor(6000);
  // Another list, in the same element, and out of date in its turn.
  const secondStarts = await now();
  await list.evaluate((host) => host.setAttribute("src", `${host.getAttribute("src")}&other=1`));
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION, STALE_VERSION]);
  // Kept in the page, so that what is read of it is never late.
  const reveal = await list.evaluateHandle((host: TurboVirtualListElement) => {
    const outcome: { answer: string | null } = { answer: "pending" };
    void host.reveal("row-265").then((row) => (outcome.answer = row?.id ?? null));
    return outcome;
  });
  const answer = () => reveal.evaluate((outcome) => outcome.answer);
  expect(await answer()).toBe("pending");
  await page.clock.runFor(firstIsStale + 10_500 - (await now()));
  // The time of the first list is up, and that of the second is not.
  expect(await answer()).toBe("pending");
  expect((await now()) - secondStarts).toBeLessThan(10_000);
  expect(await list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
  await page.clock.runFor(10_000);
  expect(await answer()).toBeNull();
  release();
});

/** Hides the list, or shows it again. Not by its `style`, which a refresh takes away. */
const hide = (page: Page, hidden = true) =>
  page.evaluate((hidden) => {
    const sheet = new CSSStyleSheet();
    if (hidden) sheet.replaceSync("#list { display: none !important }");
    document.adoptedStyleSheets = [sheet];
  }, hidden);

/** What a promise has brought by now. */
function settled<T>(promise: Promise<T>): () => T | "pending" {
  let result: T | "pending" = "pending";
  void promise.then((value) => (result = value));
  return () => result;
}

test("a reveal on its way to a row does not wait without end for a refresh that looks rows up", async ({
  page,
}) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  // The page that the row is on, then every lookup from when the order has changed.
  let isChanged = false;
  let releasePage = () => {};
  const pageReleased = new Promise<void>((resolve) => (releasePage = resolve));
  let pageReached = () => {};
  const pageHeld = new Promise<void>((resolve) => (pageReached = resolve));
  let lookupReached = () => {};
  const lookupHeld = new Promise<void>((resolve) => (lookupReached = resolve));
  await page.route(
    (url) => url.pathname === "/rows",
    async (route) => {
      const { searchParams } = new URL(route.request().url());
      if (searchParams.has("locate")) {
        if (!isChanged) return route.fallback();
        // Never answered.
        lookupReached();
        return;
      }
      if (searchParams.get("offset") === "0") return route.fallback();
      pageReached();
      await pageReleased;
      return route.fallback();
    },
  );
  const log = settled(revealLog(page));
  await pageHeld;
  await fixture.admin("move", { from: 264, to: 270 });
  isChanged = true;
  releasePage();
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  // The refresh has come, and asks where the rows are that it must not lose.
  await lookupHeld;
  expect(log()).toBe("pending");
  await page.clock.fastForward(PATIENCE);
  await expect.poll(log).toEqual(["stale", "null"]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a reveal in a hidden list does not wait for a refresh without end", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  await watch(page);
  const { held, release } = await holdNext(page, "/");
  const { version } = await fixture.admin("move", { from: 264, to: 270 });
  const log = settled(revealLog(page));
  await held;
  await hide(page);
  await page.clock.fastForward(PATIENCE);
  await expect.poll(log).toEqual(["stale", "null"]);
  // The refresh comes after all, and the reader has long been doing something else.
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect(fixture.list).toBeHidden();
  await hide(page, false);
  // Rendered by the new order, where the reader was: the reveal never came to move them.
  await expect(fixture.row("row-1")).toHaveAttribute("data-index", "0");
  await expect(fixture.row("row-265")).not.toBeAttached();
  await expect(page.locator("#rows > :focus")).toHaveCount(0);
});

test("a reveal ends with its refresh, also in a list hidden for a while", async ({ page }) => {
  await page.clock.install();
  const fixture = await openRecovering(page);
  const { held, release } = await holdNext(page, "/");
  await fixture.admin("move", { from: 264, to: 270 });
  const log = settled(revealLog(page));
  await held;
  await hide(page);
  // What being hidden brings about by itself is over, so nothing else ends the reveal.
  await page.clock.runFor(1000);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        new ResizeObserver((_entries, observer) => {
          observer.disconnect();
          resolve();
        }).observe(document.body);
      }),
  );
  await page.clock.runFor(1000);
  expect(log()).toBe("pending");
  await page.clock.fastForward(PATIENCE);
  await expect.poll(log).toEqual(["stale", "null"]);
  release();
});

test("a reveal in a hidden list that is stale resolves null by default", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  await fixture.admin("move", { from: 264, to: 270 });
  await fixture.admin("holdlookups");
  const first = settled(revealLog(page));
  await expect.poll(async () => (await fixture.admin("state")).heldLookups).toBeGreaterThan(0);
  await hide(page);
  await fixture.admin("releaselookups");
  await expect.poll(first).toEqual(["stale", "null"]);
  await expect.poll(settled(revealLog(page))).toEqual(["null"]);
});

test("a refresh waits until a rejected form is rendered", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  await freeze(page, "/submit", 422);
  const { held, release } = await holdNext(page, "/submit");
  await submitForm(page, "/submit");
  await held;
  const version = await goStale(page, fixture);
  release();
  await expect(fixture.list).toHaveAttribute("version", version);
  // The rejected form's page, and the refresh.
  await expect.poll(() => renders(page)).toBe(2);
  expect(await page.evaluate(() => window.submitted)).toEqual([false]);
  expect(requests).toEqual(["/"]);
  expect(await seen(page)).toEqual([STALE_VERSION]);
});

test("a refresh that had to wait is made once, even when it does not help", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const requests = refreshRequests(page);
  await freeze(page, "/");
  const { held, release } = await holdNext(page, "/");
  await page.evaluate(() => window.Turbo.session.refresh(location.href));
  await held;
  await goStale(page, fixture);
  release();
  await expect.poll(() => page.evaluate(() => window.loads)).toBe(2);
  await showStaleRow(page, fixture, 900);
  await showStaleRow(page, fixture, 600);
  expect(requests).toEqual(["/", "/"]);
  expect(await seen(page)).toEqual([STALE_VERSION]);
});

test("a stale list in a frame does without Turbo", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  const requests = refreshRequests(page);
  // As when Turbo has not been loaded: the frame is an unknown element then.
  await page.evaluate(() => {
    Object.assign(window, { Turbo: undefined });
    Object.assign(document.querySelector("turbo-frame")!, { reload: undefined });
  });
  await fixture.admin("move", { from: 1500, to: 10 });
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  await showStaleRow(page, fixture, 600);
  expect(requests).toEqual([]);
});

for (const mode of ["frame", "page"] as const) {
  test(`a canceled stale event does nothing further (${mode})`, async ({ page }) => {
    const fixture = await openRecovering(page, { mode });
    await watch(page);
    await fixture.list.evaluate((host) => {
      host.addEventListener("turbo-virtual:stale", (event) => event.preventDefault());
    });
    const requests = refreshRequests(page);
    const version = (await fixture.list.getAttribute("version"))!;
    await fixture.admin("move", { from: 1500, to: 10 });
    await showStaleRow(page, fixture, 900);
    await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
    // More pages of the other version.
    await showStaleRow(page, fixture, 600);
    expect(await seen(page)).toEqual([STALE_VERSION]);
    expect(requests).toEqual([]);
    await expect(fixture.list).toHaveAttribute("version", version);
  });
}

/** Reveals a row with focus, and answers what happened, in order. */
const revealLog = (page: Page, key = "row-265") =>
  page.evaluate(async (key) => {
    const log: string[] = [];
    const host = document.querySelector<TurboVirtualListElement>("#list")!;
    host.addEventListener("turbo-virtual:stale", () => log.push("stale"));
    host.addEventListener("focusin", ({ target }) => log.push(`focus ${(target as Element).id}`));
    const row = await host.reveal(key, { focus: true });
    log.push(row ? `${row.id} at ${row.dataset["index"]}` : "null");
    return log;
  }, key);

for (const mode of ["frame", "page"] as const) {
  // Both places are on the same page of rows.
  test(`a reveal on a stale list waits for the new order (${mode})`, async ({ page }) => {
    const fixture = await openRecovering(page, { mode });
    await fixture.admin("move", { from: 264, to: 270 });
    expect(await revealLog(page)).toEqual(["stale", "focus row-265", "row-265 at 270"]);
    await expect(fixture.row("row-265")).toBeFocused();
    await expectPlace(page, "row-265", 0);
  });
}

test("a reveal follows a row to another page of a stale list", async ({ page }) => {
  const { admin } = await openRecovering(page);
  await admin("move", { from: 264, to: 1000 });
  expect(await revealLog(page)).toEqual(["stale", "focus row-265", "row-265 at 1000"]);
  await expectPlace(page, "row-265", 0);
});

test("a reveal resolves null when the new order lacks the row", async ({ page }) => {
  const { admin } = await openRecovering(page);
  await admin("remove", { id: "row-265" });
  expect(await revealLog(page)).toEqual(["stale", "null"]);
});

test("a reveal resolves null when the stale event is canceled", async ({ page }) => {
  const { admin, list, row } = await openRecovering(page);
  await list.evaluate((host) => {
    host.addEventListener("turbo-virtual:stale", (event) => event.preventDefault());
  });
  await admin("move", { from: 264, to: 270 });
  expect(await revealLog(page)).toEqual(["stale", "null"]);
  // Nobody could say where the row is, so the list has not moved; nor does the next reveal.
  await expect(row("row-265")).not.toBeAttached();
  expect(await revealLog(page)).toEqual(["null"]);
  await expect(page.locator("#rows > :focus")).toHaveCount(0);
});

/** Leaves the first page of rows held, with row-20 deleted, and the list stale by another page. */
async function deleteHeldRow(page: Page, fixture: Fixture): Promise<string> {
  const { version } = await fixture.admin("remove", { id: "row-20" });
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  await expect(fixture.row("row-20")).not.toBeAttached();
  return version;
}

for (const recover of [false, true]) {
  const name = recover ? "after its refresh is canceled" : "by default";
  test(`a reveal does not trust the held rows of a stale list ${name}`, async ({ page }) => {
    const fixture = await openList(page, { recover });
    await watch(page);
    await fixture.list.evaluate((host, recover) => {
      if (!recover) return;
      host.addEventListener("turbo-virtual:stale", (event) => event.preventDefault());
    }, recover);
    await deleteHeldRow(page, fixture);
    expect(await revealLog(page, "row-20")).toEqual(["null"]);
    // One that is still there could be elsewhere now.
    expect(await revealLog(page, "row-21")).toEqual(["null"]);
    // Nor is there any use in waiting for a page of rows.
    await fixture.admin("hold");
    expect(await revealLog(page, "row-1500")).toEqual(["null"]);
    await fixture.admin("release");
  });
}

for (const { key, log } of [
  { key: "row-20", log: ["null"] },
  { key: "row-21", log: ["focus row-21", "row-21 at 19"] },
]) {
  test(`a reveal of ${key}, held by a stale list, waits for the refresh`, async ({ page }) => {
    const fixture = await openRecovering(page);
    await watch(page);
    const { held, release } = await holdNext(page, "/");
    const version = await deleteHeldRow(page, fixture);
    await held;
    const before = await fixture.list.evaluate((host) => host.scrollTop);
    const revealed = settled(revealLog(page, key));
    // Where the list holds the row to be is in doubt: nobody is moved there meanwhile.
    await page.evaluate(async () => {
      for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
    });
    expect(await fixture.list.evaluate((host) => host.scrollTop)).toBe(before);
    await expect(fixture.row(key)).not.toBeAttached();
    expect(revealed()).toBe("pending");
    release();
    await expect.poll(revealed).toEqual(log);
    await expect(fixture.list).toHaveAttribute("version", version);
  });
}

test("a reveal finds its row when the change was undone before the refresh", async ({ page }) => {
  const { admin } = await openRecovering(page);
  await watch(page);
  const { held, release } = await holdNext(page, "/");
  await admin("move", { from: 264, to: 270 });
  const revealed = revealLog(page);
  await held;
  await admin("move", { from: 270, to: 264 });
  release();
  expect(await revealed).toEqual(["stale", "focus row-265", "row-265 at 264"]);
});

for (const recover of [false, true]) {
  const name = recover ? "the element" : "the application";
  test(`a refresh by ${name} that brings the same makes held rows an answer`, async ({ page }) => {
    const fixture = await openList(page, { recover });
    await watch(page);
    const { held, release } = await holdNext(page, "/");
    await fixture.admin("move", { from: 1500, to: 10 });
    await showStaleRow(page, fixture, 900);
    await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
    await fixture.admin("move", { from: 10, to: 1500 });
    // Where the refresh brings every row in view.
    await showStaleRow(page, fixture, 1);
    const refreshed = recover ? held : fixture.refresh();
    release();
    await refreshed;
    await expect.poll(() => renders(page)).toBe(1);
    expect(await revealLog(page, "row-5")).toEqual(["focus row-5", "row-5 at 4"]);
    expect(await seen(page)).toEqual([STALE_VERSION]);
  });
}

test("a refresh from before the change does not make held rows an answer", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  await freeze(page, "/");
  await fixture.admin("move", { from: 1500, to: 10 });
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  await showStaleRow(page, fixture, 1);
  await fixture.refresh();
  expect(await revealLog(page, "row-5")).toEqual(["null"]);
});

for (const recover of [false, true]) {
  const name = recover ? "with recover" : "by default";
  test(`stale tells whether the list is out of date, ${name}`, async ({ page }) => {
    const fixture = await openList(page, { recover });
    await watch(page);
    const stale = () => fixture.list.evaluate((host: TurboVirtualListElement) => host.stale);
    expect(await stale()).toBe(false);

    const inEvent = fixture.list.evaluate(
      (host: TurboVirtualListElement) =>
        new Promise((resolve) => {
          host.addEventListener("turbo-virtual:stale", () => resolve(host.stale), { once: true });
        }),
    );
    await freeze(page, "/");
    await goStale(page, fixture);
    expect(await inEvent).toBe(true);

    // Answered from before the change.
    if (!recover) await fixture.refresh();
    await expect.poll(() => page.evaluate(() => window.loads)).toBe(1);
    expect(await revealLog(page, "row-5")).toEqual(["null"]);
    expect(await stale()).toBe(true);
    // The event does not tell.
    expect(await seen(page)).toEqual([STALE_VERSION]);

    await page.unrouteAll();
    await fixture.refresh();
    await expect.poll(stale).toBe(false);
    expect(await revealLog(page, "row-5")).toEqual(["focus row-5", "row-5 at 4"]);
  });
}

for (const { name, key, change } of [
  { name: "another source as the only page is requested", key: "row-1009", change: "source" },
  { name: "another source as two pages are requested", key: "row-1025", change: "source" },
  { name: "its row invalidated as that is requested", key: "row-1009", change: "invalidate" },
] as const) {
  test(`a reveal on a stale list survives ${name}`, async ({ page }) => {
    const fixture = await openList(page);
    await watch(page);
    await goStale(page, fixture);
    // So that the next pages show the keys to be right.
    await fixture.admin("move", { from: 10, to: 1500 });
    const result = await fixture.list.evaluate(
      async (host: TurboVirtualListElement, [key, change]) => {
        const server = host.source!;
        let reveals!: () => void;
        const revealing = new Promise<void>((resolve) => {
          reveals = resolve;
        });
        let isChanged = false;
        // Another source is asked at once for what showed the list to be stale.
        host.source = {
          async load(request) {
            // Its answer would show the keys to be right before the reveal has begun.
            await revealing;
            if (!isChanged) {
              isChanged = true;
              if (change === "source") host.source = server;
              else host.invalidate(key);
            }
            return server.load(request);
          },
          locate: (request) => server.locate!(request),
        };
        const wasStale = host.stale;
        const revealed = host.reveal(key, { focus: true });
        reveals();
        const row = await revealed;
        return { wasStale, id: row?.id ?? null };
      },
      [key, change] as const,
    );
    expect(result).toEqual({ wasStale: true, id: key });
    await expect(fixture.row(key)).toBeFocused();
  });
}

test("a reveal resolves null when the refresh does not help", async ({ page }) => {
  const { admin } = await openRecovering(page);
  await freeze(page, "/");
  await admin("move", { from: 264, to: 270 });
  expect(await revealLog(page)).toEqual(["stale", "null"]);
});

test("a page with other rows marks the list stale", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const { version } = await fixture.admin("remove", { id: "row-500" });
  const count = await fixture.list.evaluate((host: TurboVirtualListElement) => host.count);
  const refresh = await holdNext(page, "/");
  const rendersBefore = await page.evaluate(() => window.renders);
  // The new version with the old keys, so that only the rows can tell.
  await fixture.list.evaluate((host, version) => host.setAttribute("version", version), version);
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => seen(page)).toEqual([{ type: "turbo-virtual:stale", reason: "rows" }]);
  // The refresh that follows states the same version with another count, which cannot be
  // either: the list stays as it is, and stale, until another version comes. Stale it is
  // before that refresh comes as well, so only after it does that say anything.
  await refresh.held;
  refresh.release();
  await expect.poll(() => page.evaluate(() => window.renders)).toBeGreaterThan(rendersBefore);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(fixture.list).toHaveJSProperty("stale", true);
  await expect(fixture.list).toHaveJSProperty("count", count);
  expect(await seen(page)).toEqual([{ type: "turbo-virtual:stale", reason: "rows" }]);
});

for (const { name, respond, rethrown } of [
  { name: "fails", respond: (route: Route) => route.abort(), rethrown: 1 },
  { name: "never arrives", respond: () => {}, rethrown: 0 },
]) {
  // In a frame: when a page refresh fails, Turbo loads the page anew.
  test(`a refresh that ${name} is not asked for again`, async ({ page }) => {
    const fixture = await openRecovering(page, { mode: "frame" });
    await watch(page);
    const requests = refreshRequests(page);
    await page.route((url) => url.pathname === "/frame", respond);
    await fixture.admin("move", { from: 1500, to: 10 });
    await showStaleRow(page, fixture, 900);
    await expect.poll(() => requests).toEqual(["/frame"]);
    await showStaleRow(page, fixture, 600);
    await showStaleRow(page, fixture, 1200);
    expect(await seen(page)).toEqual([STALE_VERSION]);
    expect(requests).toEqual(["/frame"]);
    // Turbo throws a frame's network error for nobody to catch.
    await expect.poll(() => errors.length).toBe(rethrown);
    errors.length = 0;
  });
}

test("a refresh that brings nothing new is not asked for again", async ({ page }) => {
  const fixture = await openRecovering(page, { mode: "frame" });
  await watch(page);
  const outdated = `<turbo-frame id="frame">${await hostHtml(page)}</turbo-frame>`;
  const requests = refreshRequests(page);
  await page.route(
    (url) => url.pathname === "/frame",
    (route) => route.fulfill({ contentType: "text/html", body: outdated }),
  );
  await fixture.admin("move", { from: 1500, to: 10 });
  await showStaleRow(page, fixture, 900);
  await expect.poll(() => renders(page)).toBe(1);
  await showStaleRow(page, fixture, 600);
  await showStaleRow(page, fixture, 1200);
  expect(await seen(page)).toEqual([STALE_VERSION]);
  expect(requests).toEqual(["/frame"]);
});

test("a list that goes stale again after a resync says so again", async ({ page }) => {
  const fixture = await openRecovering(page);
  await watch(page);
  const first = await fixture.admin("move", { from: 1500, to: 10 });
  await goTo(page, "row-900");
  await expect(fixture.list).toHaveAttribute("version", first.version);
  await expect.poll(() => renders(page)).toBe(1);
  const second = await fixture.admin("move", { from: 1500, to: 10 });
  await goTo(page, "row-600");
  await expect(fixture.list).toHaveAttribute("version", second.version);
  expect(await seen(page)).toEqual([STALE_VERSION, STALE_VERSION]);
});

test("a morph replace of the host resyncs without a refresh", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-264", 30);
  await watch(page);
  const { version } = await fixture.admin("move", { from: 1500, to: 10 });
  await fixture.stream("replace", "list", await hostHtml(page), 'method="morph"');
  await expect(fixture.list).toHaveAttribute("version", version);
  await expect(fixture.row("row-264")).toHaveAttribute("data-index", "264");
  await expectPlace(page, "row-264", 30);
  await goTo(page, "row-900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 0");
  expect(await seen(page)).toEqual([]);
});

const invalidate = ({ list }: Fixture, key?: string) =>
  list.evaluate((host: TurboVirtualListElement, key) => host.invalidate(key), key);

test("invalidate(key) refetches a cached row", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-20");
  await expect(text(fixture, "row-20")).toHaveText("cards row-20 rev 0");
  await goTo(page, "row-900");
  await expect(fixture.row("row-20")).not.toBeAttached();
  // Without invalidate, the row comes from the cache.
  expect(await rowRequests(page, () => goTo(page, "row-20"))).toBe(0);
  await expect(text(fixture, "row-20")).toHaveText("cards row-20 rev 0");
  await goTo(page, "row-900");
  await expect(fixture.row("row-20")).not.toBeAttached();

  await fixture.admin("bump", { id: "row-20" });
  await invalidate(fixture, "row-20");
  await goTo(page, "row-20");
  await expect(text(fixture, "row-20")).toHaveText("cards row-20 rev 1");
});

test("invalidate(key) supersedes the request for its page", async ({ page }) => {
  const fixture = await openList(page);
  const { admin, heldRequests, list } = fixture;
  await admin("hold");
  const revealed = list.evaluate(
    async (host: TurboVirtualListElement) => (await host.reveal("row-900"))?.id,
  );
  await heldRequests(PAGES_AROUND_ROW_900);
  await admin("bump", { id: "row-900" });
  await invalidate(fixture, "row-900");
  // Only the row's own page is requested again.
  await heldRequests(PAGES_AROUND_ROW_900 + 1);
  await admin("release");
  expect(await revealed).toBe("row-900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 1");
});

test("invalidate() refetches every row", async ({ page }) => {
  const fixture = await openList(page);
  await goTo(page, "row-900");
  await fixture.admin("bump", { id: "row-900" });
  await fixture.admin("bump", { id: "row-1" });
  await invalidate(fixture);
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 1");
  await expectPlace(page, "row-900", 0);
  await goTo(page, "row-1");
  await expect(text(fixture, "row-1")).toHaveText("cards row-1 rev 1");
});

test("a failed page reports an error and can be retried", async ({ page }) => {
  const fixture = await openList(page);
  await watch(page);
  await fixture.admin("fail", { count: 1 });
  // In the middle of its page, so that no other is requested.
  const reveal = () =>
    fixture.list.evaluate(
      async (host: TurboVirtualListElement) => (await host.reveal("row-912"))?.id ?? null,
    );
  expect(await reveal()).toBeNull();
  await expect
    .poll(() => seen(page))
    .toEqual([
      {
        type: "turbo-virtual:error",
        offset: 896,
        error: expect.stringMatching(/offset=896&limit=32 answered 500$/),
      },
    ]);
  const placeholders = page.locator("#rows > .placeholder");
  await expect(placeholders).not.toHaveCount(0);
  await expect(fixture.row("row-912")).not.toBeAttached();

  await fixture.list.evaluate((host: TurboVirtualListElement) => host.retry());
  await expect(placeholders).toHaveCount(0);
  await expect(text(fixture, "row-912")).toHaveText("cards row-912 rev 0");
  expect(await reveal()).toBe("row-912");
  expect(await seen(page)).toHaveLength(1);
});

/** HTML that a page source can give for row-4 and that is not that row, with the error. */
const brokenRows: Record<string, [html: string, error: string]> = {
  "with nothing in it": ["", 'Row "row-4" has 0 elements, not one'],
  "that is no element": [
    "text only",
    "Only rows, whitespace and comments may be in a list of rows",
  ],
  "with another id": [`<li id="other">Other</li>`, 'Row "row-4" has the id "other"'],
  "without an id": ["<li>Other</li>", "Every row needs an id without whitespace"],
};
for (const [name, [html, error]] of Object.entries(brokenRows)) {
  test(`a page with a row ${name} has failed`, async ({ page }) => {
    const fixture = await openList(page);
    await watch(page);
    const reveal = () =>
      fixture.list.evaluate(
        async (host: TurboVirtualListElement) => (await host.reveal("row-912"))?.id ?? null,
      );
    // Has the rows in view fetched again.
    await fixture.list.evaluate((host: TurboVirtualListElement, html) => {
      const original = host.source!;
      let isBroken = true;
      host.source = {
        async load(request) {
          const page = await original.load(request);
          if (isBroken) page.rows[3]!.html = html;
          isBroken = false;
          return page;
        },
        locate: (request) => original.locate!(request),
      };
    }, html);
    await expect
      .poll(() => seen(page))
      .toEqual([{ type: "turbo-virtual:error", offset: 0, error }]);
    expect(await reveal()).toBe("row-912");

    await fixture.admin("bump", { id: "row-4" });
    await fixture.list.evaluate((host: TurboVirtualListElement) => host.retry());
    await goTo(page, "row-4");
    await expect(text(fixture, "row-4")).toHaveText("cards row-4 rev 1");
    expect(await seen(page)).toHaveLength(1);
  });
}

for (const [name, version] of [
  ["without a version", undefined],
  ["with a number for a version", 1],
  ["with a boolean for a version", false],
  ["with an object for a version", { value: "1" }],
] as const) {
  test(`a page ${name} has failed`, async ({ page }) => {
    const fixture = await openList(page);
    await watch(page);
    // Has the rows in view fetched again.
    await fixture.list.evaluate((host: TurboVirtualListElement, version) => {
      const original = host.source!;
      let isBroken = true;
      host.source = {
        async load(request) {
          const page = await original.load(request);
          if (!isBroken) return page;
          isBroken = false;
          // As a source written in JavaScript can.
          const answer = version === undefined ? { rows: page.rows } : { ...page, version };
          return answer as unknown as typeof page;
        },
      };
    }, version);
    const error =
      version === undefined
        ? "The count of a page has to be a whole number, 0 or more"
        : "The version of a page has to be a string that is not empty";
    await expect
      .poll(() => seen(page))
      .toEqual([{ type: "turbo-virtual:error", offset: 0, error }]);
    expect(await fixture.list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(false);

    await fixture.admin("bump", { id: "row-4" });
    await fixture.list.evaluate((host: TurboVirtualListElement) => host.retry());
    await expect(text(fixture, "row-4")).toHaveText("cards row-4 rev 1");
    expect(await seen(page)).toHaveLength(1);
  });
}

test("a custom source with a different string version still makes the list stale", async ({
  page,
}) => {
  const fixture = await openList(page);
  await watch(page);
  await fixture.list.evaluate((host: TurboVirtualListElement) => {
    const original = host.source!;
    host.source = {
      async load(request) {
        return { ...(await original.load(request)), version: "another" };
      },
    };
  });

  await expect.poll(() => seen(page)).toEqual([STALE_VERSION]);
  expect(await fixture.list.evaluate((host: TurboVirtualListElement) => host.stale)).toBe(true);
});

test("a response from before a refresh is discarded", async ({ page }) => {
  const fixture = await openList(page);
  const { admin, heldRequests, list, refresh } = fixture;
  await watch(page);
  await admin("hold");
  const revealed = list.evaluate(
    async (host: TurboVirtualListElement) => (await host.reveal("row-900"))?.id,
  );
  await heldRequests(PAGES_AROUND_ROW_900);
  // The order stays the same, so neither version nor row ids can tell the old response.
  await admin("bump", { id: "row-900" });
  await refresh();
  // Both pages again, while the first responses are still held.
  await heldRequests(PAGES_AROUND_ROW_900 * 2);
  await admin("release");
  expect(await revealed).toBe("row-900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 1");
  await goTo(page, "row-20");
  await expect(fixture.row("row-900")).not.toBeAttached();
  await goTo(page, "row-900");
  await expect(text(fixture, "row-900")).toHaveText("cards row-900 rev 1");
  expect(await seen(page)).toEqual([]);
});

test("count and version answer the order of the list", async ({ page }) => {
  const { admin, list, refresh } = await openList(page);
  const read = () =>
    list.evaluate((host: TurboVirtualListElement) => ({
      count: host.count,
      version: host.version,
    }));
  const before = await admin("state");
  expect(await read()).toEqual({ count: before.count, version: before.version });
  await admin("remove", { id: "row-1500" });
  const { count, version } = await admin("state");
  await refresh();
  await expect.poll(read).toEqual({ count, version });
});

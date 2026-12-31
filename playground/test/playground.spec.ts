import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { expectPlace, goTo, place } from "../../test/browser/helpers.ts";

const origin = "http://127.0.0.1:4610";

// Every page shows the one mailbox of the server.
test.beforeEach(async ({ request }) => {
  const response = await request.post("/mailbox/reset", {
    headers: { accept: "application/json" },
  });
  expect(response.status()).toBe(204);
});

/** Collects what the console has to complain about; Vite's own client aside. */
function complaints(page: Page): string[] {
  const found: string[] = [];
  page.on("console", (message) => {
    if (!["error", "warning"].includes(message.type())) return;
    if (!message.text().startsWith("[vite]")) found.push(message.text());
  });
  page.on("pageerror", (error) => found.push(error.message));
  return found;
}

/** The top row in view, a placeholder too: its id, empty for a placeholder, and its index. */
function topRow(page: Page): Promise<{ id: string; index: number }> {
  return page.locator("#list").evaluate((host) => {
    const top = host.getBoundingClientRect().top + host.clientTop;
    const rows = [...host.querySelector("[data-turbo-virtual-list]")!.children];
    const row = rows.find((candidate) => candidate.getBoundingClientRect().bottom > top + 0.5);
    return { id: row?.id ?? "", index: Number(row?.getAttribute("data-index") ?? -1) };
  });
}

/** The index in the list of the top row in view. */
async function topIndex(page: Page): Promise<number> {
  return (await topRow(page)).index;
}

/** Scrolls with the wheel until the row at `index` or a later one is at the top, with content. */
async function scrollFarDown(page: Page, index = 200): Promise<void> {
  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await expect
    .poll(async () => {
      const top = await topIndex(page);
      if (top < index) await page.mouse.wheel(0, 20_000);
      return top;
    })
    .toBeGreaterThanOrEqual(index);
  // The wheel can still be scrolling.
  let last: Awaited<ReturnType<typeof place>> = null;
  await expect
    .poll(async () => {
      const before = last;
      last = await place(page);
      return before !== null && before.key === last?.key && before.offset === last.offset;
    })
    .toBe(true);
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
}

test("the index lists the six scenarios, and the element is defined", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("turbo-virtual playground");
  await expect(page.locator("main a")).toHaveCount(6);
  expect(await page.evaluate(() => customElements.get("turbo-virtual-list") !== undefined)).toBe(
    true,
  );
  expect(await page.evaluate(() => typeof window.Turbo)).toBe("object");
});

const FROM_THE_START = ["/basic", "/live", "/frame", "/stale", "/without-turbo"];

for (const path of FROM_THE_START) {
  test(`${path} windows its list`, async ({ page, request }) => {
    const found = complaints(page);
    await page.goto(path);

    const list = page.locator("#list");
    const { keys } = await order(request);
    expect(await list.evaluate((host) => (host as HTMLElement & { count: number }).count)).toBe(
      keys.length,
    );
    // The page is told how many rows there are, and never which.
    expect(await list.getAttribute("keys")).toBeNull();
    expect(keys.length).toBeGreaterThan(1000);
    expect(await page.locator("#rows > *").count()).toBeLessThan(150);

    await scrollFarDown(page);

    const top = (await place(page))!.key;
    expect(keys.indexOf(top)).toBeGreaterThanOrEqual(200);
    await expect(page.locator(`[id="${top}"] .subject`)).not.toBeEmpty();
    await expect(page.locator(`[id="${keys[0]}"]`)).not.toBeAttached();
    expect(await page.locator("#rows > *").count()).toBeLessThan(150);
    expect(found).toEqual([]);
  });
}

/** The first and the last key of the list, in its own order. */
async function endKeys(page: Page): Promise<{ first: string; last: string }> {
  const { keys } = await order(page.request, "log");
  return { first: keys[0]!, last: keys.at(-1)! };
}

test("/log windows its list from the end", async ({ page }) => {
  const found = complaints(page);
  await page.goto("/log");
  const { first } = await endKeys(page);
  await expect(status(page, "total")).toHaveText("3000");
  await expectAtEnd(page);
  await expect(page.locator(`[id="${first}"]`)).not.toBeAttached();
  expect(await page.locator("#rows > *").count()).toBeLessThan(150);

  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await expect
    .poll(
      async () => {
        const top = await topIndex(page);
        if (top > 20) await page.mouse.wheel(0, -60_000);
        return top;
      },
      // It takes some eight turns of the wheel, too many for the usual pauses.
      { intervals: [100] },
    )
    .toBeLessThanOrEqual(20);
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expect(page.locator(`[id="${first}"] .subject`)).not.toBeEmpty();
  expect(await page.locator("#rows > *").count()).toBeLessThan(150);
  expect(found).toEqual([]);
});

test("a message's text is never read as HTML", async ({ page }) => {
  await page.goto("/basic");
  await expect(page.locator("#msg_7 .subject")).toHaveText('Re: <b>bold</b> & "quoted"');
  await expect(page.locator("#msg_7 b")).toHaveCount(0);
});

test("go to a message reveals and focuses it", async ({ page }) => {
  const found = complaints(page);
  await page.goto("/basic");
  await page.getByLabel("Go to message").fill("msg_5000");
  await page.getByLabel("Align").selectOption("center");
  await page.getByRole("button", { name: "Go" }).click();

  await expect(page.locator("#msg_5000")).toBeInViewport();
  await expect(page.locator("#msg_5000")).toBeFocused();
  await expect(page.locator("#go-to-status")).toBeEmpty();
  await expect(page).toHaveURL("/basic");
  expect(found).toEqual([]);
});

test("go to a message that does not exist says so", async ({ page }) => {
  await page.goto("/basic");
  const field = page.getByLabel("Go to message");
  const status = page.getByRole("status");
  await field.fill("msg_0");
  await field.press("Enter");
  // The server said that there is none; `reveal()` says no more than that it did not get there.
  await expect(status).toHaveText("Did not get there, or no such message.");

  await field.fill("msg_2");
  await field.press("Enter");
  await expect(page.locator("#msg_2")).toBeFocused();
  await expect(status).toBeEmpty();
});

test("/rows answers only what the contract allows", async ({ page, request }) => {
  await page.goto("/basic");
  const version = (await page.locator("#list").getAttribute("version"))!;
  const wrapper = (text: string) => /^<turbo-virtual-list ([^>]*)>/.exec(text)?.[1];

  const first = await request.get("/rows?list=mailbox&offset=0&limit=32");
  expect(first.status()).toBe(200);
  expect(first.headers()["content-type"]).toBe("text/html; charset=utf-8");
  expect(first.headers()["x-turbo-virtual-version"]).toBeUndefined();
  expect(wrapper(await first.text())).toBe(`count="10000" offset="0" version="${version}"`);
  expect((await first.text()).match(/<li /g)).toHaveLength(32);

  // The last 16 rows, and not 32 that begin earlier.
  const last = await request.get("/rows?list=mailbox&offset=9984&limit=32");
  expect(last.status()).toBe(200);
  expect(wrapper(await last.text())).toBe(`count="10000" offset="9984" version="${version}"`);
  expect((await last.text()).match(/<li /g)).toHaveLength(16);

  // Past the end there are no rows, and the offset that was asked for is said again.
  const beyond = await request.get("/rows?list=mailbox&offset=10016&limit=32");
  expect(beyond.status()).toBe(200);
  expect(wrapper(await beyond.text())).toBe(`count="10000" offset="10016" version="${version}"`);
  expect((await beyond.text()).match(/<li /g)).toBeNull();

  // Any offset, with as many rows as are asked for.
  const odd = await request.get("/rows?list=mailbox&offset=5&limit=3");
  expect((await odd.text()).match(/<li id="[^"]+"/g)).toEqual(
    ["msg_6", "msg_7", "msg_8"].map((id) => `<li id="${id}"`),
  );

  for (const query of [
    "",
    "&offset=&limit=32",
    "&offset=-32&limit=32",
    "&offset=abc&limit=32",
    "&offset=1.5&limit=32",
    "&offset=0",
    "&offset=0&limit=0",
    "&offset=0&limit=-1",
    "&offset=0&limit=abc",
    "&offset=0&limit=1001",
    "&locate=",
    "&locate=msg_1&offset=0",
    "&locate=msg_1&limit=32",
    "&locate=msg_1&locate=msg_2",
  ]) {
    const response = await request.get(`/rows?list=mailbox${query}`);
    expect(response.status(), query).toBe(400);
  }
  for (const list of ["list=nope&", "list=toString&", ""]) {
    const response = await request.get(`/rows?${list}offset=0&limit=32`);
    expect(response.status(), list).toBe(404);
  }
});

test("/rows says where rows are, and which the list does not have", async ({ page, request }) => {
  await page.goto("/basic");
  const version = (await page.locator("#list").getAttribute("version"))!;
  const lookup = async () => {
    const response = await request.get("/rows?list=mailbox&locate=msg_9000%20msg_0%20msg_1");
    expect(response.status()).toBe(200);
    return (await response.text()).replaceAll("\n", "");
  };
  expect(await lookup()).toBe(
    `<turbo-virtual-list count="10000" version="${version}"><template data-turbo-virtual-locate>` +
      '<data value="msg_9000" data-index="8999"></data>' +
      '<data value="msg_0" data-missing></data>' +
      '<data value="msg_1" data-index="0"></data>' +
      "</template></turbo-virtual-list>",
  );

  // After a change: the count and the places of the order that is.
  expect(await change(request, "add")).toBe(204);
  const now = await order(request);
  expect(now.keys).toHaveLength(10_001);
  expect(await lookup()).toBe(
    `<turbo-virtual-list count="10001" version="${now.version}"><template data-turbo-virtual-locate>` +
      '<data value="msg_9000" data-index="9000"></data>' +
      '<data value="msg_0" data-missing></data>' +
      '<data value="msg_1" data-index="1"></data>' +
      "</template></turbo-virtual-list>",
  );
});

test("no page is sent the whole order", async ({ page, request }) => {
  expect((await request.get("/order?list=mailbox")).status()).not.toBe(200);
  for (const path of ["/basic", "/live", "/stale", "/without-turbo", "/log", "/frame/list"]) {
    const body = await (await request.get(path)).text();
    expect(body, path).not.toContain(" keys=");
    expect(body.match(/<li /g)!.length, path).toBeLessThanOrEqual(33);
  }
  await page.goto("/basic");
  const list = page.locator("#list");
  await expect(list).toHaveAttribute("count", "10000");
  await expect(list).toHaveAttribute("offset", "0");
  await page.goto("/log");
  await expect(list).toHaveAttribute("count", "3000");
  await expect(list).toHaveAttribute("offset", "2976");
});

test("reset sends a form back to its page, and never to another origin", async ({ request }) => {
  const reset = async (referer?: string) => {
    const response = await request.post("/mailbox/reset", {
      headers: referer === undefined ? {} : { referer },
      form: {},
      maxRedirects: 0,
    });
    expect(response.status()).toBe(303);
    return response.headers()["location"];
  };
  expect(await reset(`${origin}/basic?announce=1`)).toBe("/basic?announce=1");
  expect(await reset()).toBe("/");
  expect(await reset("not a URL")).toBe("/");
  expect(await reset("http://example.com/basic")).toBe("/");
  expect(await reset("http://127.0.0.1:1/basic")).toBe("/");
  // A path that a browser would read as another host.
  expect(await reset(`${origin}//example.com/`)).toBe("/");
});

test("a body that is too large is refused", async ({ request }) => {
  const response = await request.post("/mailbox/reset", {
    form: { note: "x".repeat(20_000) },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(413);
});

test("an odd request path is passed on, not thrown over", async ({ request }) => {
  // Whole URLs: alone, a target with two slashes would name another host.
  for (const target of ["//", "///", "//[", "//foo"]) {
    const response = await request.get(`${origin}${target}`);
    expect(response.status(), target).toBeLessThan(500);
    expect(await response.text(), target).not.toContain("<h1>turbo-virtual playground</h1>");
  }
});

test("go to a message that could not be loaded does not call it missing", async ({ page }) => {
  await page.goto("/basic");
  await page.route("**/rows?*", (route) => route.abort());
  await page.getByLabel("Go to message").fill("msg_5000");
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.locator("#go-to-status")).toHaveText("Did not get there, or no such message.");
});

/** Whether the list knows that it is out of date. */
function isStale(page: Page): Promise<boolean> {
  return page.locator("#list").evaluate((host) => (host as HTMLElement & { stale: boolean }).stale);
}

test("go to a message in a list that is out of date says so", async ({ page, request }) => {
  await page.goto("/basic");
  await request.post("/mailbox/reset", { headers: { accept: "application/json" } });
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect.poll(() => isStale(page)).toBe(true);
  await page.getByLabel("Go to message").fill("msg_5000");
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.locator("#go-to-status")).toHaveText("This list is out of date.");
});

test("go to a message says nothing of an earlier try", async ({ page }) => {
  await page.goto("/basic");
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/rows?*", async (route) => {
    await released;
    await route.continue();
  });
  await page.getByLabel("Go to message").fill("msg_5000");
  const go = page.getByRole("button", { name: "Go" });
  await go.click();
  // The second try ends the first, which then has no row.
  await go.click();
  release();
  await expect(page.locator("#msg_5000")).toBeFocused();
  await expect(page.locator("#go-to-status")).toBeEmpty();
});

/** One value, or one list, of the status panel. */
function status(page: Page, name: string): Locator {
  return page.locator(`#status [data-status="${name}"]`);
}

test("the status panel follows the list", async ({ page }) => {
  const found = complaints(page);
  await page.goto("/basic");
  const list = page.locator("#list");

  await expect(status(page, "total")).toHaveText("10000");
  await expect(status(page, "version")).toHaveText((await list.getAttribute("version"))!);
  await expect(status(page, "stale")).toHaveText("no");
  await expect(status(page, "mounted")).toHaveText(/^[1-9]\d*$/);
  expect(Number(await status(page, "mounted").textContent())).toBeLessThan(150);
  await expect(status(page, "place")).toHaveText(/^msg_\d+ [+-]\d+ px$/);
  const first = (await place(page))!.key;

  await scrollFarDown(page);

  // Both are read each time, as the place can still change by a pixel.
  await expect
    .poll(async () => {
      const at = await list.evaluate(
        (host) => (host as HTMLElement & { place: { key: string; offset: number } }).place,
      );
      const offset = Math.round(at.offset);
      const expected = `${at.key} ${offset < 0 ? "-" : "+"}${Math.abs(offset)} px`;
      return (await status(page, "place").textContent()) === expected;
    })
    .toBe(true);
  await expect(status(page, "place")).not.toContainText(`${first} `);
  await expect(page.getByRole("heading", { name: "Observed requests" })).toBeVisible();
  await expect(
    status(page, "requests")
      .getByRole("listitem")
      .filter({ hasText: /^offset [1-9]\d*$/ }),
  ).not.toHaveCount(0);
  expect(await status(page, "requests").getByRole("listitem").count()).toBeLessThanOrEqual(10);
  expect(found).toEqual([]);
});

test("the status panel outlives a render and moves to the new list", async ({ page }) => {
  await page.goto("/basic");
  const events = status(page, "events").getByRole("listitem");

  await page.evaluate(() => window.Turbo.visit(location.href, { action: "replace" }));
  await expect(events.first()).toHaveText("render: morph");

  // A visit to another URL brings a new body, and with it a new list element.
  await page.evaluate(() => {
    (window as Window & { old?: Element }).old = document.getElementById("list")!;
    window.Turbo.visit("/basic?again");
  });
  await expect(events.first()).toHaveText("render: replace");
  await expect(events).toHaveText(["render: replace", "render: morph"]);
  expect(await page.evaluate(() => (window as Window & { old?: Element }).old!.isConnected)).toBe(
    false,
  );

  await scrollFarDown(page);
  await expect(status(page, "place")).toContainText((await place(page))!.key);
});

test("the status panel says when the list is out of date", async ({ page, request }) => {
  await page.goto("/basic");
  await expect(status(page, "stale")).toHaveText("no");
  await request.post("/mailbox/reset", { headers: { accept: "application/json" } });

  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect(status(page, "stale")).toHaveText("yes");
  await expect(status(page, "events").getByRole("listitem").first()).toHaveText("stale: version");
});

test("the status panel names a page of rows that failed", async ({ page }) => {
  await page.goto("/basic");
  await page.route("**/rows?*", (route) => route.abort());
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect(status(page, "events").getByText(/^error at offset [1-9]\d*$/)).not.toHaveCount(0);
});

/**
 * The order the server has now, read as the list reads it: page by page. Nothing answers
 * with all of it at once.
 */
async function order(
  request: APIRequestContext,
  list = "mailbox",
): Promise<{ keys: string[]; version: string }> {
  for (;;) {
    const keys: string[] = [];
    const versions = new Set<string>();
    let count = Infinity;
    for (let offset = 0; offset < count; offset += 1000) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      const response = await request.get(`/rows?list=${list}&offset=${offset}&limit=1000`);
      expect(response.status()).toBe(200);
      // oxlint-disable-next-line no-await-in-loop
      const text = await response.text();
      count = Number(/ count="(\d+)"/.exec(text)![1]);
      versions.add(/ version="([^"]+)"/.exec(text)![1]!);
      keys.push(...[...text.matchAll(/<li id="([^"]+)"/g)].map((match) => match[1]!));
    }
    // Pages of two orders are of no use: once more then.
    if (versions.size === 1 && keys.length === count) return { keys, version: [...versions][0]! };
  }
}

/** Sends a change as a script does, and answers the status. */
async function change(
  request: APIRequestContext,
  name: string,
  form: Record<string, string> = {},
): Promise<number> {
  const response = await request.post(`/mailbox/${name}`, {
    headers: { accept: "application/json" },
    form,
  });
  return response.status();
}

/** Runs `action`, and answers how Turbo made the render that follows. */
async function renderAfter(page: Page, action: () => Promise<void>): Promise<string> {
  type Rendered = Window & { rendered?: Promise<string> };
  await page.evaluate(() => {
    (window as Rendered).rendered = new Promise((resolve) => {
      const listener = (event: Event) =>
        resolve((event as CustomEvent<{ renderMethod: string }>).detail.renderMethod);
      document.addEventListener("turbo:render", listener, { once: true });
    });
  });
  await action();
  return page.evaluate(() => (window as Rendered).rendered!);
}

/** The paths of the changes that the page asks the server for. */
function changesFrom(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "POST") paths.push(new URL(sent.url()).pathname);
  });
  return paths;
}

test("a change on the server morphs, and the reader stays", async ({ page, request }) => {
  const found = complaints(page);
  // With a query, as only a redirect to the very same URL is morphed.
  await page.goto("/live?a=1&b=%20");
  await goTo(page, "msg_4000", 30);
  const list = page.locator("#list");
  const { keys, version } = await order(request);
  await expect(list).toHaveAttribute("version", version);

  expect(await renderAfter(page, () => page.getByRole("button", { name: "Shuffle" }).click())).toBe(
    "morph",
  );

  await expect(list).not.toHaveAttribute("version", version);
  const now = await order(request);
  await expect(list).toHaveAttribute("version", now.version);
  const shuffled = now.keys;
  expect(shuffled).not.toEqual(keys);
  expect(shuffled.toSorted()).toEqual(keys.toSorted());
  // The rows around it are others, and could still push it away as they load.
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expectPlace(page, "msg_4000", 30);
  await expect(page).toHaveURL("/live?a=1&b=%20");
  expect(found).toEqual([]);
});

test("a button keeps the focus while the page morphs", async ({ page }) => {
  await page.goto("/live");
  const shuffle = page.getByRole("button", { name: "Shuffle" });
  await shuffle.focus();
  expect(await renderAfter(page, () => page.keyboard.press("Enter"))).toBe("morph");
  await expect(shuffle).toBeFocused();
});

test("a star changes a row and not the version", async ({ page }) => {
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const row = page.locator("#msg_4000");
  const version = (await page.locator("#list").getAttribute("version"))!;
  await expect(row).not.toHaveClass(/starred/);

  const star = page.getByRole("button", { name: "Star the top message" });
  expect(await renderAfter(page, () => star.click())).toBe("morph");

  await expect(row).toHaveClass(/starred/);
  await expect(row.locator(".subject")).toContainText("★");
  await expect(page.locator("#list")).toHaveAttribute("version", version);
  await expectPlace(page, "msg_4000", 30);
});

test("the buttons act on the row at the top of the view", async ({ page, request }) => {
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const press = (name: string) =>
    renderAfter(page, () => page.getByRole("button", { name }).click());

  await press("Add a message");
  expect((await order(request)).keys.indexOf("msg_4000")).toBe(4000);
  await expectPlace(page, "msg_4000", 30);

  await press("Remove the top message");
  expect((await order(request)).keys).not.toContain("msg_4000");
  await expect(page.locator("#msg_4000")).not.toBeAttached();

  await goTo(page, "msg_5000", 30);
  const { keys } = await order(request);
  await press("Move the top message far away");
  expect((await order(request)).keys.indexOf("msg_5000")).toBe(keys.indexOf("msg_5000") + 2000);
  await expectPlace(page, "msg_5000", 30);
});

test("a button does not act on a row that has not loaded", async ({ page, request }) => {
  await page.goto("/live");
  const before = await order(request);
  const changes = changesFrom(page);
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/rows?*", async (route) => {
    await released;
    await route.continue();
  });

  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await page.mouse.wheel(0, 60_000);
  await expect.poll(() => topIndex(page)).toBeGreaterThan(200);
  // A placeholder: the message that belongs there has not come.
  expect((await topRow(page)).id).toBe("");

  const line = page.getByRole("status");
  const remove = page.getByRole("button", { name: "Remove the top message" });
  await remove.click();
  await expect(line).toHaveText("Wait for the rows to load.");
  expect(changes).toEqual([]);
  expect(await order(request)).toEqual(before);

  release();
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await renderAfter(page, () => remove.click());
  await expect(line).toBeEmpty();
  expect(changes).toEqual(["/mailbox/remove"]);
  expect((await order(request)).keys).toHaveLength(before.keys.length - 1);
});

test("a button does not act on a list that is out of date", async ({ page, request }) => {
  await page.goto("/live");
  expect(await change(request, "shuffle")).toBe(204);
  const before = await order(request);
  const changes = changesFrom(page);
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect(status(page, "stale")).toHaveText("yes");

  const line = page.getByRole("status");
  await page.getByRole("button", { name: "Remove the top message" }).click();
  await expect(line).toHaveText("This list is out of date.");
  expect(changes).toEqual([]);
  expect(await order(request)).toEqual(before);

  await renderAfter(page, () => page.getByRole("button", { name: "Add a message" }).click());
  await expect(line).toBeEmpty();
  await expect(status(page, "stale")).toHaveText("no");
  expect(changes).toEqual(["/mailbox/add"]);
});

/** The HTML of one message, from the page of rows that has it now. */
async function messageHtml(request: APIRequestContext, id: string): Promise<string> {
  const index = (await order(request)).keys.indexOf(id);
  const offset = index - (index % 32);
  const rows = await (await request.get(`/rows?list=mailbox&offset=${offset}&limit=32`)).text();
  const html = rows.split("</li>").find((row) => row.includes(`<li id="${id}" `));
  expect(html, id).toBeDefined();
  return html!;
}

test("a change meant for an older order is refused", async ({ request }) => {
  const old = await order(request);
  const id = old.keys[0]!;
  expect(await change(request, "shuffle")).toBe(204);
  const now = await order(request);
  // A star changes neither keys nor version, so the message itself has to be looked at, and
  // after each try: a second one would take the star of the first away again.
  const html = await messageHtml(request, id);
  const refused: Record<string, string>[] = [
    { id, version: old.version },
    { id },
    { id: "msg_0", version: now.version },
    { version: now.version },
  ];
  for (const name of ["remove", "move", "star"]) {
    for (const form of refused) {
      const tried = `${name} ${JSON.stringify(form)}`;
      expect(await change(request, name, form), tried).toBe(409);
      expect(await order(request), tried).toEqual(now);
      expect(await messageHtml(request, id), tried).toBe(html);
    }
  }
  // A form is sent back all the same, to be shown the list as it is.
  const form = await request.post("/mailbox/remove", {
    headers: { referer: `${origin}/live?a=1` },
    form: { id, version: old.version },
    maxRedirects: 0,
  });
  expect(form.status()).toBe(303);
  expect(form.headers()["location"]).toBe("/live?a=1");

  expect(await order(request)).toEqual(now);
  expect(await change(request, "shuffle", { list: "nope" })).toBe(404);
});

test("a change that is refused says so on the page that comes back", async ({ page, request }) => {
  const other = await page.context().newPage();
  await page.goto("/live?a=1");
  await other.goto("/live");
  await renderAfter(other, () => other.getByRole("button", { name: "Shuffle" }).click());
  const now = await order(request);
  const list = page.locator("#list");
  // Nothing has told this page yet.
  await expect(list).not.toHaveAttribute("version", now.version);
  await expect(status(page, "stale")).toHaveText("no");

  const line = page.locator("#change-status");
  const remove = page.getByRole("button", { name: "Remove the top message" });
  expect(await renderAfter(page, () => remove.click())).toBe("morph");
  await expect(line).toHaveText("That change was not made: the list had changed. Try again.");
  expect(await order(request)).toEqual(now);
  await expect(list).toHaveAttribute("version", now.version);
  await expect(list).toHaveAttribute("count", String(now.keys.length));
  await expect(page).toHaveURL("/live?a=1");

  // It is said once, and to nobody else.
  await other.reload();
  await expect(other.locator("#change-status")).toBeEmpty();
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await renderAfter(page, () => remove.click());
  await expect(line).toBeEmpty();
  expect((await order(request)).keys).toHaveLength(now.keys.length - 1);
});

test("what a refused change left to say is gone after a reset", async ({ page, request }) => {
  const refuse = () => request.post("/mailbox/remove", { form: { id: "msg_1" }, maxRedirects: 0 });
  const line = page.locator("#change-status");
  expect((await refuse()).status()).toBe(303);
  await page.goto("/live");
  await expect(line).toHaveText("That change was not made: the list had changed. Try again.");

  expect((await refuse()).status()).toBe(303);
  expect(await change(request, "reset")).toBe(204);
  await page.goto("/live");
  await expect(line).toBeEmpty();
});

test("a message moves 2,000 places on, or back near the end", async ({ request }) => {
  const { keys, version } = await order(request);
  expect(await change(request, "move", { id: keys[7999]!, version })).toBe(204);
  let now = await order(request);
  expect(now.keys.indexOf(keys[7999]!)).toBe(9999);

  const id = now.keys[8000]!;
  expect(await change(request, "move", { id, version: now.version })).toBe(204);
  now = await order(request);
  expect(now.keys.indexOf(id)).toBe(6000);
});

test("a note stays while its row has focus", async ({ page }) => {
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const row = page.locator("#msg_4001");
  const note = row.getByLabel("Note");
  await note.click();
  await page.keyboard.type("draft");

  // The wheel, as a reader scrolls: it leaves the focus where it is.
  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await expect
    .poll(async () => {
      const top = await topIndex(page);
      if (top < 4200) await page.mouse.wheel(0, 20_000);
      return top;
    })
    .toBeGreaterThanOrEqual(4200);
  await expect(page.locator("#msg_4002")).not.toBeAttached();
  await expect(row).toBeAttached();
  await expect(row).not.toBeInViewport();

  await expect
    .poll(async () => {
      const distance = await row.evaluate(
        (row) =>
          row.getBoundingClientRect().top -
          document.getElementById("list")!.getBoundingClientRect().top,
      );
      const inView = distance >= 0 && distance < 400;
      if (!inView) await page.mouse.wheel(0, distance - 200);
      return inView;
    })
    .toBe(true);
  await expect(page.locator("#msg_4002")).toBeAttached();
  await expect(note).toHaveValue("draft");
  await expect(note).toBeFocused();
});

/** Waits until the rows next to `row` are its neighbors in the list, and all rows have content. */
async function expectLoadedAround(row: Locator): Promise<void> {
  await expect
    .poll(() =>
      row.evaluate((row) => {
        const index = (of: Element | null) => Number(of?.getAttribute("data-index") ?? NaN);
        return (
          index(row.previousElementSibling) === index(row) - 1 &&
          index(row.nextElementSibling) === index(row) + 1 &&
          !row.parentElement!.querySelector(":scope > :not([id])")
        );
      }),
    )
    .toBe(true);
}

test("a change that arrives while typing keeps the draft and the focus", async ({ page }) => {
  // In real time: with Playwright's clock an animation frame can come before the event of
  // a scroll, which no browser does, and the scroll is then undone.
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const changes = changesFrom(page);
  const list = page.locator("#list");
  const version = (await list.getAttribute("version"))!;
  const row = page.locator("#msg_4001");
  const note = row.getByLabel("Note");
  await note.click();
  await page.keyboard.type("draft");

  const later = page.getByRole("button", { name: "Change this list in 3 seconds" });
  const render = await renderAfter(page, async () => {
    await later.click();
    // One change is on its way already.
    await later.click();
    await note.click();
  });
  expect(render).toBe("morph");

  await expect(list).not.toHaveAttribute("version", version);
  await expect(note).toHaveValue("draft");
  await expect(note).toBeFocused();
  await expect(note).not.toBeInViewport();
  await page.keyboard.type(" more");
  await expectLoadedAround(row);
  // The rows that loaded can have pushed the note out of view again.
  await page.keyboard.type("!");
  await expect(note).toBeInViewport();
  await expect(note).toHaveValue("draft more!");
  await expect(note).toBeFocused();
  // Longer than there was between the two clicks.
  await page.waitForTimeout(1000);
  expect(changes).toEqual(["/mailbox/shuffle"]);
});

// The row with the note is the top row in view. The list scrolls along with the change in
// height of the rows above it, but not with that of the row below it.
test("the top row stays in its place as the rows around it mount", async ({ page, request }) => {
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const row = page.locator("#msg_4001");
  const note = row.getByLabel("Note");
  await note.click();
  // The 42nd order after a reset puts the row where it takes this: the 5 rows above it
  // are 60 px higher in all than the estimate, and the one below it is 36 px higher.
  for (let i = 0; i < 42; i++) await request.post("/mailbox/shuffle", { maxRedirects: 0 });
  await renderAfter(page, () =>
    page.evaluate(() => window.Turbo.visit(location.href, { action: "replace" })),
  );
  await expect(row).toHaveAttribute("data-index", "1523");
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expect(note).not.toBeInViewport();

  /** Types a key, for which the browser scrolls to the note, and answers where the row ends up. */
  const topAfter = async (key: string) => {
    await page.keyboard.type(key);
    await expectLoadedAround(row);
    return (await row.boundingBox())!.y;
  };
  const first = await topAfter("a");
  await expect(note).toBeInViewport();
  // All rows have been measured now, so this one stays where the browser puts it.
  const second = await topAfter("b");
  await expect(note).toBeInViewport();
  // The scroller rounds to whole pixels.
  expect(Math.abs(second - first)).toBeLessThanOrEqual(1);
  await expect(note).toHaveValue("ab");
});

test("the view stays put when a focused row moves up", async ({ page, request }) => {
  await page.goto("/live");
  await goTo(page, "msg_8763", 30);
  const row = page.locator("#msg_8764");
  const note = row.getByLabel("Note");
  await note.click();
  const version = (await page.locator("#list").getAttribute("version"))!;
  await request.post("/mailbox/move", { form: { id: "msg_8764", version }, maxRedirects: 0 });
  await renderAfter(page, () =>
    page.evaluate(() => window.Turbo.visit(location.href, { action: "replace" })),
  );
  await expect(row).toHaveAttribute("data-index", "6763");
  await expectLoadedAround(page.locator("#msg_8763"));
  await expectPlace(page, "msg_8763", 30);
  const { keys } = await order(request);
  const mounted = await page
    .locator("#rows > *")
    .evaluateAll((rows) =>
      rows.map((element) => ({ id: element.id, index: element.getAttribute("data-index") })),
    );
  let previous = -1;
  for (const { id, index } of mounted) {
    const position = keys.indexOf(id);
    expect(position, id).toBeGreaterThan(previous);
    expect(index, id).toBe(String(position));
    previous = position;
  }
  await expect(note).toBeFocused();
});

test("a change to a message empties its note, unless the note has focus", async ({ page }) => {
  await page.goto("/live");
  await goTo(page, "msg_4000", 30);
  const row = page.locator("#msg_4000");
  const note = row.getByLabel("Note");
  const other = page.locator("#msg_4001").getByLabel("Note");
  await other.fill("other");

  // The button takes the focus.
  await note.fill("draft");
  const star = page.getByRole("button", { name: "Star the top message" });
  await renderAfter(page, () => star.click());
  await expect(row).toHaveClass(/starred/);
  await expect(note).toHaveValue("");

  // The focus stays in the note: the message changes, and the note keeps the draft.
  await note.fill("draft");
  await renderAfter(page, () =>
    page
      .locator("form", { has: star })
      .evaluate((form) => (form as HTMLFormElement).requestSubmit()),
  );
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expect(row).not.toHaveClass(/starred/);
  await expect(note).toHaveValue("draft");
  await expect(note).toBeFocused();
  // It keeps it when the focus leaves, until the message next changes.
  await other.focus();
  await expect(note).toHaveValue("draft");

  // A message that did not change is left alone.
  await expect(other).toHaveValue("other");
});

test("a frame reload brings the new order and keeps the place", async ({ page }) => {
  const found = complaints(page);
  await page.goto("/frame");
  const list = page.locator("turbo-frame#mailbox #list");
  await expect(list).toBeAttached();
  await goTo(page, "msg_4000", 30);
  const version = (await list.getAttribute("version"))!;
  const renders = status(page, "events").getByRole("listitem").filter({ hasText: "frame render" });
  await expect(renders).toHaveCount(1);

  await page.getByRole("button", { name: "Shuffle" }).click();

  await expect(renders).toHaveCount(2);
  await expect(list).not.toHaveAttribute("version", version);
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expectPlace(page, "msg_4000", 30);
  expect(found).toEqual([]);
});

test("the frame hands the settings of the page to its list", async ({ request }) => {
  const html = async (path: string) => (await request.get(path)).text();
  expect(await html("/frame")).toContain('src="/frame/list"');
  expect(await html("/frame?announce=1")).toContain('src="/frame/list?announce=1"');
  expect(await html("/frame/list")).not.toContain("announce-position");
  expect(await html("/frame/list?announce=1")).toContain("announce-position");
});

test("a change that the server refuses says so", async ({ page }) => {
  await page.goto("/frame");
  const line = page.getByRole("status");
  const add = page.getByRole("button", { name: "Add a message" });
  await page.route("**/mailbox/add", (route) => route.fulfill({ status: 409 }));
  await add.click();
  await expect(line).toHaveText("The server did not make the change.");

  await page.unroute("**/mailbox/add");
  await add.click();
  await expect(status(page, "total")).toHaveText("10001");
  await expect(line).toBeEmpty();
});

/** Waits long enough for the page to have acted on an answer. */
async function pause(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
}

/** Lets the server make a change, and loses its answer on the way back. */
async function loseAnswer(page: Page, path: string): Promise<void> {
  await page.route(`**${path}`, async (route) => {
    await route.fetch();
    await route.abort();
  });
}

const NO_ANSWER = "No answer from the server.";
const RECONCILED = `${NO_ANSWER} The list below shows what it has now.`;

test("a change whose answer is lost shows in the frame", async ({ page, request }) => {
  await page.goto("/frame");
  const list = page.locator("#list");
  await expect(list).toBeAttached();
  await loseAnswer(page, "/mailbox/add");
  await page.getByRole("button", { name: "Add a message" }).click();
  await expect(page.locator("#change-status")).toHaveText(RECONCILED);
  const now = await order(request);
  expect(now.keys).toHaveLength(10_001);
  await expect(list).toHaveAttribute("count", String(now.keys.length));
  await expect(list).toHaveAttribute("version", now.version);
});

test("a server that is gone leaves the list, and no claim about it", async ({ page }) => {
  await page.goto("/frame");
  const list = page.locator("#list");
  const version = (await list.getAttribute("version"))!;
  await page.route(/\/(mailbox\/add|frame\/list)$/, (route) => route.abort());
  const failed = page.waitForEvent("requestfailed", (sent) => sent.url().endsWith("/frame/list"));
  await page.getByRole("button", { name: "Add a message" }).click();
  await failed;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator("#change-status")).toHaveText(NO_ANSWER);
  await expect(list).toHaveAttribute("version", version);
});

const NOT_SHOWN =
  "The change was made, but the list could not be loaded. Reload the page to see it.";

test("a change that the frame could not load says so", async ({ page, request }) => {
  await page.goto("/frame");
  await expect(page.locator("#list")).toBeAttached();
  await page.route("**/frame/list", (route) => route.abort(), { times: 1 });
  const add = page.getByRole("button", { name: "Add a message" });
  await add.click();
  await expect(page.locator("#change-status")).toHaveText(NOT_SHOWN);
  expect((await order(request)).keys).toHaveLength(10_001);
  await expect(status(page, "total")).toHaveText("10000");

  // The next change brings the list, and with it the one before.
  await add.click();
  await expect(status(page, "total")).toHaveText("10002");
  await expect(page.locator("#change-status")).toBeEmpty();
});

for (const [answer, text] of [
  ["lost", NO_ANSWER],
  ["made", NOT_SHOWN],
] as const) {
  test(`an error page for the frame is not taken for the list: ${answer}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("/frame");
    const list = page.locator("#list");
    const version = (await list.getAttribute("version"))!;
    if (answer === "lost") await loseAnswer(page, "/mailbox/add");
    await page.route("**/frame/list", (route) =>
      route.fulfill({ status: 500, contentType: "text/html", body: "<h1>Broken</h1>" }),
    );
    // Turbo sets this for an answer without the frame too.
    const frame = page.locator("turbo-frame#mailbox");
    await expect(frame).toHaveAttribute("complete");
    const failed = page.waitForResponse("**/frame/list");
    await page.getByRole("button", { name: "Add a message" }).click();
    await (await failed).finished();
    await expect(frame).toHaveAttribute("complete");
    await pause(page);
    await expect(page.locator("#change-status")).toHaveText(text);
    // The old list is still there, and not Turbo's message or the error page.
    await expect(list).toHaveAttribute("version", version);
    await expect(page).toHaveURL("/frame");
    expect(errors).toEqual([]);
  });
}

test("a reload that a later one replaces is not called a failure", async ({ page }) => {
  await page.goto("/frame");
  await expect(page.locator("#list")).toBeAttached();
  // Never answered: Turbo cancels it for the second.
  await page.route("**/frame/list", () => {}, { times: 1 });
  const add = page.getByRole("button", { name: "Add a message" });
  const asked = page.waitForRequest("**/frame/list");
  await add.click();
  await asked;
  await add.click();
  await expect(status(page, "total")).toHaveText("10002");
  await pause(page);
  await expect(page.locator("#change-status")).toBeEmpty();
});

for (const [path, name] of [
  ["/stale", "Change the list behind this page"],
  ["/without-turbo", "Shuffle on the server"],
] as const) {
  test(`a change whose answer is lost shows on ${path}`, async ({ page, request }) => {
    await page.goto(path);
    const list = page.locator("#list");
    const version = (await list.getAttribute("version"))!;
    await loseAnswer(page, "/mailbox/shuffle");
    await page.getByRole("button", { name }).click();
    await expect(page.locator("#change-status")).toHaveText(RECONCILED);
    const now = await order(request);
    expect(now.version).not.toBe(version);
    await expect(list).toHaveAttribute("count", String(now.keys.length));
    await expect(list).toHaveAttribute("version", now.version);
  });
}

test("an answer that comes after the reader has left is not for the next page", async ({
  page,
}) => {
  await page.goto("/stale");
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/mailbox/shuffle", async (route) => {
    await released;
    await route.continue();
  });
  const asked = page.waitForRequest("**/mailbox/shuffle");
  await page.getByRole("button", { name: "Change the list behind this page" }).click();
  const change = await asked;

  await page.getByRole("link", { name: "In a Turbo Frame" }).click();
  await expect(page).toHaveURL("/frame");
  await expect(page.locator("turbo-frame#mailbox #list")).toBeAttached();
  // Something for the line to say, which the late answer could clear.
  await page.route("**/mailbox/add", (route) => route.fulfill({ status: 409 }));
  await page.getByRole("button", { name: "Add a message" }).click();
  const line = page.locator("#change-status");
  await expect(line).toHaveText("The server did not make the change.");

  const reloads: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().endsWith("/frame/list")) reloads.push(sent.url());
  });
  release();
  await (await change.response())!.finished();
  await pause(page);
  await expect(line).toHaveText("The server did not make the change.");
  expect(reloads).toEqual([]);
});

test("a refresh that the reader leaves says nothing on the next page", async ({ page }) => {
  await page.goto("/stale");
  await loseAnswer(page, "/mailbox/shuffle");
  // Never answered: the reader goes on before it is.
  await page.route("**/stale", () => {});
  const asked = page.waitForRequest("**/stale");
  await page.getByRole("button", { name: "Change the list behind this page" }).click();
  await asked;
  await page.getByRole("link", { name: "In a Turbo Frame" }).click();
  await expect(page.locator("turbo-frame#mailbox #list")).toBeAttached();
  await pause(page);
  await expect(page.locator("#change-status")).toBeEmpty();
});

test("a release whose answer is lost says no more than that", async ({ page, request }) => {
  await page.goto("/basic");
  expect(await answerRows(request, "held")).toBe(204);
  await page.locator("#list").evaluate((host) => (host.scrollTop = 52_000));
  await expect.poll(async () => (await settings(request)).held).toBeGreaterThan(0);
  await loseAnswer(page, "/settings/release");
  await page.getByRole("button", { name: "Release held rows" }).click();
  await expect(page.getByRole("status")).toHaveText(NO_ANSWER);
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  expect((await settings(request)).held).toBe(0);
});

/** Counts the `turbo-virtual:stale` events from now on, across renders of the page. */
async function staleEvents(page: Page): Promise<() => Promise<number>> {
  const seen = await page.evaluateHandle(() => {
    const seen = { count: 0 };
    document.addEventListener("turbo-virtual:stale", () => seen.count++);
    return seen;
  });
  return async () => (await seen.jsonValue()).count;
}

/** Changes the list behind the page, and scrolls to rows that have not loaded. */
async function goStale(page: Page): Promise<void> {
  const answered = page.waitForResponse("**/mailbox/shuffle");
  await page.getByRole("button", { name: "Change the list behind this page" }).click();
  expect((await answered).status()).toBe(204);
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
}

test("by default the page is told once, and refreshes when asked", async ({ page, request }) => {
  const found = complaints(page);
  await page.goto("/stale");
  const list = page.locator("#list");
  const bar = page.locator("#stale-bar");
  const note = page.locator("#stale-note");
  const links = page.getByRole("navigation", { name: "Who refreshes" });
  await expect(links.locator("[aria-current=page]")).toHaveText("You refresh");
  await expect(list).not.toHaveAttribute("recover");
  const events = await staleEvents(page);
  const old = await list.getAttribute("version");

  await goStale(page);

  await expect(bar).toBeVisible();
  await expect(bar).toContainText("This list has changed.");
  await expect(note).toBeVisible();
  await expect(status(page, "stale")).toHaveText("yes");
  expect(await isStale(page)).toBe(true);
  expect(await events()).toBe(1);
  await expect(list).toHaveAttribute("version", old!);

  const refresh = bar.getByRole("button", { name: "Refresh" });
  expect(await renderAfter(page, () => refresh.click())).toBe("morph");

  await expect.poll(() => isStale(page)).toBe(false);
  await expect(bar).toBeHidden();
  await expect(note).toBeHidden();
  await expect(list).toHaveAttribute("version", (await order(request)).version);
  await expect(status(page, "stale")).toHaveText("no");
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  expect(await events()).toBe(1);
  expect(found).toEqual([]);
});

test("a keyboard reader who refreshes keeps a place in the page", async ({ page }) => {
  await page.goto("/stale");
  await goStale(page);
  const refresh = page.locator("#stale-bar").getByRole("button", { name: "Refresh" });
  await refresh.focus();
  expect(await renderAfter(page, () => page.keyboard.press("Enter"))).toBe("morph");
  await expect(page.locator("#stale-bar")).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Change the list behind this page" }),
  ).toBeFocused();
});

test("with recover=auto the list refreshes by itself", async ({ page, request }) => {
  const found = complaints(page);
  await page.goto("/stale");
  await page.getByRole("link", { name: "The element refreshes" }).click();
  await expect(page).toHaveURL("/stale?recover=auto");
  const list = page.locator("#list");
  await expect(list).toHaveAttribute("recover", "auto");
  await expect(page.locator("nav[aria-label='Who refreshes'] [aria-current=page]")).toHaveText(
    "The element refreshes",
  );
  const events = await staleEvents(page);

  await goStale(page);

  await expect.poll(events).toBe(1);
  await expect(list).toHaveAttribute("version", (await order(request)).version);
  await expect.poll(() => isStale(page)).toBe(false);
  await expect(list).toHaveAttribute("recover", "auto");
  await expect(status(page, "events").getByText("render: morph")).toHaveCount(1);
  await expect(status(page, "stale")).toHaveText("no");
  await expect(page.locator("#stale-bar")).toBeHidden();
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  expect(await events()).toBe(1);
  expect(found).toEqual([]);
});

test("the list works on a page that never loaded Turbo", async ({ page, request }) => {
  const found = complaints(page);
  const scripts: string[] = [];
  await page.goto("/basic");
  page.on("request", (sent) => scripts.push(sent.url()));
  await page.getByRole("navigation").getByRole("link", { name: "Without Turbo" }).click();
  await expect(page).toHaveURL("/without-turbo");
  await expect(page.getByText("Turbo on this page: no")).toBeVisible();
  expect(await page.evaluate(() => window.Turbo)).toBeUndefined();
  expect(scripts.filter((url) => url.includes("hotwired"))).toEqual([]);

  const list = page.locator("#list");
  await goTo(page, "msg_4000", 30);
  const { keys, version } = await order(request);
  const answered = page.waitForResponse("**/mailbox/shuffle");
  await page.getByRole("button", { name: "Shuffle on the server" }).click();
  expect((await answered).status()).toBe(204);
  const now = await order(request);
  expect(now.keys).not.toEqual(keys);
  // The page does not know yet.
  await expect(list).toHaveAttribute("version", version);

  await page.getByRole("button", { name: "Load the new order" }).click();

  await expect(list).toHaveAttribute("version", now.version);
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  const rows = await page
    .locator("#rows > *")
    .evaluateAll((rows) => rows.map((row) => [row.id, Number(row.getAttribute("data-index"))]));
  expect(rows.length).toBeGreaterThan(1);
  expect(rows).toEqual(rows.map(([id]) => [id, now.keys.indexOf(id as string)]));
  expect(await isStale(page)).toBe(false);
  await expectPlace(page, "msg_4000", 30);
  await expect(status(page, "version")).toHaveText(now.version);
  expect(found).toEqual([]);
});

test("every link to the page without Turbo leaves Turbo", async ({ page }) => {
  await page.goto("/");
  const links = page.locator('a[href="/without-turbo"]');
  await expect(links).toHaveCount(2);
  for (const link of await links.all()) await expect(link).toHaveAttribute("data-turbo", "false");

  // Turbo itself loads the page anew when something visits it all the same.
  await page.evaluate(() => window.Turbo.visit("/without-turbo"));
  await expect(page.getByText("Turbo on this page: no")).toBeVisible();
  expect(await page.evaluate(() => window.Turbo)).toBeUndefined();
});

test("an order that could not be loaded leaves the list as it is", async ({ page }) => {
  await page.goto("/without-turbo");
  const version = (await page.locator("#list").getAttribute("version"))!;
  await page.route("**/rows?*", (route) => route.fulfill({ status: 500 }));
  await page.getByRole("button", { name: "Load the new order" }).click();
  await expect(page.locator("#change-status")).toHaveText("The new order could not be loaded.");
  await expect(page.locator("#list")).toHaveAttribute("version", version);
});

test("the older of two answers does not undo the newer", async ({ page, request }) => {
  await page.goto("/without-turbo");
  const load = page.getByRole("button", { name: "Load the new order" });
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  // Has its answer from the server at once, and brings it to the page last.
  await page.route(
    "**/rows?*",
    async (route) => {
      const response = await route.fetch();
      answer();
      await released;
      // The list has given the request up by then, as a later refresh came.
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await load.click();
  await answered;

  expect(await change(request, "shuffle")).toBe(204);
  const { version } = await order(request);
  await load.click();
  await expect(page.locator("#list")).toHaveAttribute("version", version);

  release();
  // Long enough for the page to have acted on it.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(page.locator("#list")).toHaveAttribute("version", version);
  // The refresh that was replaced is no failure to tell of.
  await expect(page.locator("#change-status")).toBeEmpty();
});

test("the count on the page follows the order that is loaded", async ({ page, request }) => {
  await page.goto("/without-turbo");
  const summary = page.locator("#list .summary");
  const load = page.getByRole("button", { name: "Load the new order" });
  await expect(summary).toHaveText("10,000 messages");

  // From another tab, which this page hears nothing of.
  const removeFirst = async () => {
    const { keys, version } = await order(request);
    return change(request, "remove", { id: keys[0]!, version });
  };
  const changes = [() => change(request, "add"), removeFirst, removeFirst];
  for (const [index, make] of changes.entries()) {
    expect(await make()).toBe(204);
    await load.click();
    const { keys, version } = await order(request);
    expect(keys).toHaveLength([10_001, 10_000, 9_999][index]!);
    await expect(page.locator("#list")).toHaveAttribute("version", version);
    await expect(summary).toHaveText(`${keys.length.toLocaleString("en-US")} messages`);
    await expect(status(page, "total")).toHaveText(String(keys.length));
  }
});

/** Polls until the last row of the list ends where the list's view does. */
async function expectAtEnd(page: Page): Promise<void> {
  const { last } = await endKeys(page);
  await expect
    .poll(() =>
      page.locator("#list").evaluate((host, last) => {
        const row = document.getElementById(last);
        const end = host.getBoundingClientRect().top + host.clientTop + host.clientHeight;
        return row ? Math.abs(row.getBoundingClientRect().bottom - end) : null;
      }, last),
    )
    .toBeLessThanOrEqual(1);
}

test("a log opens at its end and stays there when lines arrive", async ({ page }) => {
  const found = complaints(page);
  await page.goto("/log");
  await expectAtEnd(page);
  const append = page.getByRole("button", { name: "Append 5 lines" });

  // The third time, the last page of the list has too few rows to fill the view.
  for (const size of [3005, 3010, 3015]) {
    const { last } = await endKeys(page);
    expect(await renderAfter(page, () => append.click())).toBe("morph");
    await expect(status(page, "total")).toHaveText(String(size));
    expect((await endKeys(page)).last).not.toBe(last);
    await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
    await expectAtEnd(page);
  }
  expect(found).toEqual([]);
});

test("a reader who has scrolled up in the log stays put", async ({ page }) => {
  await page.goto("/log");
  await goTo(page, "log_1500", 30);
  const append = page.getByRole("button", { name: "Append 5 lines" });
  expect(await renderAfter(page, () => append.click())).toBe("morph");
  await expect(status(page, "total")).toHaveText("3005");
  await expect(page.locator("#rows > :not([id])")).toHaveCount(0);
  await expectPlace(page, "log_1500", 30);
});

test("append adds as many lines as it is asked to", async ({ request }) => {
  const total = async () => {
    return (await order(request, "log")).keys.length;
  };
  expect(await change(request, "append", { list: "log", count: "2" })).toBe(204);
  expect(await total()).toBe(3002);
  for (const count of ["0", "-1", "1.5", "many", "1000000"]) {
    expect(await change(request, "append", { list: "log", count }), count).toBe(409);
  }
  expect(await total()).toBe(3002);
});

/** How rows answer now, and how many requests for them wait. */
async function settings(request: APIRequestContext): Promise<{ rows: string; held: number }> {
  return (await request.get("/settings")).json();
}

/** Sets how rows answer, as a script does, and answers the status. */
async function answerRows(request: APIRequestContext, rows: string): Promise<number> {
  const headers = { accept: "application/json" };
  return (await request.post("/settings", { headers, form: { rows } })).status();
}

/** Counts the requests of the page that have no answer yet, from now on. */
function waitingRequests(page: Page): () => number {
  const waiting = new Set<Request>();
  page.on("request", (sent) => waiting.add(sent));
  page.on("requestfinished", (sent) => waiting.delete(sent));
  page.on("requestfailed", (sent) => waiting.delete(sent));
  return () => waiting.size;
}

/** Waits until every request is answered, and no frame after that has led to another. */
async function settle(page: Page, waiting: () => number): Promise<void> {
  await expect.poll(waiting).toBe(0);
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  });
  await expect.poll(waiting).toBe(0);
}

/** Chooses how rows answer with the controls of the page. */
async function choose(page: Page, rows: string): Promise<void> {
  await page.getByLabel("Rows answer").selectOption(rows);
  await renderAfter(page, () => page.getByRole("button", { name: "Apply" }).click());
}

/**
 * Starts a request for rows, and waits until the server holds it: else it could arrive
 * after what is to answer it. The response is in an object, as `await` would wait for it.
 */
async function heldRows(request: APIRequestContext): Promise<{ response: Promise<APIResponse> }> {
  expect(await answerRows(request, "held")).toBe(204);
  const response = request.get("/rows?list=mailbox&offset=320&limit=32");
  await expect.poll(async () => (await settings(request)).held).toBe(1);
  return { response };
}

for (const path of [...FROM_THE_START, "/log"]) {
  test(`${path} has the controls`, async ({ page, request }) => {
    await page.goto(`${path}?announce=1`);
    const select = page.getByLabel("Rows answer");
    await expect(select).toHaveValue("normal");

    // Without Turbo each is an ordinary navigation, and not a morph.
    const press = async (name: string) => {
      const loaded = page.waitForResponse(`**${path}?announce=1`);
      await page.getByRole("button", { name, exact: true }).click();
      await loaded;
    };
    await select.selectOption("slow");
    await press("Apply");
    await expect.poll(() => settings(request)).toEqual({ rows: "slow", held: 0 });
    await expect(select).toHaveValue("slow");
    const released = page.waitForResponse("**/settings/release");
    await page.getByRole("button", { name: "Release held rows" }).click();
    expect((await released).status()).toBe(204);
    await expect(select).toHaveValue("slow");
    await press("Reset");
    await expect(select).toHaveValue("normal");
    expect((await settings(request)).rows).toBe("normal");

    await expect(page).toHaveURL(`${path}?announce=1`);
    await expect(page.locator("#list")).toHaveAttribute("announce-position");
    await expect(page.locator("#rows > [aria-setsize]")).not.toHaveCount(0);
    await page.getByRole("link", { name: "Announce position: on" }).click();
    await expect(page).toHaveURL(path);
    await expect(page.getByRole("link", { name: "Announce position: off" })).toBeVisible();
    await expect(page.locator("#list")).not.toHaveAttribute("announce-position");
  });
}

test("the settings refuse what they do not know", async ({ request }) => {
  expect(await answerRows(request, "failing")).toBe(204);
  for (const rows of ["", "nope", "toString"]) {
    expect(await answerRows(request, rows), rows).toBe(400);
  }
  expect(await settings(request)).toEqual({ rows: "failing", held: 0 });
  const failed = await request.get("/rows?list=mailbox&offset=32&limit=32");
  expect(failed.status()).toBe(503);
  expect(failed.headers()["content-type"]).toBe("text/plain; charset=utf-8");
});

test("slow rows take their time", async ({ request }) => {
  expect(await answerRows(request, "slow")).toBe(204);
  const start = performance.now();
  const response = await request.get("/rows?list=mailbox&offset=32&limit=32");
  expect(performance.now() - start).toBeGreaterThanOrEqual(790);
  expect((await response.text()).match(/<li /g)).toHaveLength(32);
});

test("held rows show placeholders until they are released", async ({ page, request }) => {
  const waiting = waitingRequests(page);
  await page.goto("/basic");
  await choose(page, "held");
  await page.locator("#list").evaluate((host) => (host.scrollTop = 52_000));
  const placeholders = page.locator("#rows > .placeholder");
  await expect(placeholders).not.toHaveCount(0);
  await expect.poll(async () => (await settings(request)).held).toBeGreaterThan(0);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  await expect(placeholders).not.toHaveCount(0);

  await page.getByRole("button", { name: "Release held rows" }).click();
  await expect(placeholders).toHaveCount(0);
  expect(await topIndex(page)).toBeGreaterThan(200);
  await expect(page.locator(`[id="${(await place(page))!.key}"] .subject`)).not.toBeEmpty();
  // Nothing asks for the same rows again, which the server would hold once more.
  await settle(page, waiting);
  expect(await settings(request)).toEqual({ rows: "held", held: 0 });

  await page.locator("#list").evaluate((host) => (host.scrollTop = 150_000));
  await expect.poll(async () => (await settings(request)).held).toBeGreaterThan(0);
  await expect(placeholders).not.toHaveCount(0);

  // The refresh that comes with a change of mode asks for rows too, and has them at once.
  await choose(page, "normal");
  await expect(placeholders).toHaveCount(0);
  await settle(page, waiting);
  expect(await settings(request)).toEqual({ rows: "normal", held: 0 });
});

for (const path of ["/frame", "/without-turbo"]) {
  test(`${path} releases held rows without a refresh`, async ({ page, request }) => {
    const waiting = waitingRequests(page);
    await page.goto(path);
    await expect(page.locator("#list")).toBeAttached();
    expect(await answerRows(request, "held")).toBe(204);
    await page.locator("#list").evaluate((host) => (host.scrollTop = 52_000));
    await expect(page.locator("#rows > .placeholder")).not.toHaveCount(0);
    await expect.poll(async () => (await settings(request)).held).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Release held rows" }).click();
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    await settle(page, waiting);
    expect(await settings(request)).toEqual({ rows: "held", held: 0 });
    expect(await topIndex(page)).toBeGreaterThan(200);
  });
}

test("rows that fail offer to try again", async ({ page, request }) => {
  await page.goto("/basic");
  const retry = page.getByRole("button", { name: "Retry" });
  await expect(retry).toBeHidden();
  await choose(page, "failing");
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect(status(page, "events").getByText(/^error at offset [1-9]\d*$/)).not.toHaveCount(0);
  await expect(retry).toBeVisible();

  // Still failing: the button stays.
  const failures = page.waitForResponse("**/rows?*");
  await retry.click();
  expect((await failures).status()).toBe(503);
  await expect(retry).toBeVisible();
  const placeholders = page.locator("#rows > .placeholder");
  await expect(placeholders).not.toHaveCount(0);

  // Not with the select on this page: that refreshes the list, which asks again by itself.
  expect(await answerRows(request, "normal")).toBe(204);
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(placeholders).toHaveCount(0);
  await expect(retry).toBeHidden();
  await expect(page.getByLabel("Rows answer")).toBeFocused();
});

test("a refresh asks again for rows that failed", async ({ page }) => {
  await page.goto("/basic");
  const retry = page.getByRole("button", { name: "Retry" });
  await choose(page, "failing");
  await page.locator("#list").evaluate((host) => (host.scrollTop = 50_000));
  await expect(retry).toBeVisible();
  await choose(page, "normal");
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  await expect(retry).toBeHidden();
});

test("reset answers held rows and goes back to normal", async ({ request }) => {
  const rows = await heldRows(request);
  expect(await change(request, "reset")).toBe(204);
  const response = await rows.response;
  expect(response.status()).toBe(200);
  expect((await response.text()).match(/<li /g)).toHaveLength(32);
  expect(await settings(request)).toEqual({ rows: "normal", held: 0 });
});

test("a change of mode answers held rows", async ({ request }) => {
  const rows = await heldRows(request);
  expect(await answerRows(request, "normal")).toBe(204);
  expect((await rows.response).status()).toBe(200);
  expect(await settings(request)).toEqual({ rows: "normal", held: 0 });
});

/** A request for a change, with headers of its own, that does not follow a redirect. */
function postFrom(
  request: APIRequestContext,
  path: string,
  headers: Record<string, string>,
): Promise<APIResponse> {
  const form = { rows: "slow" };
  return request.post(path, { headers, form, maxRedirects: 0 });
}

const CHANGING = ["/mailbox/reset", "/mailbox/shuffle", "/settings", "/settings/release"];

/**
 * Where fifty messages are, with the count and the version of the order: another after any
 * change of it. A lookup is answered also while pages of rows are held.
 */
async function whereabouts(request: APIRequestContext): Promise<string> {
  const ids = Array.from({ length: 50 }, (_, i) => `msg_${i * 200 + 1}`).join("%20");
  const response = await request.get(`/rows?list=mailbox&locate=${ids}`);
  expect(response.status()).toBe(200);
  return response.text();
}

for (const path of CHANGING) {
  test(`${path} refuses a page of another site`, async ({ request }) => {
    const rows = await heldRows(request);
    const before = await whereabouts(request);
    expect(before).toContain('<data value="msg_9801" data-index="9800">');
    const foreign: Record<string, string>[] = [
      { origin: "http://evil.example" },
      { origin: "null" },
      { origin: "https://127.0.0.1:4610" },
      { origin: "http://127.0.0.1:4600" },
      { origin: "http://localhost:4610" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      // A name that the other site has pointed at this machine.
      { host: "evil.example:4610", origin: "http://evil.example:4610" },
    ];
    for (const headers of foreign) {
      const name = JSON.stringify(headers);
      expect((await postFrom(request, path, headers)).status(), name).toBe(403);
      expect(await whereabouts(request), name).toBe(before);
      expect(await settings(request), name).toEqual({ rows: "held", held: 1 });
    }
    expect(await answerRows(request, "normal")).toBe(204);
    await rows.response;

    const own: Record<string, string>[] = [
      {},
      { origin },
      { host: "localhost:4610", origin: "http://localhost:4610" },
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
    ];
    for (const headers of own) {
      const response = await postFrom(request, path, headers);
      expect(response.status(), JSON.stringify(headers)).toBe(303);
    }
  });
}

test("a held request whose reader has gone is forgotten", async ({ page, request }) => {
  await page.goto("/");
  expect(await answerRows(request, "held")).toBe(204);
  const reader = await page.evaluateHandle(() => {
    const reader = new AbortController();
    fetch("/rows?list=mailbox&offset=320&limit=32", { signal: reader.signal }).catch(() => {});
    return reader;
  });
  await expect.poll(async () => (await settings(request)).held).toBe(1);
  await reader.evaluate((reader) => reader.abort());
  await expect.poll(async () => (await settings(request)).held).toBe(0);
});

test("announce position is on only when asked for, and survives a change", async ({ page }) => {
  await page.goto("/live");
  const list = page.locator("#list");
  await expect(list).not.toHaveAttribute("announce-position");
  await expect(page.locator("#rows > [aria-setsize]")).toHaveCount(0);
  await page.getByRole("link", { name: "Announce position" }).click();
  await expect(page).toHaveURL("/live?announce=1");
  await expect(list).toHaveAttribute("announce-position");
  await expect(page.locator('#rows > [aria-setsize="10000"]')).not.toHaveCount(0);

  expect(await renderAfter(page, () => page.getByRole("button", { name: "Shuffle" }).click())).toBe(
    "morph",
  );
  await expect(page).toHaveURL("/live?announce=1");
  await expect(list).toHaveAttribute("announce-position");
  await expect(page.locator('#rows > [aria-setsize="10000"]')).not.toHaveCount(0);
});

test("the frame passes announce position on to its list", async ({ page }) => {
  await page.goto("/frame?announce=1");
  const frame = page.locator("turbo-frame#mailbox");
  const list = frame.locator("#list");
  const announced = page.locator('#rows > [aria-setsize="10000"]');
  await expect(frame).toHaveAttribute("src", /\/frame\/list\?announce=1$/);
  await expect(list).toHaveAttribute("announce-position");
  await expect(announced).not.toHaveCount(0);
  const version = (await list.getAttribute("version"))!;

  await page.getByRole("button", { name: "Shuffle" }).click();
  await expect(list).not.toHaveAttribute("version", version);
  await expect(list).toHaveAttribute("announce-position");
  await expect(announced).not.toHaveCount(0);

  await page.goto("/frame");
  await expect(list).toBeAttached();
  await expect(list).not.toHaveAttribute("announce-position");
});

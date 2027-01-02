import { expect, test, type Page as BrowserPage } from "@playwright/test";
import type { HttpPageSource, Page, TurboVirtualListElement } from "../../src/index.ts";
import { openList, showRow } from "./helpers.ts";

const row = (n: number, inside = "") => `<li id="row-${n}">row ${n}${inside}</li>`;

/** Rows 441 and 442 in a component as the server renders it at first. */
const component = (attributes: string, rows = row(441) + "\n" + row(442)) =>
  `<turbo-virtual-list ${attributes} src="/rows" page-size="20">
     <ol id="rows" class="messages" data-turbo-virtual-list>
       ${rows}
     </ol>
     <template data-turbo-virtual-placeholder><li class="loading" id="row-9"></li></template>
   </turbo-virtual-list>`;

/** The same rows with nothing around them but what a page needs. */
const wrapper = (attributes: string, rows = row(441) + row(442)) =>
  `<turbo-virtual-list ${attributes}><template data-turbo-virtual-list>
     <!-- two rows -->
     ${rows}
   </template></turbo-virtual-list>`;

const META = 'count="10003" offset="440" version="v7"';

interface Answer {
  page?: Page;
  error?: string;
  /** The URL that was requested. */
  url: string;
  headers: Record<string, string>;
}

/**
 * Has an `HttpPageSource` of the page's own build load the page at `offset` from `src`,
 * which answers `body`.
 */
async function load(
  page: BrowserPage,
  body: string,
  {
    offset = 440,
    hostId,
    src = "/contract",
    status = 200,
    headers = {},
  }: {
    offset?: number;
    hostId?: string;
    src?: string;
    status?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer> {
  let url = "";
  let sent: Record<string, string> = {};
  await page.unroute("**/contract*");
  await page.route("**/contract*", async (route) => {
    url = route.request().url();
    sent = route.request().headers();
    await route.fulfill({ status, contentType: "text/html", headers, body });
  });
  const answer = await page.evaluate(
    async ([src, offset, hostId]) => {
      // A variable, as the module is the page's, and not one that the compiler can find.
      const bundle: string = "/turbo-virtual.js";
      const { HttpPageSource: Source } = (await import(bundle)) as {
        HttpPageSource: typeof HttpPageSource;
      };
      const input = new URL(src, location.href);
      const before = input.href;
      const source = new Source(input);
      try {
        const signal = new AbortController().signal;
        const page = await source.load({ offset, limit: 20, signal, ...(hostId && { hostId }) });
        if (input.href !== before) throw new Error("the URL that was passed has changed");
        return { page };
      } catch (error) {
        return { error: String(error) };
      }
    },
    [src, offset, hostId ?? null] as const,
  );
  return { ...answer, url, headers: sent };
}

test.beforeEach(async ({ page }) => {
  await openList(page, { n: 20, turbo: false });
});

test.describe("extract only the selected outer host", () => {
  const forms = {
    "a full document": `<!doctype html><html><head><title>t</title></head><body><h1>Sent</h1>${component(
      `id="list" ${META}`,
    )}<footer>f</footer></body></html>`,
    "an unnamed component": component(META),
    "a template": wrapper(META),
  };
  for (const [name, body] of Object.entries(forms)) {
    test(name, async ({ page }) => {
      const { page: loaded, error } = await load(page, body, { hostId: "list" });
      expect(error).toBeUndefined();
      expect(loaded!.offset).toBe(440);
      expect(loaded!.count).toBe(10003);
      expect(loaded!.version).toBe("v7");
      expect(loaded!.rows.map((loadedRow) => loadedRow.key)).toEqual(["row-441", "row-442"]);
      expect(loaded!.rows[0]?.key).toBe("row-441");
      expect(loaded!.rows[0]!.html).toContain('<li id="row-441">');
    });
  }

  test("a list nested in a row gives no rows", async ({ page }) => {
    const nested = wrapper('count="2" offset="0" version="n1"', row(1) + row(2));
    const { page: loaded } = await load(page, wrapper(META, row(441, nested) + row(442)));
    expect(loaded!.rows.map((loadedRow) => loadedRow.key)).toEqual(["row-441", "row-442"]);
    expect(loaded!.count).toBe(10003);
  });

  test("of two hosts the one with the id of the list that asks", async ({ page }) => {
    const other = component('id="other" count="5" offset="440" version="o1"', row(1));
    const body = other + component(`id="list" ${META}`);
    const { page: loaded } = await load(page, body, { hostId: "list" });
    expect(loaded!.rows[0]?.key).toBe("row-441");
    expect(loaded!.count).toBe(10003);

    expect((await load(page, body)).error).toContain("TypeError");
    expect((await load(page, body, { hostId: "third" })).error).toContain("TypeError");
    expect((await load(page, wrapper(META) + wrapper(META))).error).toContain("TypeError");
  });

  test("a host with another id is not the list's, as after a redirect", async ({ page }) => {
    const body = component(`id="inbox" ${META}`);
    expect((await load(page, body, { hostId: "list" })).error).toContain("TypeError");
    expect((await load(page, body)).error).toContain("TypeError");
  });

  test("nothing in the response reaches the document", async ({ page }) => {
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<p id="target">untouched</p>');
      (window as unknown as { connected: number }).connected = 0;
      const prototype = customElements.get("turbo-virtual-list")!.prototype as {
        connectedCallback(): void;
      };
      const original = Object.getOwnPropertyDescriptor(prototype, "connectedCallback")!;
      Object.defineProperty(prototype, "connectedCallback", {
        ...original,
        value(this: HTMLElement) {
          (window as unknown as { connected: number }).connected++;
          (original.value as (this: HTMLElement) => void).call(this);
        },
      });
    });
    const stream = `<turbo-stream action="remove" target="target"></turbo-stream>`;
    const { page: loaded } = await load(page, stream + component(META) + stream);
    expect(loaded!.rows).toHaveLength(2);
    await expect(page.locator("#target")).toHaveText("untouched");
    expect(await page.evaluate(() => (window as unknown as { connected: number }).connected)).toBe(
      0,
    );
    expect(await page.locator("turbo-virtual-list").count()).toBe(1);

    const inRow = wrapper(META, row(441, stream) + row(442));
    expect((await load(page, inRow)).error).toContain("TypeError");
    const asRow = wrapper(
      META,
      `<turbo-stream id="row-441" action="remove" target="target"></turbo-stream>`,
    );
    expect((await load(page, asRow)).error).toContain("TypeError");
    await expect(page.locator("#target")).toHaveText("untouched");
  });
});

test.describe("what a page may not be", () => {
  const rejected: Record<string, string> = {
    "bare rows": row(441) + row(442),
    "no list in the host": `<turbo-virtual-list ${META}>${row(441)}</turbo-virtual-list>`,
    "two lists in the host": `<turbo-virtual-list ${META}><template data-turbo-virtual-list>${row(441)}</template><ol data-turbo-virtual-list></ol></turbo-virtual-list>`,
    "a list only in a nested host": `<turbo-virtual-list ${META}><div>${wrapper(META)}</div></turbo-virtual-list>`,
    "a template that is list and placeholder": `<turbo-virtual-list ${META}><template data-turbo-virtual-list data-turbo-virtual-placeholder>${row(441)}</template></turbo-virtual-list>`,
    "a template that is list and lookup": `<turbo-virtual-list ${META}><template data-turbo-virtual-list data-turbo-virtual-locate>${row(441)}</template></turbo-virtual-list>`,
    "a row without an id": wrapper(META, row(441) + "<li>no id</li>"),
    "a row with a blank id": wrapper(META, `<li id=" ">blank</li>`),
    "a row with a space in its id": wrapper(META, `<li id="row 441">space</li>`),
    "a placeholder for a row": wrapper(
      META,
      `<li id="row-441" data-turbo-virtual-placeholder></li>`,
    ),
    "text between rows": wrapper(META, row(441) + "stray" + row(442)),
    "no count": wrapper('offset="440" version="v7"'),
    "no offset": wrapper('count="10003" version="v7"'),
    "no version": wrapper('count="10003" offset="440"'),
    "an empty version": wrapper('count="10003" offset="440" version=""'),
    "a count with an exponent": wrapper('count="1e5" offset="440" version="v7"'),
    "a negative offset": wrapper('count="10003" offset="-440" version="v7"'),
    "another offset than was asked for": wrapper('count="10003" offset="460" version="v7"'),
  };
  for (const [name, body] of Object.entries(rejected)) {
    test(name, async ({ page }) => {
      const { page: loaded, error } = await load(page, body);
      expect(loaded).toBeUndefined();
      expect(error).toContain("TypeError");
    });
  }

  test("bare rows with the old version header", async ({ page }) => {
    const headers = { "X-Turbo-Virtual-Version": "v7" };
    expect((await load(page, row(441), { headers })).error).toContain("TypeError");
  });

  test("an answer without content, or a failure", async ({ page }) => {
    expect((await load(page, "", { status: 204 })).error).toBeDefined();
    expect((await load(page, wrapper(META), { status: 500 })).error).toContain("500");
  });
});

test("the last page is short, and a page beyond the end is empty", async ({ page }) => {
  const tail = wrapper(
    'count="10003" offset="10000" version="v7"',
    row(10001) + row(10002) + row(10003),
  );
  const last = await load(page, tail, { offset: 10000 });
  expect(last.page!.rows.map((loadedRow) => loadedRow.key)).toEqual([
    "row-10001",
    "row-10002",
    "row-10003",
  ]);

  const beyond = await load(page, wrapper('count="3" offset="440" version="v8"', ""));
  expect(beyond.page).toEqual({ rows: [], count: 3, offset: 440, version: "v8" });
  const emptyList = `<turbo-virtual-list count="3" offset="440" version="v8"><ol data-turbo-virtual-list></ol></turbo-virtual-list>`;
  expect((await load(page, emptyList)).page!.rows).toEqual([]);
});

test("rows of a table come whole out of a template", async ({ page }) => {
  const body = wrapper(
    'count="2" offset="0" version="r3"',
    `<tr id="record_7"><td>Seven</td></tr><tr id="record_9"><td>Nine</td></tr>`,
  );
  const { page: loaded } = await load(page, body, { offset: 0 });
  expect(loaded!.rows).toEqual([
    { key: "record_7", html: '<tr id="record_7"><td>Seven</td></tr>' },
    { key: "record_9", html: '<tr id="record_9"><td>Nine</td></tr>' },
  ]);
});

test("the request has one offset and one limit, and the filters of the URL", async ({ page }) => {
  const src = "/contract?tag=a&offset=7&tag=b&limit=9&locate=x&offset=8&q=a%2Bb";
  const { url, headers, error } = await load(page, wrapper(META), { src });
  expect(error).toBeUndefined();
  const { searchParams } = new URL(url);
  expect(searchParams.getAll("offset")).toEqual(["440"]);
  expect(searchParams.getAll("limit")).toEqual(["20"]);
  expect(searchParams.has("locate")).toBe(false);
  expect(searchParams.getAll("tag")).toEqual(["a", "b"]);
  expect(searchParams.get("q")).toBe("a+b");
  expect(searchParams.has("hostId")).toBe(false);
  expect(url).not.toContain("list");
  expect(headers["accept"]).toBe("text/html");
});

/** What a source can get wrong in the page at offset 480, by name. */
const FAULTS = [
  "no count",
  "a count as text",
  "no version",
  "a null version",
  "an empty version",
  "no offset",
  "another offset than was asked for",
  "rows that are no array",
  "a second element after the row",
  "text beside the row",
  "a key that the row does not have",
  "a row marked as a placeholder",
  "a stream in a row",
] as const;
type Fault = (typeof FAULTS)[number] | "space and a comment around the row" | null;

declare global {
  interface Window {
    contractFault: Fault;
    /** Loads of the page at offset 480 by the custom source. */
    contractLoads: number;
    contractSeen: Array<{ type: string; offset?: number; error?: string }>;
  }
}

/** Has the list load from a source of the application's, which gets the page at 480 wrong as `window.contractFault` says. */
async function useCustomSource(page: BrowserPage, fault: Fault): Promise<void> {
  await page.locator("#list").evaluate((host: TurboVirtualListElement, fault) => {
    window.contractFault = fault;
    window.contractLoads = 0;
    window.contractSeen = [];
    host.addEventListener("turbo-virtual:error", ({ detail }) => {
      const error = detail.error instanceof Error ? detail.error.name : String(detail.error);
      window.contractSeen.push({ type: "error", offset: detail.offset, error });
    });
    host.addEventListener("turbo-virtual:stale", () => window.contractSeen.push({ type: "stale" }));
    const server = host.source!;
    host.source = {
      async load(request) {
        const real = await server.load(request);
        if (request.offset !== 480) return real;
        window.contractLoads++;
        const [first, ...rest] = real.rows;
        const changed = (html: string, key = first!.key) => [{ key, html }, ...rest];
        const broken: Record<string, unknown> = { ...real };
        switch (window.contractFault) {
          case null:
            return real;
          case "space and a comment around the row":
            return { ...real, rows: changed(`\n  <!-- a row -->\n  ${first!.html}\n`) };
          case "no count":
            delete broken.count;
            break;
          case "a count as text":
            broken.count = String(real.count);
            break;
          case "no version":
            delete broken.version;
            break;
          case "a null version":
            broken.version = null;
            break;
          case "an empty version":
            broken.version = "";
            break;
          case "no offset":
            delete broken.offset;
            break;
          case "another offset than was asked for":
            broken.offset = request.offset + request.limit;
            break;
          case "rows that are no array":
            broken.rows = { length: real.rows.length };
            break;
          case "a second element after the row":
            broken.rows = changed(`${first!.html}<li id="extra">another</li>`);
            break;
          case "text beside the row":
            broken.rows = changed(`loose ${first!.html}`);
            break;
          case "a key that the row does not have":
            broken.rows = changed(first!.html, "row-none");
            break;
          case "a row marked as a placeholder":
            broken.rows = changed(
              first!.html.replace("<li ", "<li data-turbo-virtual-placeholder "),
            );
            break;
          case "a stream in a row":
            broken.rows = changed(
              first!.html.replace(
                "</li>",
                '<turbo-stream action="remove" target="list"></turbo-stream></li>',
              ),
            );
            break;
        }
        return broken as unknown as Page;
      },
    };
  }, fault);
}

/** Scrolls so that whatever stands at index 500 is at the top. */
async function lookAt500(page: BrowserPage): Promise<void> {
  await showRow(page, 501);
  await expect(page.locator('#rows > [data-index="500"]')).toHaveCount(1);
}

async function renderAgain(page: BrowserPage): Promise<void> {
  for (const by of [3, -3, 2, -2]) {
    await page.locator("#list").evaluate(
      (host, by) =>
        new Promise<void>((resolve) => {
          host.addEventListener("scroll", () => requestAnimationFrame(() => resolve()), {
            once: true,
          });
          host.scrollTop += by;
        }),
      by,
    );
  }
}

test.describe("a custom source obeys the same page contract", () => {
  test("a page as it should be is shown, with space and a comment around a row too", async ({
    page,
  }) => {
    await openList(page);
    await useCustomSource(page, "space and a comment around the row");
    await lookAt500(page);
    await expect(page.locator("#row-501")).toHaveAttribute("data-index", "500");
    // The row that had the space around it.
    await showRow(page, 481);
    await expect(page.locator("#row-481 .t")).toHaveText("cards row-481 rev 0");
    await expect(page.locator("#row-481")).toHaveAttribute("data-index", "480");
    await renderAgain(page);
    expect(await page.evaluate(() => [window.contractLoads, window.contractSeen])).toEqual([1, []]);
  });

  for (const fault of FAULTS) {
    test(`a page is refused whole, once, until a retry: ${fault}`, async ({ page }) => {
      await openList(page);
      await useCustomSource(page, fault);
      await lookAt500(page);
      await expect.poll(() => page.evaluate(() => window.contractSeen.length)).toBe(1);
      await renderAgain(page);

      expect(await page.evaluate(() => [window.contractLoads, window.contractSeen])).toEqual([
        1,
        [{ type: "error", offset: 480, error: "TypeError" }],
      ]);
      // Nothing of it was believed: no row, and no position of one.
      await expect(page.locator('#rows > [data-index="500"]')).toHaveAttribute(
        "data-turbo-virtual-placeholder",
        "",
      );
      for (const id of ["row-481", "row-501", "row-none", "extra"]) {
        await expect(page.locator(`[id="${id}"]`)).toHaveCount(0);
      }
      await expect(page.locator("#list")).toBeAttached();
      expect(
        await page.locator("#list").evaluate((host: TurboVirtualListElement) => host.stale),
      ).toBe(false);

      await page.locator("#list").evaluate((host: TurboVirtualListElement) => {
        window.contractFault = null;
        host.retry();
      });
      await expect(page.locator("#row-501")).toHaveAttribute("data-index", "500");
      expect(await page.evaluate(() => [window.contractLoads, window.contractSeen.length])).toEqual(
        [2, 1],
      );
    });
  }

  test("the element's own source refuses such a page the same way", async ({ page }) => {
    await openList(page);
    let answers = 0;
    await page.route(/\/rows\?.*offset=480\b/, async (route) => {
      answers++;
      const response = await route.fetch();
      const body = (await response.text()).replace('<li id="row-481"', 'loose <li id="row-481"');
      await route.fulfill({ response, body });
    });
    await page.evaluate(() => {
      window.contractSeen = [];
      const host = document.getElementById("list")!;
      host.addEventListener("turbo-virtual:error", ({ detail }) => {
        const error = detail.error instanceof Error ? detail.error.name : String(detail.error);
        window.contractSeen.push({ type: "error", offset: detail.offset, error });
      });
      host.addEventListener("turbo-virtual:stale", () =>
        window.contractSeen.push({ type: "stale" }),
      );
    });
    await lookAt500(page);
    await expect.poll(() => page.evaluate(() => window.contractSeen.length)).toBe(1);
    await renderAgain(page);
    expect(await page.evaluate(() => window.contractSeen)).toEqual([
      { type: "error", offset: 480, error: "TypeError" },
    ]);
    expect(answers).toBe(1);
    await expect(page.locator("#row-501")).toHaveCount(0);

    await page.unroute(/\/rows\?.*offset=480\b/);
    await page.locator("#list").evaluate((host: TurboVirtualListElement) => host.retry());
    await expect(page.locator("#row-501")).toHaveAttribute("data-index", "500");
  });
});

test("a page that the browser has kept is checked with the server each time it is asked for", async ({
  page,
  browserName,
}) => {
  const fixture = await openList(page, { n: 2000, pageSize: 20, heightProfile: "uniform" });
  const { admin, list, row } = fixture;
  // Kept for an hour from here on, each with a validator of its content.
  await admin("cacheable");
  const urls = new Map<string, string>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/rows") urls.set(url.searchParams.get("offset") ?? "", request.url());
  });
  await list.evaluate((host) => {
    host.scrollTop = 500 * 88;
  });
  await expect(row("row-505").locator(".t")).toHaveText("cards row-505 rev 0");
  await list.evaluate((host) => {
    host.scrollTop = 1000 * 88;
  });
  await expect(row("row-1005").locator(".t")).toHaveText("cards row-1005 rev 0");

  // Neither changes the order, so nothing but the server can tell.
  await admin("bump", { id: "row-505" });
  await admin("bump", { id: "row-1005" });
  // Playwright's WebKit keeps no page for `fetch`, with or without the cache mode: there
  // the server is asked either way, and only that it is asked can be shown.
  const keeps = browserName !== "webkit";
  for (const [offset, id] of [
    ["500", "row-505"],
    ["1000", "row-1005"],
  ] as const) {
    // What a request that does not ask the server gets: the page from before the edit.
    const body = await page.evaluate(async (url) => (await fetch(url)).text(), urls.get(offset)!);
    expect(body.includes(`cards ${id} rev 0`), `offset ${offset} is kept`).toBe(keeps);
  }
  const before = (await admin("state")).kept;

  expect(
    await list.evaluate(async (host: TurboVirtualListElement) => (await host.refresh()).status),
  ).toBe("committed");
  await expect(row("row-1005").locator(".t")).toHaveText("cards row-1005 rev 1");
  await list.evaluate((host) => {
    host.scrollTop = 500 * 88;
  });
  await expect(row("row-505").locator(".t")).toHaveText("cards row-505 rev 1");
  const after = (await admin("state")).kept;
  for (const offset of ["500", "1000"]) {
    // Each was asked of the server again, with what the browser had kept of it.
    expect(after[offset]!.asked, `offset ${offset} asked`).toBeGreaterThan(before[offset]!.asked);
    if (!keeps) continue;
    expect(after[offset]!.conditional, `offset ${offset} checked`).toBeGreaterThan(
      before[offset]!.conditional,
    );
  }
});

import { expect, test, type Page as BrowserPage, type Route } from "@playwright/test";
import type { HttpPageSource, Locations } from "../../src/index.ts";
import { openList } from "./helpers.ts";

const hit = (key: string, index: number) => `<data value="${key}" data-index="${index}"></data>`;
const miss = (key: string) => `<data value="${key}" data-missing></data>`;
const META = 'count="10003" version="v7"';
const answer = (entries: string, attributes = META) =>
  `<turbo-virtual-list ${attributes}><template data-turbo-virtual-locate>
     <!-- where they are -->
     ${entries}
   </template></turbo-virtual-list>`;

/** Answers nothing, until the test is over. */
const HOLD = Symbol("hold");

/** The index that the fixture gives a key: the number it ends in. */
const indexOf = (key: string) => Number(/\d+$/.exec(key)?.[0] ?? 0);
const hits = (keys: string[]) => keys.map((key) => hit(key, indexOf(key))).join("");

interface Asked {
  url: URL;
  /** The keys of the request, as the server reads them. */
  keys: string[];
  accept: string | undefined;
}

interface Outcome {
  locations?: Locations;
  error?: { name: string; message: string; reason?: unknown; isMarked: boolean };
  /** Whether the source has a `locate` to call at all. */
  canLocate: boolean;
  /** The URL that was given as `src`, after everything. */
  srcAfter: string;
}

interface Setup {
  src?: string;
  /** The `locate` option: absent, null, "" or a URL. With `asUrl`, as a `URL` object. */
  locate?: string | null;
  asUrl?: boolean;
  /** No options object at all. */
  bare?: boolean;
  keys: string[];
  hostId?: string;
  /** Loads a page first and afterwards, around the lookup. */
  withLoads?: boolean;
  /** Aborts once this many requests are under way. */
  abortAfter?: number;
}

/** Looks `keys` up with an `HttpPageSource`, against answers that `respond` makes. */
async function locate(
  page: BrowserPage,
  setup: Setup,
  respond: (
    asked: Asked,
    nth: number,
  ) => string | { status: number; body?: string } | typeof HOLD = (asked) =>
    answer(hits(asked.keys)),
): Promise<Outcome & { requests: Asked[]; aborted: number }> {
  const requests: Asked[] = [];
  let aborted = 0;
  const held: Route[] = [];
  await page.unroute("**/contract*");
  await page.route("**/contract*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("offset")) {
      const offset = url.searchParams.get("offset");
      const body = `<turbo-virtual-list ${META} offset="${offset}"><template data-turbo-virtual-list><li id="row-1">a row</li></template></turbo-virtual-list>`;
      await route.fulfill({ status: 200, contentType: "text/html", body });
      return;
    }
    const asked: Asked = {
      url,
      keys: (url.searchParams.get("locate") ?? "").split(" "),
      accept: route.request().headers().accept,
    };
    requests.push(asked);
    const made = respond(asked, requests.length);
    if (made === HOLD) {
      held.push(route);
      return;
    }
    const { status, body = "" } = typeof made === "string" ? { status: 200, body: made } : made;
    await route.fulfill({ status, contentType: "text/html", body });
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("/contract")) aborted++;
  });
  const outcome = await page.evaluate(async (setup) => {
    // A variable, as the module is the page's, and not one that the compiler can find.
    const bundle: string = "/turbo-virtual.js";
    const { HttpPageSource: Source } = (await import(bundle)) as {
      HttpPageSource: typeof HttpPageSource;
    };
    const src = new URL(setup.src ?? "/contract?folder=sent", location.href);
    const before = src.href;
    const option =
      setup.asUrl && typeof setup.locate === "string"
        ? new URL(setup.locate, location.href)
        : setup.locate;
    const source = setup.bare
      ? new Source(src)
      : new Source(src, setup.locate === undefined ? {} : { locate: option });
    const controller = new AbortController();
    const result: Outcome = {
      canLocate: typeof source.locate === "function",
      srcAfter: src.href === before ? "unchanged" : src.href,
    };
    if (!source.locate) return result;
    const request = {
      keys: setup.keys,
      signal: controller.signal,
      ...(setup.hostId && { hostId: setup.hostId }),
    };
    const page = { offset: 440, limit: 20, signal: controller.signal };
    try {
      if (setup.withLoads) await source.load(page);
      const pending = source.locate(request);
      if (setup.abortAfter) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        controller.abort();
      }
      result.locations = await pending;
      if (setup.withLoads) await source.load(page);
    } catch (error) {
      const marker = Symbol.for("turbo-virtual.inconsistent-lookup");
      const thrown = error as Error & { reason?: unknown; [marker]?: unknown };
      result.error = {
        name: thrown.name,
        message: thrown.message,
        reason: thrown.reason,
        isMarked: thrown[marker] === true,
      };
    }
    result.srcAfter = src.href === before ? "unchanged" : src.href;
    return result;
  }, setup);
  for (const route of held) await route.abort().catch(() => {});
  return { ...outcome, requests, aborted };
}

test.beforeEach(async ({ page }) => {
  await openList(page);
});

test.describe("the fixture's lists", () => {
  const read = (page: BrowserPage, id: string) => page.locator(`#${id}`).getAttribute("locate");

  test("cannot look rows up unless they are told to", async ({ page }) => {
    await openList(page, { twin: true, scroller: "shared" });
    expect(await read(page, "list")).toBeNull();
    expect(await read(page, "list-2")).toBeNull();
  });

  for (const mode of ["page", "frame"] as const) {
    test(`can ask where their pages come from, or somewhere else, and stay so through a refresh (${mode})`, async ({
      page,
    }) => {
      const bare = await openList(page, { locate: true, mode, twin: mode === "page" });
      expect(await read(page, "list")).toBe("");
      // eslint-disable-next-line playwright/no-conditional-in-test -- a frame holds one list.
      if (mode === "page") expect(await read(page, "list-2")).toBe("");
      await bare.refresh();
      expect(await read(page, "list")).toBe("");

      const dedicated = await openList(page, { locate: "dedicated", mode });
      const where = await read(page, "list");
      expect(where).toMatch(/^\/locate\?s=[^&]+&kind=cards/);
      await dedicated.refresh();
      expect(await read(page, "list")).toBe(where);
    });
  }

  test("answer a lookup from either place, with a hit, a miss and the list's own order", async ({
    page,
  }) => {
    const { admin } = await openList(page, { locate: "dedicated" });
    const { version, count } = await admin("state");
    for (const attribute of ["src", "locate"]) {
      const found = await page.evaluate(async (attribute) => {
        const bundle: string = "/turbo-virtual.js";
        const { HttpPageSource: Source } = (await import(bundle)) as {
          HttpPageSource: typeof HttpPageSource;
        };
        const host = document.getElementById("list")!;
        const where = host.getAttribute(attribute)!;
        const source = new Source(host.getAttribute("src")!, {
          locate: attribute === "src" ? "" : where,
        });
        const signal = new AbortController().signal;
        return source.locate!({
          keys: ["row-900", "no-such-row", "row-1"],
          signal,
          hostId: "list",
        });
      }, attribute);
      expect(found).toEqual({
        count,
        version,
        positions: [
          { key: "row-900", index: 899 },
          { key: "no-such-row", missing: true },
          { key: "row-1", index: 0 },
        ],
      });
    }
    expect((await admin("state")).lookups).toBe(2);
  });
});

test.describe("whether an HttpPageSource can look rows up", () => {
  test("not with a URL alone, nor with empty options, nor with null", async ({ page }) => {
    for (const setup of [{ bare: true }, {}, { locate: null }]) {
      const { canLocate, requests } = await locate(page, { ...setup, keys: ["row-1"] });
      expect(canLocate).toBe(false);
      expect(requests).toEqual([]);
    }
  });

  test("an empty string looks up where the pages come from, with its filters", async ({ page }) => {
    const { locations, requests, srcAfter } = await locate(
      page,
      {
        src: "/contract?folder=sent&tag=a&offset=3&limit=9&tag=b&locate=old&offset=4&locate=older",
        locate: "",
        keys: ["a+b", "é"],
        withLoads: true,
      },
      () => answer(hit("a+b", 3) + hit("é", 8)),
    );
    expect(requests).toHaveLength(1);
    const { url, accept } = requests[0]!;
    expect(url.pathname).toBe("/contract");
    expect(url.searchParams.get("locate")).toBe("a+b é");
    expect(url.searchParams.getAll("locate")).toHaveLength(1);
    // A plus between the keys is a space, and the plus in a key is written out.
    expect(url.search).toContain("locate=a%2Bb+%C3%A9");
    expect(url.searchParams.has("offset")).toBe(false);
    expect(url.searchParams.has("limit")).toBe(false);
    expect(url.searchParams.get("folder")).toBe("sent");
    expect(url.searchParams.getAll("tag")).toEqual(["a", "b"]);
    expect(accept).toBe("text/html");
    expect(srcAfter).toBe("unchanged");
    expect(locations).toEqual({
      count: 10_003,
      version: "v7",
      positions: [
        { key: "a+b", index: 3 },
        { key: "é", index: 8 },
      ],
    });
  });

  test("a URL of its own is asked with its own filters, and not those of the pages", async ({
    page,
  }) => {
    for (const asUrl of [false, true]) {
      const { requests, locations } = await locate(
        page,
        {
          src: "/contract?folder=sent",
          locate: "contract-locate?scope=mine&scope=team&locate=old&offset=1&limit=2",
          asUrl,
          keys: ["row-7", "row-9"],
          withLoads: true,
        },
        () => answer(hit("row-9", 9) + miss("row-7")),
      );
      expect(requests).toHaveLength(1);
      const { url } = requests[0]!;
      expect(url.pathname).toBe("/contract-locate");
      expect(url.searchParams.getAll("scope")).toEqual(["mine", "team"]);
      expect(url.searchParams.has("folder")).toBe(false);
      expect(url.searchParams.getAll("locate")).toEqual(["row-7 row-9"]);
      expect(url.searchParams.has("offset")).toBe(false);
      expect(url.searchParams.has("limit")).toBe(false);
      expect(locations!.positions).toEqual([
        { key: "row-9", index: 9 },
        { key: "row-7", missing: true },
      ]);
    }
  });
});

test.describe("what a lookup may answer", () => {
  test("hits and misses in any order, in a document or alone", async ({ page }) => {
    const body = `<!doctype html><html><body><main>${answer(
      miss("row-611") + hit("row-107", 10_002) + hit("row-905", 0),
      `id="list" ${META}`,
    )}</main></body></html>`;
    const { locations } = await locate(
      page,
      { locate: "", keys: ["row-905", "row-107", "row-611"], hostId: "list" },
      () => body,
    );
    expect(locations).toEqual({
      count: 10_003,
      version: "v7",
      positions: [
        { key: "row-611", missing: true },
        { key: "row-107", index: 10_002 },
        { key: "row-905", index: 0 },
      ],
    });
  });

  test("only the entries of the lookup tell where a row is", async ({ page }) => {
    // The list rendered again around the lookup, with a row that says otherwise.
    const body = `<turbo-virtual-list ${META} offset="0">
       <ul data-turbo-virtual-list><li id="row-5" data-index="77">a row</li></ul>
       <template data-turbo-virtual-placeholder><li></li></template>
       <template data-turbo-virtual-locate>${hit("row-5", 4)}</template>
     </turbo-virtual-list>`;
    const found = await locate(page, { locate: "", keys: ["row-5"] }, () => body);
    expect(found.locations!.positions).toEqual([{ key: "row-5", index: 4 }]);

    // A row in the list does not stand in for an entry that is left out.
    const lacking = body.replace(hit("row-5", 4), "");
    const refused = await locate(page, { locate: "", keys: ["row-5"] }, () => lacking);
    expect(refused.error!.name).toBe("TypeError");
  });

  const malformed: Record<string, string> = {
    "no host": "<p>nothing here</p>",
    "no template": `<turbo-virtual-list ${META}></turbo-virtual-list>`,
    "two templates": `<turbo-virtual-list ${META}><template data-turbo-virtual-locate>${hit("row-1", 1)}</template><template data-turbo-virtual-locate>${hit("row-2", 2)}</template></turbo-virtual-list>`,
    "a template that is lookup and list": `<turbo-virtual-list ${META} offset="0"><template data-turbo-virtual-locate data-turbo-virtual-list>${hits(["row-1", "row-2"])}</template></turbo-virtual-list>`,
    "an element that is no template": `<turbo-virtual-list ${META}><div data-turbo-virtual-locate>${hits(["row-1", "row-2"])}</div></turbo-virtual-list>`,
    "a lookup only in a nested host": `<turbo-virtual-list ${META}><ul data-turbo-virtual-list><li id="x">${answer(hits(["row-1", "row-2"]))}</li></ul></turbo-virtual-list>`,
    "no count": answer(hits(["row-1", "row-2"]), 'version="v7"'),
    "no version": answer(hits(["row-1", "row-2"]), 'count="10003"'),
    "a count with an exponent": answer(hits(["row-1", "row-2"]), 'count="1e4" version="v7"'),
    "an entry that is hit and miss": answer(
      `<data value="row-1" data-index="1" data-missing></data>${hit("row-2", 2)}`,
    ),
    "an entry that is neither": answer(`<data value="row-1"></data>${hit("row-2", 2)}`),
    "an empty index": answer(`<data value="row-1" data-index=""></data>${hit("row-2", 2)}`),
    "an index with an exponent": answer(
      `<data value="row-1" data-index="1e1"></data>${hit("row-2", 2)}`,
    ),
    "a negative index": answer(`<data value="row-1" data-index="-1"></data>${hit("row-2", 2)}`),
    "an index at the count": answer(hit("row-1", 10_003) + hit("row-2", 2)),
    "an entry without a value": answer(`<data data-index="1"></data>${hit("row-2", 2)}`),
    "a row twice": answer(hit("row-1", 1) + hit("row-1", 1) + hit("row-2", 2)),
    "a row left out": answer(hit("row-1", 1)),
    "a row that was not asked for": answer(hits(["row-1", "row-2", "row-3"])),
    "another element among the entries": answer(`${hits(["row-1", "row-2"])}<li id="row-3"></li>`),
    "text among the entries": answer(`${hits(["row-1", "row-2"])} and more`),
    "an entry inside another": answer(`<div>${hit("row-1", 1)}</div>${hit("row-2", 2)}`),
  };
  for (const [name, body] of Object.entries(malformed)) {
    test(`not ${name}`, async ({ page }) => {
      const { error, locations } = await locate(
        page,
        { locate: "", keys: ["row-1", "row-2"] },
        () => body,
      );
      expect(locations).toBeUndefined();
      expect(error).toMatchObject({ name: "TypeError", isMarked: false });
    });
  }

  test("two rows at one index, which is for the list to refuse by the version it asked of", async ({
    page,
  }) => {
    const { error, locations } = await locate(page, { locate: "", keys: ["row-1", "row-2"] }, () =>
      answer(hit("row-1", 5) + hit("row-2", 5)),
    );
    // Each entry is well formed. That they cannot both be so makes the list stale, unless
    // the answer is of another version, which only the list can tell.
    expect(error).toBeUndefined();
    expect(locations!.positions).toEqual([
      { key: "row-1", index: 5 },
      { key: "row-2", index: 5 },
    ]);
  });

  test("not an answer without content, nor a failure", async ({ page }) => {
    const empty = await locate(page, { locate: "", keys: ["row-1"] }, () => ({ status: 204 }));
    expect(empty.error!.name).toBe("TypeError");
    const failed = await locate(page, { locate: "", keys: ["row-1"] }, () => ({
      status: 500,
      body: answer(hit("row-1", 1)),
    }));
    expect(failed.error!.name).toBe("Error");
    expect(failed.error!.isMarked).toBe(false);
  });

  test("nothing in the answer reaches the document", async ({ page }) => {
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<p id="target">untouched</p>');
    });
    const stream = `<turbo-stream action="remove" target="target"></turbo-stream>`;
    const { locations } = await locate(
      page,
      { locate: "", keys: ["row-1"] },
      () => stream + answer(hit("row-1", 1)) + stream,
    );
    expect(locations!.positions).toHaveLength(1);
    await expect(page.locator("#target")).toHaveText("untouched");
    await expect(page.locator("data")).toHaveCount(0);
  });
});

test.describe("a lookup of more keys than fit in one URL", () => {
  /** 400 keys of 40 characters: about 16 kB of them. */
  const many = Array.from({ length: 400 }, (_, n) => `message_${"x".repeat(28)}_${1000 + n}`);

  test("is split, with each key in one part, and answered as one", async ({ page }) => {
    const { locations, requests } = await locate(page, { locate: "", keys: many });
    expect(requests.length).toBeGreaterThan(3);
    for (const { url } of requests) {
      expect(url.href.length).toBeLessThanOrEqual(4096);
      expect(url.searchParams.getAll("locate")).toHaveLength(1);
      expect(url.searchParams.has("offset")).toBe(false);
      expect(url.searchParams.get("folder")).toBe("sent");
    }
    // As few parts as that allows: all but the last are nearly full.
    for (const { url } of requests.slice(0, -1)) expect(url.href.length).toBeGreaterThan(4096 - 45);
    expect(requests.flatMap((asked) => asked.keys)).toEqual(many);
    expect(locations!.count).toBe(10_003);
    expect(locations!.positions.map((position) => position.key).toSorted()).toEqual(
      many.toSorted(),
    );
  });

  test("a key too long for any URL is sent alone", async ({ page }) => {
    const long = `message_${"y".repeat(5000)}_7`;
    const { requests, locations } = await locate(page, {
      locate: "",
      keys: ["row-1", long, "row-2"],
    });
    expect(requests.map((asked) => asked.keys)).toEqual([["row-1"], [long], ["row-2"]]);
    expect(locations!.positions).toHaveLength(3);
  });

  test("fails whole when its last part fails, or is malformed", async ({ page }) => {
    for (const last of [{ status: 500 }, answer(hit("row-1", 1))]) {
      const parts = Math.ceil((many.join(" ").length + 1) / 4000);
      const { error, locations, requests } = await locate(
        page,
        { locate: "", keys: many },
        (asked, nth) =>
          nth >= parts - 1 && asked.keys.includes(many.at(-1)!) ? last : answer(hits(asked.keys)),
      );
      expect(requests.length).toBeGreaterThan(3);
      expect(locations).toBeUndefined();
      expect(error!.isMarked).toBe(false);
      expect(["Error", "TypeError"]).toContain(error!.name);
    }
  });

  const disagreements = {
    versions: ['count="10003" version="v8"', "version"],
    counts: ['count="10004" version="v7"', "rows"],
    "versions and counts": ['count="10004" version="v8"', "version"],
  } as const;
  for (const [about, [second, reason]] of Object.entries(disagreements)) {
    test(`is contradicted when its parts disagree about ${about}`, async ({ page }) => {
      const { error, locations } = await locate(page, { locate: "", keys: many }, (asked, nth) =>
        answer(hits(asked.keys), nth === 2 ? second : META),
      );
      expect(locations).toBeUndefined();
      expect(error).toMatchObject({ isMarked: true, reason });
    });
  }

  /** As `hits`, with the first row of them at the index that a row of the first part has. */
  const colliding = (keys: string[]) =>
    keys.map((key, at) => hit(key, at === 0 ? 1000 : indexOf(key))).join("");

  test("is contradicted when two parts have different rows at one index", async ({ page }) => {
    const { error, locations } = await locate(page, { locate: "", keys: many }, (asked, nth) =>
      answer(nth === 2 ? colliding(asked.keys) : hits(asked.keys)),
    );
    expect(locations).toBeUndefined();
    expect(error).toMatchObject({ isMarked: true, reason: "rows" });
  });

  test("is contradicted for its rows under any version that its parts agree on", async ({
    page,
  }) => {
    const other = 'count="10003" version="v8"';
    const { error, locations } = await locate(page, { locate: "", keys: many }, (asked, nth) =>
      answer(nth === 2 ? colliding(asked.keys) : hits(asked.keys), other),
    );
    // The source does not know which version the list has.
    expect(locations).toBeUndefined();
    expect(error).toMatchObject({ isMarked: true, reason: "rows" });
  });

  test("is contradicted for its versions before its rows", async ({ page }) => {
    const { error, locations } = await locate(page, { locate: "", keys: many }, (asked, nth) =>
      nth === 2
        ? answer(colliding(asked.keys), 'count="10003" version="v8"')
        : answer(hits(asked.keys)),
    );
    expect(locations).toBeUndefined();
    expect(error).toMatchObject({ isMarked: true, reason: "version" });
  });

  test("may miss rows in more than one part", async ({ page }) => {
    const { error, locations } = await locate(page, { locate: "", keys: many }, (asked) =>
      answer(asked.keys.map((key, at) => (at === 0 ? miss(key) : hit(key, indexOf(key)))).join("")),
    );
    expect(error).toBeUndefined();
    expect(locations!.positions).toHaveLength(many.length);
    expect(locations!.positions.filter(({ missing }) => missing).length).toBeGreaterThan(3);
  });

  test("a part that is malformed is that, whatever the others disagree about", async ({ page }) => {
    const { error } = await locate(page, { locate: "", keys: many }, (asked, nth) =>
      nth === 2
        ? answer(colliding(asked.keys), 'count="10003" version="v8"')
        : nth === 3
          ? answer(hits(asked.keys.slice(1)))
          : answer(hits(asked.keys)),
    );
    expect(error).toMatchObject({ name: "TypeError", isMarked: false });
  });

  test("is given up in all its parts at once", async ({ page }) => {
    const { error, requests, aborted, locations } = await locate(
      page,
      { locate: "", keys: many, abortAfter: 1 },
      () => HOLD,
    );
    expect(locations).toBeUndefined();
    expect(error!.name).toBe("AbortError");
    expect(requests.length).toBeGreaterThan(3);
    expect(aborted).toBe(requests.length);
  });
});

test("a bare locate asks where the pages come from, whatever the base of the page is by then", async ({
  page,
}) => {
  const { list } = await openList(page, { n: 10_003, pageSize: 20, locate: true });
  const asked: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("rows")) asked.push(url.pathname);
  });
  // As a page states it that lies beside its rows.
  await list.evaluate((host) => {
    host.setAttribute("src", host.getAttribute("src")!.replace(/^\//, ""));
  });
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  await expect(list.locator("#rows > [id]").first()).toBeAttached();
  const found = await list.evaluate(async (host: HTMLElement & { reveal: Reveal }) => {
    const base = document.createElement("base");
    base.href = "/elsewhere/";
    document.head.append(base);
    return (await host.reveal("row-9000"))?.id ?? null;
  });
  expect(found).toBe("row-9000");
  expect([...new Set(asked)]).toEqual(["/rows"]);
});

type Reveal = (key: string) => Promise<HTMLElement | null>;

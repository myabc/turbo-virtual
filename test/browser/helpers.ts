import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import type { TurboGlobal } from "@hotwired/turbo";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import type { AdminReply, HeightProfile } from "../fixtures/server.ts";

declare global {
  interface Window {
    // The published types leave `refresh` out.
    Turbo: TurboGlobal & { session: { refresh(url: string): void } };
    /** How many times an element in the row of {@link handFocusBack} got focus. */
    handedBack: number;
  }
}

export interface ListOptions {
  kind?: "cards" | "thread" | "feed";
  mode?: "page" | "frame" | "frame-replace";
  n?: number;
  /** `outer` gives each list of a twin page its own scroller, `shared` one for both. */
  scroller?: "self" | "outer" | "shared" | "window" | "html" | "body";
  twin?: boolean;
  footer?: number;
  pageSize?: number;
  /** Serves the page below the root, with a `<base>` that points at the root. */
  base?: boolean;
  /** Tags of the list and its rows, without a placeholder template. Default `ul`, `li` and a template. */
  tags?: [list: string, row: string];
  /** Sets `announce-position` on the lists. */
  announce?: boolean;
  /** Sets `recover="auto"` on the lists. */
  recover?: boolean;
  /** Loads the bundle as a classic script in the head, which runs before the body is parsed. */
  blocking?: boolean;
  /** Whether the page loads Turbo. Default true; without it, `refresh` and `stream` do not work. */
  turbo?: boolean;
  /** Heights of rows by their number: 88 px, or 48, 88 and 320 px in turn, or mostly 88 px. Default those of the kind. */
  heightProfile?: HeightProfile;
  /** One height in px for every row, which the list also takes as its estimate. */
  rowHeight?: number;
  /** Rows that the page has inline, at the edge where the list opens. Default one page of them. */
  inline?: number;
  /** The number of one row that is 320 px high, whatever the others are. */
  tall?: number;
  /**
   * Whether the lists can look rows up by their ids, which a reveal of a row that the list
   * has not seen needs. True for a bare `locate`, which asks where the pages come from;
   * "dedicated" for the fixture's own `/locate`; any other string as the attribute's value.
   * Default: not at all.
   */
  locate?: boolean | string;
}

export interface Fixture {
  /** The `turbo-virtual-list` element. */
  list: Locator;
  row: (key: string) => Locator;
  /** Operates on the fixture's kind; pass `kind` to reach the other list of a twin page. */
  admin: (op: string, params?: Record<string, string | number>) => Promise<AdminReply>;
  /** Default `how`: `frame.reload()` when the list is in a frame, else `Turbo.session.refresh`. */
  refresh: (times?: number, how?: "frame" | "page") => Promise<void>;
  /** `Turbo.renderStreamMessage`; used here only to morph-replace the host. */
  stream: (action: string, target: string, html?: string, attributes?: string) => Promise<void>;
  /** Polls until the server has built `n` `/rows` responses from its current state. */
  heldRequests: (n: number) => Promise<void>;
  /** The list has the server's count and version, and every mounted row is where the server has it. */
  expectKeysMatchServer: () => Promise<void>;
}

export async function openList(page: Page, options: ListOptions = {}): Promise<Fixture> {
  const {
    kind = "cards",
    mode = "page",
    n,
    scroller = "self",
    twin,
    footer,
    pageSize,
    base,
    tags,
    announce,
    recover,
    blocking,
    turbo = true,
    heightProfile,
    rowHeight,
    inline,
    tall,
    locate,
  } = options;
  const session = randomUUID();

  const admin: Fixture["admin"] = async (op, params = {}) => {
    const query = new URLSearchParams({ s: session, kind, op });
    for (const [name, value] of Object.entries(params)) query.set(name, String(value));
    const response = await page.request.get(`/admin?${query}`);
    if (!response.ok()) throw new Error(`admin ${op}: ${await response.text()}`);
    return (await response.json()) as AdminReply;
  };
  if (n !== undefined) await admin("reset", { n });

  const query = new URLSearchParams({ s: session, kind, mode, scroller });
  if (twin) query.set("twin", "1");
  if (footer) query.set("footer", String(footer));
  if (pageSize) query.set("pagesize", String(pageSize));
  if (tags) query.set("tags", tags.join(","));
  if (base) query.set("base", "1");
  if (announce) query.set("announce", "1");
  if (recover) query.set("recover", "1");
  if (blocking) query.set("blocking", "1");
  if (!turbo) query.set("turbo", "0");
  if (heightProfile) query.set("hp", heightProfile);
  if (rowHeight) query.set("rh", String(rowHeight));
  if (inline !== undefined) query.set("inline", String(inline));
  if (tall) query.set("tall", String(tall));
  if (locate !== undefined && locate !== false) query.set("lookup", locate === true ? "" : locate);
  await page.goto(`${base ? "/nested/list" : "/"}?${query}`);
  await page.waitForFunction(
    (turbo) =>
      customElements.get("turbo-virtual-list") !== undefined &&
      // Frames load once on connect; until then the list is about to be replaced.
      (!turbo ||
        (window.Turbo !== undefined &&
          !document.querySelector("turbo-frame[src]:not([complete])"))),
    turbo,
  );

  const list = page.locator("#list");

  return {
    list,
    row: (key) => page.locator(`[id="${key}"]`),
    admin,

    async refresh(times = 1, how) {
      await list.evaluate(
        async (host, [times, how]) => {
          const own = host.closest("turbo-frame") as
            | (HTMLElement & { reload(): Promise<void> })
            | null;
          const next = (target: EventTarget, type: string) =>
            new Promise<void>((resolve) => {
              const listener = (event: Event) => {
                // Nested frames bubble their events through this one.
                if (target !== document && event.target !== target) return;
                target.removeEventListener(type, listener);
                resolve();
              };
              target.addEventListener(type, listener);
            });

          if (how === "frame" || (how === null && own)) {
            if (!own) throw new Error("the list is not in a frame");
            // Not reload()'s promise: a superseded reload never settles it reliably.
            const loaded = next(own, "turbo:frame-load");
            for (let i = 0; i < times; i++) void own.reload();
            await loaded;
          } else {
            // A page morph reloads these frames instead of morphing them.
            const frames = [...document.querySelectorAll('turbo-frame[src][refresh="morph"]')];
            const done = [
              next(document, "turbo:load"),
              ...frames.map((frame) => next(frame, "turbo:frame-load")),
            ];
            for (let i = 0; i < times; i++) window.Turbo.session.refresh(location.href);
            await Promise.all(done);
          }
        },
        [times, how ?? null] as const,
      );
    },

    async stream(action, target, html = "", attributes = "") {
      await page.evaluate(
        (message) => window.Turbo.renderStreamMessage(message),
        `<turbo-stream action="${action}" target="${target}" ${attributes}><template>${html}</template></turbo-stream>`,
      );
      // A stream element removes itself once it has rendered.
      await page.waitForFunction(() => !document.querySelector("turbo-stream"));
    },

    async heldRequests(count) {
      await expect.poll(async () => (await admin("state")).held).toBe(count);
    },

    async expectKeysMatchServer() {
      const { keys, count, version } = await admin("state");
      // The order stays here: the page gets none of it.
      const read = () =>
        list.evaluate((host: TurboVirtualListElement) => ({
          count: host.count,
          version: host.version,
          rows: [...host.querySelectorAll(":scope > [data-turbo-virtual-list] > [id]")].map(
            (row) => [row.id, Number(row.getAttribute("data-index"))] as const,
          ),
        }));
      await expect
        .poll(async () => {
          const { rows, ...order } = await read();
          const misplaced = rows.filter(([id, index]) => keys[index] !== id);
          return { ...order, misplaced };
        })
        .toEqual({ count, version, misplaced: [] });
    },
  };
}

/** How {@link serveMarkup} changes what the fixture serves. Change it to change later responses. */
export interface Markup {
  /** Whether the list element has an id, or the id that it has instead of `rows`. Default true. */
  listId?: boolean | string;
  /** Id of a row, and an attribute that the server gives its button. */
  button?: [key: string, attribute: string];
  /** Id of a row, and the text that the server gives its button in place of `Menu`. */
  buttonText?: [key: string, text: string];
  /** A parameter to add to the `src` of the list, which makes it another list. */
  srcParameter?: string;
  /** Whether rows can take focus, and not only the input and the button in each. Default true. */
  focusableRows?: boolean;
  /** Id of a row that the server sends without its button. */
  noButton?: string;
  /** Id of a row, and the HTML that the server gives it in place of its input. */
  field?: [key: string, html: string];
  /** Id of a row, and the tag that the server gives it in place of `li`. */
  rowTag?: [key: string, tag: string];
  /** Id of a row that the server has in a second list, `#other`, which comes after the first. */
  moved?: string;
}

/** Rewrites the pages, frames and rows of the fixture, which knows one shape of list. */
export async function serveMarkup(page: Page, markup: Markup): Promise<void> {
  await page.route(
    (url) => ["/", "/frame", "/rows"].includes(url.pathname),
    async (route) => {
      const response = await route.fetch();
      let body = await response.text();
      if (markup.listId === false) body = body.replace(' id="rows"', "");
      if (typeof markup.listId === "string") body = body.replace('"rows"', `"${markup.listId}"`);
      if (markup.button) {
        const [key, attribute] = markup.button;
        body = body.replace(new RegExp(`<li id="${key}"[^]*?<button `), `$&${attribute} `);
      }
      if (markup.buttonText) {
        const [key, text] = markup.buttonText;
        body = body.replace(
          new RegExp(`(<li id="${key}"[^]*?<button [^>]*>)Menu`),
          (_, before: string) => before + text,
        );
      }
      if (markup.noButton) {
        body = body.replace(
          new RegExp(`(<li id="${markup.noButton}"[^]*?) <button type="button">Menu</button>`),
          (_, before: string) => before,
        );
      }
      if (markup.field) {
        const [key, html] = markup.field;
        body = body.replace(
          new RegExp(`(<li id="${key}"[^]*?)<input aria-label="note">`),
          (_, before: string) => before + html,
        );
      }
      if (markup.rowTag) {
        const [key, tag] = markup.rowTag;
        body = body.replace(
          new RegExp(`<li (id="${key}"[^]*?)</li>`),
          (_, row: string) => `<${tag} ${row}</${tag}>`,
        );
      }
      if (markup.srcParameter) {
        body = body.replace('src="/rows?', `src="/rows?${markup.srcParameter}=1&amp;`);
      }
      if (markup.focusableRows === false) body = body.replaceAll(' tabindex="0"', "");
      const key = markup.moved;
      const row = key
        ? `<li id="${key}"><b>${key}</b> <span id="${key}-text" class="t">moved</span> ` +
          `<input aria-label="note"> <button type="button">Menu</button></li>`
        : "";
      body = body.replace(
        "</turbo-virtual-list>",
        `</turbo-virtual-list><ul id="other">${row}</ul>`,
      );
      await route.fulfill({ response, body });
    },
  );
}

/**
 * Has the row `key` give focus back to what had it, whenever the row or an element in it
 * gets focus: as a focus trap does, or a field that is not to be left yet.
 */
export async function handFocusBack(page: Page, key: string): Promise<void> {
  await page.evaluate((key) => {
    window.handedBack = 0;
    document.addEventListener(
      "focus",
      ({ target, relatedTarget }) => {
        if (!(target instanceof HTMLElement) || target.closest("[data-index]")?.id !== key) return;
        window.handedBack++;
        if (relatedTarget instanceof HTMLElement) relatedTarget.focus();
        else target.blur();
      },
      { capture: true },
    );
  }, key);
}

interface MountedRow {
  /** Of a placeholder, the key that the server has at its index now; empty when it has none. */
  key: string;
  top: number;
  bottom: number;
}

/** The server's order for the list `listId` of the page, which the page itself never gets. */
export async function serverKeys(page: Page, listId = "list"): Promise<string[]> {
  const { searchParams } = new URL(page.url());
  const twin = searchParams.get("twin") === "1";
  const kind = twin
    ? listId === "list"
      ? "cards"
      : "thread"
    : (searchParams.get("kind") ?? "cards");
  const query = new URLSearchParams({ s: searchParams.get("s") ?? "default", kind, op: "state" });
  const response = await page.request.get(`/admin?${query}`);
  return ((await response.json()) as AdminReply).keys;
}

interface Measurement {
  /** Edges of the scroller's visible area, in client coordinates. */
  top: number;
  bottom: number;
  rows: MountedRow[];
}

/**
 * Reads the list from the DOM alone, so it does not depend on the element's own record.
 * A placeholder is named by the row that the server has where it stands.
 */
async function measure(page: Page, listId: string): Promise<Measurement> {
  const { top, bottom, rows } = await page.evaluate((listId) => {
    const host = document.getElementById(listId)!;
    const scroller = host.getAttribute("scroller");
    let top = 0;
    let bottom = window.innerHeight;
    if (!["window", "html", "body"].includes(scroller!)) {
      const box = scroller === null ? host : host.closest(scroller)!;
      top = box.getBoundingClientRect().top + box.clientTop;
      bottom = top + box.clientHeight;
    }
    const list = host.querySelector(":scope > [data-turbo-virtual-list]")!;
    const rows = [...list.children].map((row) => {
      const rect = row.getBoundingClientRect();
      const index = Number(row.getAttribute("data-index") ?? NaN);
      return { key: row.id, index, top: rect.top, bottom: rect.bottom };
    });
    return { top, bottom, rows };
  }, listId);
  // Placeholders have no id; their position names them.
  const keys = rows.some((row) => row.key === "") ? await serverKeys(page, listId) : [];
  return {
    top,
    bottom,
    rows: rows.map(({ key, index, top, bottom }) => ({
      key: key || (keys[index] ?? ""),
      top,
      bottom,
    })),
  };
}

/** Top visible row (real or placeholder) and its distance in px above the scroller's top edge. */
export async function place(
  page: Page,
  listId = "list",
): Promise<{ key: string; offset: number } | null> {
  const { top, bottom, rows } = await measure(page, listId);
  // Half a pixel of tolerance for a row that ends exactly at the edge.
  const row = rows.find((candidate) => candidate.bottom > top + 0.5 && candidate.top < bottom);
  return row ? { key: row.key, offset: top - row.top } : null;
}

/**
 * Whether places are off by fractions: WebKit at a fractional device pixel ratio puts the
 * edges of rows on device pixels, but scrolls by whole CSS pixels.
 */
export async function roundsPlaces(page: Page): Promise<boolean> {
  const browser = page.context().browser()?.browserType().name();
  return browser === "webkit" && page.evaluate(() => !Number.isInteger(devicePixelRatio));
}

/**
 * Polls until the row `key` lies `offset` px above the scroller's top edge, within 1 px,
 * or 2 px where the browser {@link roundsPlaces}.
 *
 * Measured from that row, not from whichever row `place` names: at an offset of the row's
 * whole height the same position is the next row at 0, and `place` names that one.
 */
export async function expectPlace(
  page: Page,
  key: string,
  offset: number,
  listId = "list",
): Promise<void> {
  const tolerance = (await roundsPlaces(page)) ? 2 : 1;
  await expect
    .poll(async () => {
      const { top, bottom, rows } = await measure(page, listId);
      const row = rows.find((candidate) => candidate.key === key);
      // In view, or ending at the top edge; a row far outside does not count.
      const near =
        row !== undefined &&
        Math.abs(top - row.top - offset) <= tolerance &&
        row.bottom > top - 1 &&
        row.top < bottom;
      return near ? { key, offset } : await place(page, listId);
    })
    .toEqual({ key, offset });
}

/** reveal(key, { align: "start" }), then scroll down by `offset` px, then expectPlace. */
export async function goTo(page: Page, key: string, offset = 0, listId = "list"): Promise<void> {
  const found = await page.evaluate(
    async ([key, offset, listId]) => {
      const host = document.getElementById(listId) as TurboVirtualListElement;
      // Firefox brings the caret of a field that was just typed in back into view a moment
      // later, which reads as the reader scrolling away from a reveal made at once.
      if (document.activeElement?.matches("input, textarea")) {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      }
      const row = await host.reveal(key, { align: "start" });
      const selector = host.getAttribute("scroller");
      const scroller = ["window", "html", "body"].includes(selector!)
        ? document.scrollingElement!
        : selector === null
          ? host
          : host.closest(selector)!;
      if (offset !== 0) scroller.scrollTop += offset;
      return row !== null;
    },
    [key, offset, listId] as const,
  );
  expect(found, `reveal("${key}") found the row`).toBe(true);
  await expectPlace(page, key, offset, listId);
}

/** Scrolls the nth row, mounted as content or placeholder, to the top of the viewport. */
export async function showRow(page: Page, n: number): Promise<void> {
  await expect
    .poll(
      () =>
        page.locator("#list").evaluate((host, index) => {
          const rows = [...host.querySelectorAll("#rows > *")];
          const first = Number(rows[0]!.getAttribute("data-index"));
          const row = rows[index - first];
          const { top, height } = (row ?? rows[0]!).getBoundingClientRect();
          const delta = row
            ? top - host.getBoundingClientRect().top - host.clientTop
            : (index - first) * height;
          host.scrollTop += delta;
          return Math.abs(delta);
        }, n - 1),
      { intervals: [50] },
    )
    .toBeLessThanOrEqual(1);
}

/**
 * Scrolls 60000 px down with the wheel, again when the browser undoes it, and answers
 * the place where that ends.
 */
export async function wheelAway(page: Page): Promise<{ key: string; offset: number }> {
  await page.locator("#list").hover({ position: { x: 5, y: 300 } });
  await expect
    .poll(async () => {
      const number = Number((await place(page))?.key.replace("row-", ""));
      if (number <= 900) await page.mouse.wheel(0, 60_000);
      return number;
    })
    .toBeGreaterThan(900);
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  let last = await place(page);
  // The wheel can still be scrolling.
  await expect
    .poll(async () => {
      const before = last;
      last = await place(page);
      return before?.key === last?.key && before?.offset === last?.offset;
    })
    .toBe(true);
  return last!;
}

/**
 * Scrolls 60000 px down at once and answers the place there. {@link wheelAway} can stop on
 * the way, which loads the rows there: use this when they are not to be loaded.
 */
export async function jumpAway(page: Page): Promise<{ key: string; offset: number }> {
  await page.locator("#list").evaluate((host) => {
    host.scrollTop += 60_000;
  });
  await expect
    .poll(async () => Number((await place(page))?.key.replace("row-", "")))
    .toBeGreaterThan(900);
  await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
  return (await place(page))!;
}

/** Keys of the rows in the DOM, placeholders included, in DOM order. */
export async function mountedKeys(page: Page, listId = "list"): Promise<string[]> {
  return (await measure(page, listId)).rows.map((row) => row.key);
}

/** Scrolls so the list's last row meets the bottom of the viewport, and waits for that row to be real. */
export async function toEnd(page: Page, listId = "list"): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate((listId) => {
        const host = document.getElementById(listId)!;
        const selector = host.getAttribute("scroller");
        const element = ["window", "html", "body"].includes(selector!)
          ? null
          : selector === null
            ? host
            : host.closest<HTMLElement>(selector)!;
        const scroller = element ?? document.scrollingElement!;
        const bottom = element
          ? element.getBoundingClientRect().top + element.clientTop + element.clientHeight
          : window.innerHeight;

        const count = Number(host.getAttribute("count"));
        const list = host.querySelector(":scope > [data-turbo-virtual-list]")!;
        // The last row, once it is there with its content.
        const last = list.querySelector(`:scope > [id][data-index="${count - 1}"]`);
        const delta = (last ?? list).getBoundingClientRect().bottom - bottom;
        // A short list cannot reach the bottom edge from above.
        const there = Math.abs(delta) <= 1 || (delta < 0 && scroller.scrollTop === 0);
        if (last && there) return "at end";
        scroller.scrollTop += delta;
        return last ? `${delta}px away` : "last row not mounted";
      }, listId),
    )
    .toBe("at end");
}

/**
 * Refreshes, and waits until the rows that were fetched again are rendered.
 *
 * @param visible - A row in view, which changes on the server to show that.
 */
export async function refreshRows(
  page: Page,
  { admin, refresh, row }: Fixture,
  { how, visible = "row-267" }: { how?: "frame" | "page"; visible?: string } = {},
): Promise<void> {
  const { html } = await admin("bump", { id: visible });
  await refresh(1, how);
  await expect(row(visible).locator(".t")).toHaveText(/cards row-\d+ rev \d+/.exec(html!)![0]);
}

/** Counts `GET /rows` requests made while `action` runs. */
export async function rowRequests(page: Page, action: () => Promise<void>): Promise<number> {
  let count = 0;
  const listener = (request: { url(): string }) => {
    if (new URL(request.url()).pathname === "/rows") count++;
  };
  page.on("request", listener);
  try {
    await action();
  } finally {
    page.off("request", listener);
  }
  return count;
}

/** Sets the list's `display` and waits until resize observers have seen the result. */
export const setDisplay = (page: Page, display: "none" | "", scrollBy = 0) =>
  page.locator("#list").evaluate(
    async (host, [display, scrollBy]) => {
      if (scrollBy !== 0) {
        const scrolled = new Promise((resolve) => {
          host.addEventListener("scroll", resolve, { once: true });
        });
        host.scrollTop += scrollBy;
        await scrolled;
      }
      host.style.display = display;
      await new Promise<void>((resolve) => {
        // Created after the element's own observers, so it is called after them.
        const observer = new ResizeObserver(() => {
          if ((host.clientHeight === 0) !== (display === "none")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(host);
      });
    },
    [display, scrollBy] as const,
  );

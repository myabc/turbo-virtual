import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/index.ts";
import { openList as open, type ListOptions } from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

interface Reach {
  /** Height in px that the rows need: their count times their height. */
  requested: number;
  /** Height in px that the browser gave the list of rows. */
  actual: number;
  /** As far as the scroller goes. */
  maxScroll: number;
  /** Highest index mounted with the scroller at its end. */
  lastMounted: number;
  /** Times the scroller's offset changed while the reveal was watched. */
  scrollWrites: number;
  /** Id of the row that `reveal` of the last row answered, `null`, or `pending` after the frames. */
  reveal: string;
}

/** Watches the list for a bounded number of frames, then takes it out of the document. */
async function reach(page: Page, count: number, rowHeight: number): Promise<Reach> {
  const reached = await page.locator("#list").evaluate(
    async (host: TurboVirtualListElement, [count, rowHeight]) => {
      const frames = async (n: number) => {
        for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
      };
      const rows = host.querySelector("#rows")!;
      let scrollWrites = 0;
      host.addEventListener("scroll", () => scrollWrites++);
      const outcome = await Promise.race([
        host.reveal(`row-${count}`).then((row) => row?.id ?? "null"),
        frames(300).then(() => "pending"),
      ]);

      host.scrollTop = host.scrollHeight;
      await frames(10);
      const indexes = [...rows.children].map((row) => Number(row.getAttribute("data-index")));
      return {
        requested: count * rowHeight,
        actual: rows.getBoundingClientRect().height,
        maxScroll: host.scrollHeight - host.clientHeight,
        lastMounted: Math.max(...indexes),
        scrollWrites,
        reveal: outcome,
      };
    },
    [count, rowHeight] as const,
  );
  // Releases a reveal that is still waiting.
  await page.locator("#list").evaluate((host) => host.remove());
  return reached;
}

async function record(name: string, reached: Reach, page: Page): Promise<void> {
  const browser = page.context().browser();
  const report = {
    name,
    browser: browser?.browserType().name(),
    version: browser?.version(),
    ...reached,
  };
  await test.info().attach(`${name}.json`, {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  const out = process.env["TURBO_VIRTUAL_LIMITS_OUT"];
  if (out) await writeFile(out, JSON.stringify(report) + "\n", { flag: "a" });
}

test("a list within the browser's scroll height reaches its last row", async ({ page }) => {
  await openList(page, { n: 1000, pageSize: 20, rowHeight: 88 });
  const reached = await reach(page, 1000, 88);
  await record("rows-of-88px", reached, page);

  expect(reached.reveal).toBe("row-1000");
  expect(reached.lastMounted).toBe(999);
  expect(Math.abs(reached.actual - reached.requested)).toBeLessThanOrEqual(1);
});

test("a list past the browser's scroll height is recorded, not judged", async ({ page }) => {
  // What a scroll or resize callback throws rejects nothing that is awaited here.
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await openList(page, { n: 1000, pageSize: 20, rowHeight: 40_000 });
  const reached = await reach(page, 1000, 40_000);
  await record("rows-of-40000px", reached, page);

  // What the engine does with 40,000,000 px is its own, and recorded: Chromium and WebKit
  // cut the height off at 33,554,428 px, and Firefox, which ends at 17,895,697 px, gives
  // the list no height at all. Only that the element goes on without throwing is asked.
  expect(reached.requested).toBe(40_000_000);
  expect(reached.actual).toBeGreaterThanOrEqual(0);
  expect(reached.actual).toBeLessThan(reached.requested);
  expect(reached.lastMounted).toBeGreaterThanOrEqual(0);
  expect(["pending", "null", "row-1000"]).toContain(reached.reveal);
  expect(errors).toEqual([]);
});

import { expect, test, type Page } from "@playwright/test";
import { expectPlace, goTo, openList as open, type ListOptions } from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

declare global {
  interface Window {
    /** Most rows that were in the DOM at once. */
    mostRows: number;
    /** Ms from the start of a refresh until the rows fetched after it were rendered. */
    refreshed: Promise<number>;
  }
}

const CYCLES = 50;

/** Moves by index, `[from, to]`. None takes away row-264 or row-265, which the test looks at. */
const MOVES: { name: string; move: (n: number) => [from: number, to: number] }[] = [
  { name: "above the reader", move: (n: number) => [10 + n, 200 - n] },
  { name: "from below to just above", move: (n: number) => [1500 + n, 258] },
  { name: "below the reader", move: (n: number) => [1200 - n, 300 + n] },
  { name: "from above to just below", move: (n: number) => [20 + n, 272] },
];

/**
 * Times what follows, until `text` is in the list. Not by polling, whose steps are coarse.
 * Nor from the morph on, which leaves out the 150 ms that Turbo waits first: the few ms
 * left are mostly the browser's network, whose speed changes with what else is running.
 */
function timeRefresh(page: Page, text: string): Promise<void> {
  return page.evaluate((text) => {
    const list = document.querySelector("#rows")!;
    const start = performance.now();
    window.refreshed = new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (!list.textContent.includes(text)) return;
        observer.disconnect();
        resolve(performance.now() - start);
      });
      observer.observe(list, { childList: true, characterData: true, subtree: true });
    });
  }, text);
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[Math.floor(middle - 0.5)]! + sorted[Math.floor(middle)]!) / 2;
}

test("50 refreshes in a row do not drift or slow down", async ({ page }) => {
  test.slow();
  const { admin, expectKeysMatchServer, refresh, row } = await openList(page);
  await goTo(page, "row-264", 30);
  await page.evaluate(() => {
    const list = document.querySelector("#rows")!;
    window.mostRows = list.childElementCount;
    new MutationObserver(() => {
      window.mostRows = Math.max(window.mostRows, list.childElementCount);
    }).observe(list, { childList: true });
  });

  const durations: number[] = [];
  for (let n = 0; n < CYCLES; n++) {
    const { name, move } = MOVES[n % MOVES.length]!;
    await test.step(`${n + 1}: a row moves ${name}`, async () => {
      const [from, to] = move(n);
      const { keys } = await admin("move", { from, to });
      // Shows that the rows fetched after the refresh are rendered.
      await admin("bump", { id: "row-265" });
      await timeRefresh(page, `cards row-265 rev ${n + 1}`);
      await refresh();
      durations.push(await page.evaluate(() => window.refreshed));
      await expectPlace(page, "row-264", 30);
      await expect(row("row-264")).toHaveAttribute("data-index", String(keys.indexOf("row-264")));
    });
  }

  await expectKeysMatchServer();
  expect(await page.evaluate(() => window.mostRows)).toBeLessThanOrEqual(40);
  const first = median(durations.slice(0, 10));
  const last = median(durations.slice(-10));
  test.info().annotations.push({
    type: "median ms",
    description: `first 10: ${first.toFixed(1)}, last 10: ${last.toFixed(1)}`,
  });
  expect(last).toBeLessThanOrEqual(2 * first);
});

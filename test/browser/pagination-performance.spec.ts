import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import type { HeightProfile } from "../fixtures/server.ts";
import { openList, showRow, type ListOptions } from "./helpers.ts";

/** Height that the fixture gives the row numbered `n`; kept apart from the fixture's own copy. */
function expectedHeight(profile: HeightProfile, n: number): number {
  if (profile === "uniform") return 88;
  if (profile === "variable") return [48, 88, 320][n % 3]!;
  return n % 10 === 0 ? 48 : n % 10 === 5 ? 320 : 88;
}

interface Opening {
  /** Size of the HTML document that the server sent. */
  bytes: number;
  /** Rows and placeholders in the DOM once rows can be used. */
  mounted: number;
  /** `GET /rows` requests from navigation until then, and for two frames more. */
  requests: number;
  /** From the start of navigation until the viewport holds only real rows. */
  readyMs: number;
}

/**
 * Loads the page that is open again, and measures until its list can be used: at least one
 * real row in the list's viewport, and no placeholder in it.
 */
async function measureOpen(page: Page): Promise<Opening> {
  let requests = 0;
  const count = (request: { url(): string }) => {
    if (new URL(request.url()).pathname === "/rows") requests++;
  };
  page.on("request", count);
  try {
    const response = await page.reload();
    const bytes = (await response!.body()).byteLength;
    const readyMs = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const check = () => {
            const host = document.getElementById("list");
            const box = host?.getBoundingClientRect();
            const rows = [...(host?.querySelectorAll("#rows > *") ?? [])].filter((row) => {
              const rect = row.getBoundingClientRect();
              return rect.bottom > box!.top && rect.top < box!.bottom;
            });
            const usable =
              customElements.get("turbo-virtual-list") !== undefined &&
              rows.length > 0 &&
              rows.every((row) => row.id !== "" && row.hasAttribute("data-index"));
            if (usable) resolve(performance.now());
            else requestAnimationFrame(check);
          };
          check();
        }),
    );
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    const mounted = await page.locator("#rows > *").count();
    return { bytes, mounted, requests, readyMs };
  } finally {
    page.off("request", count);
  }
}

/** Heights of the mounted real rows, by row number. */
const heights = (page: Page) =>
  page.locator("#rows > [id]").evaluateAll((rows) =>
    rows.map((row) => ({
      n: Number(row.id.replace("row-", "")),
      height: row.getBoundingClientRect().height,
    })),
  );

const EDGES = [
  { kind: "cards", edge: "row-1" },
  { kind: "thread", edge: "row-10003" },
] as const;

test("cold open and tail baseline", async ({ page }) => {
  for (const { kind, edge } of EDGES) {
    const { list, row } = await openList(page, {
      kind,
      n: 10003,
      pageSize: 20,
      heightProfile: "uniform",
    });
    const opening = await measureOpen(page);

    await expect(row(edge)).toBeInViewport();
    expect(opening.mounted).toBeLessThan(10003);
    expect(opening.bytes).toBeGreaterThan(0);

    // The inline slice has to reach past the rows that the window mounts, or a request is due.
    const inline = 20 * 88;
    const extent = await list.evaluate((host) => {
      const rows = [...host.querySelectorAll("#rows > *")];
      return {
        real: rows.every((mounted) => mounted.id !== ""),
        height: rows.at(-1)!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top,
        viewport: host.clientHeight,
      };
    });
    expect(extent.viewport).toBe(600);
    expect(extent.real).toBe(true);
    expect(extent.height).toBeGreaterThanOrEqual(600);
    expect(extent.height).toBeLessThanOrEqual(inline);
    expect(opening.requests).toBe(0);
  }
});

for (const heightProfile of ["uniform", "variable", "mixed"] as const) {
  test(`rows keep the heights of the ${heightProfile} profile`, async ({ page }) => {
    const { admin, refresh, row } = await openList(page, { n: 400, pageSize: 20, heightProfile });
    const matches = async () => {
      const rows = await heights(page);
      expect(rows.length).toBeGreaterThan(0);
      for (const { n, height } of rows)
        expect(height, `row-${n}`).toBe(expectedHeight(heightProfile, n));
      return rows.map(({ n }) => n);
    };

    // Inline rows, then rows of a fetched page.
    expect(await matches()).toContain(1);
    await showRow(page, 201);
    await expect(row("row-201")).toBeVisible();
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    expect(await matches()).toContain(201);

    // A row keeps its height where it moves to.
    await admin("move", { from: 9, to: 201 });
    await refresh();
    await expect(row("row-10")).toBeVisible();
    await expect(page.locator("#rows > .placeholder")).toHaveCount(0);
    expect(await matches()).toContain(10);
  });
}

test("without a height profile the kinds size their rows as before", async ({ page }) => {
  const cards = await openList(page, { n: 100 });
  await expect(cards.row("row-1")).toBeVisible();
  expect(await cards.row("row-1").getAttribute("style")).toBeNull();
  expect(await cards.list.getAttribute("estimated-height")).toBe("88");

  const thread = await openList(page, { kind: "thread", n: 100 });
  await expect(thread.row("row-100")).toBeVisible();
  // 40 + ((100 * 7919) % 8) * 45
  expect(await thread.row("row-100").getAttribute("style")).toBe("min-height:220px");
  expect(await thread.list.getAttribute("estimated-height")).toBe("180");
});

// Opt-in: TURBO_VIRTUAL_PERF=1, with one size at a time in TURBO_VIRTUAL_PERF_N.
test.describe("measurements", () => {
  test.skip(!process.env["TURBO_VIRTUAL_PERF"], "set TURBO_VIRTUAL_PERF=1 to measure");
  const n = Number(process.env["TURBO_VIRTUAL_PERF_N"]) || 1000;
  const runs = Number(process.env["TURBO_VIRTUAL_PERF_RUNS"]) || 5;

  test(`cold open and tail of ${n} rows`, async ({ page, browserName }, testInfo) => {
    test.setTimeout(600_000);
    const results = [];
    for (const heightProfile of ["uniform", "variable", "mixed"] as const) {
      for (const { kind, edge } of EDGES) {
        const options: ListOptions = { kind, n, pageSize: 20, heightProfile };
        const { row } = await openList(page, options);
        const samples: Opening[] = [];
        for (let run = 0; run < runs; run++) samples.push(await measureOpen(page));
        await expect(row(edge.replace("10003", String(n)))).toBeInViewport();
        results.push({ ...options, samples });
      }
    }
    const report = {
      // The revision that was measured, where the runner tells of it.
      revision: process.env["GITHUB_SHA"] ?? null,
      runner: `${process.platform} ${process.arch}, Node ${process.version}`,
      rows: n,
      browser: browserName,
      version: page.context().browser()?.version(),
      viewport: page.viewportSize(),
      runs,
      results,
    };
    const json = JSON.stringify(report, null, 2);
    await testInfo.attach(`open-${n}.json`, { body: json, contentType: "application/json" });
    const out = process.env["TURBO_VIRTUAL_PERF_OUT"];
    if (out) await writeFile(out, json);
    expect(results).toHaveLength(6);
    for (const { samples } of results) expect(samples).toHaveLength(runs);
  });
});

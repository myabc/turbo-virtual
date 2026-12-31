import { test, expect, type Locator } from "@playwright/test";
import type { TurboVirtualListElement } from "../../src/turbo-virtual-list-element.ts";
import { goTo, openList as open, setDisplay, type ListOptions } from "./helpers.ts";

/** Every list here can look rows up: these tests reveal rows that the list has not seen. */
const openList = (page: Parameters<typeof open>[0], options: ListOptions = {}) =>
  open(page, { locate: true, ...options });

// The headless shell keeps every page focused, even with focus emulation off.
test.skip(({ browserName }) => browserName !== "chromium");
test.use({ channel: "chromium" });

async function leavePage(input: Locator): Promise<void> {
  const page = input.page();
  const other = await page.context().newPage();
  await other.bringToFront();
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
  expect(await input.evaluate((field) => field === document.activeElement)).toBe(true);
}

for (const removePin of [false, true]) {
  const when = removePin ? "after the explicit pin is removed" : "without another focusout";
  test(`a hidden list keeps its pinned editor ${when}`, async ({ page }) => {
    const { admin, list, row } = await openList(page);
    await goTo(page, "row-264", 30);
    const editor = row("row-265");
    if (removePin)
      await editor.evaluate((element) => element.setAttribute("data-turbo-virtual-pin", ""));
    const input = editor.locator("input");
    await input.fill("draft");

    await leavePage(input);

    if (removePin) {
      await editor.evaluate((element) => element.removeAttribute("data-turbo-virtual-pin"));
      expect(await input.evaluate((field) => field === document.activeElement)).toBe(true);
    }
    await setDisplay(page, "none");
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    await admin("bump", { id: "row-265" });
    await admin("bump", { id: "row-266" });
    await setDisplay(page, "");
    await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
    await page.bringToFront();
    await expect(row("row-266").locator(".t")).toHaveText("cards row-266 rev 1");
    await expect(input).toHaveValue("draft");
    await expect(editor.locator(".t")).toHaveText("cards row-265 rev 0");

    await row("row-266").locator("input").focus();
    await expect(editor.locator(".t")).toHaveText("cards row-265 rev 1");
  });
}

for (const change of ["remove the class", "replace the selector", "focus another row"] as const) {
  test(`an editor can update if scripts ${change} before hiding the list`, async ({ page }) => {
    const { admin, list, row } = await openList(page);
    await goTo(page, "row-264", 30);
    const editor = row("row-265");
    if (change === "remove the class") {
      await list.evaluate((host) => host.setAttribute("pin", ".editing"));
      await editor.evaluate((element) => element.classList.add("editing"));
    }
    const input = editor.locator("input");
    await input.fill("draft");
    await leavePage(input);
    if (change === "remove the class")
      await editor.evaluate((element) => element.classList.remove("editing"));
    else if (change === "replace the selector")
      await list.evaluate((host) => host.setAttribute("pin", ".other"));
    else {
      const next = row("row-266").locator("input");
      await next.focus();
      expect(await next.evaluate((field) => field === document.activeElement)).toBe(true);
    }
    await setDisplay(page, "none");
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    await admin("bump", { id: "row-265" });
    await setDisplay(page, "");
    await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
    await page.bringToFront();
    await expect(editor.locator(".t")).toHaveText("cards row-265 rev 1");
  });
}

// A scroll can schedule its own render. Stay on the first page for the
// case where the list never renders while hidden.
for (const [change, first] of [
  ["no change", 5],
  ["class removed", 265],
  ["focus moved", 265],
] as const) {
  const outcome = change === "no change" ? "keeps the draft" : "releases the editor";
  test(`a hide between resize callbacks ${outcome} (${change})`, async ({ page }) => {
    // A background tab can stop delivering resize callbacks entirely.
    await page.addInitScript(() => {
      window.ResizeObserver = class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super((entries, observer) => {
            if (document.hasFocus()) callback(entries, observer);
          });
        }
      };
    });
    const { admin, list, row } = await openList(page);
    if (first === 265) await goTo(page, "row-264", 30);
    const key = `row-${first}`;
    const neighbor = `row-${first + 1}`;
    const editor = row(key);
    if (change === "class removed") {
      await list.evaluate((host) => host.setAttribute("pin", ".editing"));
      await editor.evaluate((element) => element.classList.add("editing"));
    }
    const input = editor.locator("input");
    await input.fill("draft");
    await leavePage(input);
    if (change === "focus moved") {
      const next = row(neighbor).locator("input");
      await next.focus();
      expect(await next.evaluate((field) => field === document.activeElement)).toBe(true);
    }
    const height = await list.evaluate((host) => {
      host.style.display = "none";
      return host.clientHeight;
    });
    expect(height).toBe(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    // A late render sees body in both cases. The class still matches here.
    if (change !== "no change")
      await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
    await admin("bump", { id: key });
    await admin("bump", { id: neighbor });
    await list.evaluate((host: TurboVirtualListElement, removeClass) => {
      if (removeClass) host.querySelector(".editing")!.classList.remove("editing");
      host.style.display = "";
      host.invalidate();
    }, change === "class removed");
    await page.bringToFront();
    await expect(row(neighbor).locator(".t")).toHaveText(`cards ${neighbor} rev 1`);
    if (change !== "no change") await expect(editor.locator(".t")).toHaveText(`cards ${key} rev 1`);
    else await expect(input).toHaveValue("draft");
  });
}

test("a visible list still updates its editor when the page loses focus", async ({ page }) => {
  const { admin, list, row } = await openList(page);
  const editor = row("row-5");
  const input = editor.locator("input");
  await input.fill("draft");
  await leavePage(input);
  await admin("bump", { id: "row-5" });
  await list.evaluate((host: TurboVirtualListElement) => host.invalidate());
  await expect(editor.locator(".t")).toHaveText("cards row-5 rev 1");
  await expect(input).toHaveValue("draft");
});

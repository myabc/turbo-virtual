import * as Turbo from "@hotwired/turbo";
import type { TurboVirtualListElement } from "turbo-virtual";
import { setBringList } from "./controls.ts";

/** Tells the reader that the list has changed, and refreshes the page when asked to. */
export function startStale(): void {
  document.addEventListener("turbo-virtual:stale", update);
  // The list has no event for being up to date again, but only a render makes it so
  // here. A render also hides the bar, as it is hidden in the server's HTML. Where a
  // refresh can bring the same `count` and `version`, the list turns up to date only
  // later, with a page of rows, and this would leave the bar in view until then.
  document.addEventListener("turbo:render", update);
  // The list can take a new order over after the render that brought it, once it has
  // looked up a row that it keeps. It says so with this event.
  document.addEventListener("turbo-virtual:refreshed", update);

  setBringList(refresh);

  // On the document, so that it holds for the bar of every body that Turbo brings.
  document.addEventListener("click", (event) => {
    if (!(event.target as Element).closest("#stale-bar button")) return;
    // The bar goes away with this button in it, and the focus would be lost with them.
    document.querySelector<HTMLElement>("button[data-fetch]")?.focus();
    void refresh();
  });
}

/** Has Turbo morph the page into what the server has now, and answers once it has. */
function refresh(): Promise<boolean> {
  return new Promise((resolve) => {
    document.addEventListener("turbo:render", () => resolve(true), { once: true });
    Turbo.visit(location.href, { action: "replace" });
  });
}

function update(): void {
  const bar = document.getElementById("stale-bar");
  const list = document.querySelector<TurboVirtualListElement>("#list");
  // With `recover="auto"` the element refreshes, and there is nothing to ask for.
  if (!bar || !list || list.getAttribute("recover") === "auto") return;
  bar.hidden = !list.stale;
  document.getElementById("stale-note")!.hidden = !list.stale;
}

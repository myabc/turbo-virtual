import type { TurboVirtualListElement } from "turbo-virtual";

// No import of Turbo, and nothing that waits for it: a page without Turbo has the
// panel too. The panel only reads.

/** How many entries each log keeps. */
const LOG_LENGTH = 10;

// Held here and not in the panel: a panel is new after a visit to a page without one.
const requests: string[] = [];
const events: string[] = [];

let frame = 0;
let watched: TurboVirtualListElement | null = null;
const mutations = new MutationObserver(schedule);

/** Fills the status panel, and keeps it in step with the list. */
export function startStatus(): void {
  // A scroll event does not bubble. Capturing hears whichever element scrolls.
  document.addEventListener("scroll", schedule, { capture: true, passive: true });

  new PerformanceObserver((entries) => {
    for (const { name } of entries.getEntries()) {
      const url = new URL(name);
      if (url.pathname !== "/rows") continue;
      const ids = url.searchParams.get("locate");
      // A lookup goes where the pages come from, and has no offset.
      if (ids === null) log(requests, `offset ${url.searchParams.get("offset")}`);
      else log(requests, `lookup of ${ids.split(" ").length}`);
    }
  }).observe({ type: "resource", buffered: true });

  document.addEventListener("turbo-virtual:stale", (event) => {
    log(events, `stale: ${event.detail.reason}`);
  });
  document.addEventListener("turbo-virtual:error", (event) => {
    log(events, `error at offset ${event.detail.offset}`);
  });
  document.addEventListener("turbo:render", (event) => {
    log(events, `render: ${(event as CustomEvent<{ renderMethod: string }>).detail.renderMethod}`);
    watch();
  });
  document.addEventListener("turbo:frame-render", () => {
    log(events, "frame render");
    watch();
  });
  document.addEventListener("turbo:load", watch);

  watch();
}

/** Looks the list up again, as a render may have put a new element in its place. */
function watch(): void {
  const list = document.querySelector<TurboVirtualListElement>("#list");
  if (list !== watched) {
    watched = list;
    mutations.disconnect();
    // The rows, and the attributes a refresh changes.
    if (list) mutations.observe(list, { subtree: true, childList: true, attributes: true });
  }
  schedule();
}

function log(entries: string[], entry: string): void {
  entries.unshift(entry);
  entries.length = Math.min(entries.length, LOG_LENGTH);
  schedule();
}

/** Writes the panel once before the next paint, however often it is asked to. */
function schedule(): void {
  frame ||= requestAnimationFrame(write);
}

function write(): void {
  frame = 0;
  const panel = document.getElementById("status");
  if (!panel) return;
  const part = (name: string) => panel.querySelector(`[data-status="${name}"]`)!;
  const logged = (name: string, entries: string[]) => {
    part(name).replaceChildren(
      ...entries.map((entry) => {
        const item = document.createElement("li");
        item.textContent = entry;
        return item;
      }),
    );
  };
  logged("requests", requests);
  logged("events", events);

  if (!watched?.isConnected) return;
  const rows = watched.querySelectorAll("[data-turbo-virtual-list] > [id]");
  part("mounted").textContent = String(rows.length);
  part("total").textContent = String(watched.count);
  part("place").textContent = describe(watched.place);
  part("version").textContent = watched.version;
  part("stale").textContent = watched.stale ? "yes" : "no";
}

function describe(place: TurboVirtualListElement["place"]): string {
  if (!place) return "none";
  // Negative while something above the rows, such as the summary, is in view.
  const offset = Math.round(place.offset);
  return `${place.key} ${offset < 0 ? "-" : "+"}${Math.abs(offset)} px`;
}

import type { LoadErrorDetail, StaleDetail } from "./events.ts";
import type { LocateErrorDetail } from "./locations.ts";
import type { RefreshDetail } from "./refresh.ts";
import { TurboVirtualListElement } from "./turbo-virtual-list-element.ts";

export { TurboVirtualListElement };
export type { LoadErrorDetail, LocateErrorDetail, StaleDetail };
export { HttpPageSource } from "./http-page-source.ts";
export type { HttpPageSourceOptions } from "./http-page-source.ts";
export type { LocateRequest, Locations } from "./locations.ts";
export type { Page, PageRequest, PageRow, PageSource } from "./page-loader.ts";
export type { Place } from "./place.ts";
export type { RevealOptions } from "./reader-position.ts";
export type { RefreshDetail, RefreshResult } from "./refresh.ts";
export type { RowLocation } from "./row-order.ts";
export type { RevealAlign } from "./row-window.ts";

declare global {
  interface HTMLElementTagNameMap {
    "turbo-virtual-list": TurboVirtualListElement;
  }

  // They bubble, so this is also for listeners on the document or the window.
  interface GlobalEventHandlersEventMap {
    "turbo-virtual:stale": CustomEvent<StaleDetail>;
    "turbo-virtual:error": CustomEvent<LoadErrorDetail>;
    "turbo-virtual:locate-error": CustomEvent<LocateErrorDetail>;
    "turbo-virtual:refreshed": CustomEvent<RefreshDetail>;
  }
}

// Both builds, or one of them twice, can end up in a page.
if (!customElements.get("turbo-virtual-list")) {
  customElements.define("turbo-virtual-list", TurboVirtualListElement);
}

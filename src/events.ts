import type { LocateErrorDetail } from "./locations.ts";
import type { RefreshDetail } from "./refresh.ts";

/** Detail of `turbo-virtual:stale`. */
export interface StaleDetail {
  /**
   * What gave it away in a page of rows: another `version` than the list's, or other
   * `rows` than the list has at that offset.
   */
  reason: "version" | "rows";
}

/** Detail of `turbo-virtual:error`. */
export interface LoadErrorDetail {
  /** Offset of the page that failed. */
  offset: number;
  /** What its source threw. */
  error: unknown;
}

/**
 * Says that the list is out of date.
 *
 * @returns False when a listener has canceled the refresh that `recover="auto"` brings.
 */
export function reportStale(host: HTMLElement, detail: StaleDetail): boolean {
  return host.dispatchEvent(
    new CustomEvent("turbo-virtual:stale", { bubbles: true, cancelable: true, detail }),
  );
}

/** Says that the list has taken over a refresh, and what it is now. */
export function reportRefreshed(host: HTMLElement, detail: RefreshDetail): void {
  host.dispatchEvent(new CustomEvent("turbo-virtual:refreshed", { bubbles: true, detail }));
}

/** Says that rows could not be looked up by their ids. */
export function reportLocateError(host: HTMLElement, detail: LocateErrorDetail): void {
  host.dispatchEvent(new CustomEvent("turbo-virtual:locate-error", { bubbles: true, detail }));
}

/** Says that a page of rows could not be loaded. */
export function reportLoadError(host: HTMLElement, detail: LoadErrorDetail): void {
  host.dispatchEvent(new CustomEvent("turbo-virtual:error", { bubbles: true, detail }));
}

import type { TurboGlobal } from "@hotwired/turbo";

/** Turbo as a page can have it: `morphElements` came with 8.0.14. */
export type PageTurbo = Omit<TurboGlobal, "morphElements"> &
  Partial<Pick<TurboGlobal, "morphElements">>;

/** `window.Turbo`, when the page runs Turbo. */
export function pageTurbo(): PageTurbo | undefined {
  return typeof Turbo === "undefined" ? undefined : Turbo;
}

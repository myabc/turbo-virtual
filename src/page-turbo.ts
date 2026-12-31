import type { TurboGlobal } from "@hotwired/turbo";

/** `window.Turbo`, when the page runs Turbo. */
export function pageTurbo(): TurboGlobal | undefined {
  // Without Turbo, it can be null, or an element that has the id or the name "Turbo".
  const found: Partial<TurboGlobal> | null | undefined =
    typeof Turbo === "undefined" ? undefined : Turbo;
  return typeof found?.morphElements === "function" ? Turbo : undefined;
}

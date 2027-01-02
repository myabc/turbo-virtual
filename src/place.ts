import { isUnplaced, keyOf } from "./renderer.ts";
import type { Scroller } from "./scroller.ts";

/** Where the reader is: a row, and how far it is scrolled past. */
export interface Place {
  key: string;
  /** Px the row's top sits above the scroller's top edge. */
  offset: number;
}

/**
 * Where the reader is, also where nobody knows the row yet: then by the index of the
 * placeholder at the top. Never handed out: a place that others see names a row.
 */
export type ReaderPlace = Place | { index: number; offset: number; key?: never };

/**
 * Scrollers round to whole pixels, which leaves up to half of one. A little more, as a sum of
 * heights can be off in its last digits: at an exact half, two ways to work out where a row
 * ends would then disagree about whether it is in view.
 */
export const TOLERANCE = 0.501;

/** Reads the top visible row from the DOM, placeholders included. */
export function readPlace(list: HTMLElement, scroller: Scroller): ReaderPlace | null {
  const { top: edge, zoom } = scroller;
  for (const row of list.children) {
    // Nowhere on the screen, and nowhere in the order that anybody knows of.
    if (isUnplaced(row)) continue;
    const { top, bottom } = row.getBoundingClientRect();
    if ((bottom - edge) / zoom <= TOLERANCE) continue;
    const offset = (edge - top) / zoom;
    const key = keyOf(row);
    if (key !== undefined) return { key, offset };
    const index = Number(row.getAttribute("data-index") ?? Number.NaN);
    return Number.isInteger(index) ? { index, offset } : null;
  }
  return null;
}

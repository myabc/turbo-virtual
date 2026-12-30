import type { MorphOptions, TurboGlobal } from "@hotwired/turbo";
import { type PageTurbo, pageTurbo } from "./page-turbo.ts";

/** With options that Turbo hands on to Idiomorph, and that its types do not declare. */
type IdiomorphOptions = MorphOptions & { ignoreActiveValue: boolean; restoreFocus: boolean };

/** What holds something a reader enters. The value of an input that is a button is its label. */
const FIELD =
  "input:not([type=submit], [type=button], [type=reset], [type=image]), " +
  'textarea, select, [contenteditable]:not([contenteditable="false" i])';

/** Whether `element` holds something a reader enters. */
export function isField(element: Element | null): boolean {
  // By the prototype: a form can have a control of this name.
  return element !== null && Element.prototype.matches.call(element, FIELD);
}

/** The one test for a morph: what may be updated, and how, have to agree on it. */
function hasMorph(turbo: PageTurbo | undefined): turbo is TurboGlobal {
  return typeof turbo?.morphElements === "function";
}

/**
 * Whether focus inside a row can hold back its update, so that focus leaving it matters.
 * Without a morph it can: the update replaces the elements in the row. Asked each time, as
 * the page can load Turbo late.
 */
export function focusHoldsUpdates(): boolean {
  return !hasMorph(pageTurbo());
}

/**
 * Gives `row` the content of `next`: by a morph, which keeps the elements inside it, or by
 * replacing them when the page has none.
 *
 * @returns Whether a morph may have put another element in the place of `row`.
 */
export function updateRow(row: HTMLElement, next: HTMLElement): boolean {
  const turbo = pageTurbo();
  if (!hasMorph(turbo)) {
    row.replaceChildren(...next.childNodes);
    return false;
  }
  // Turbo hands the options on to Idiomorph, which then leaves the value of the active
  // element alone, and its children with it: so only for a field of this row, or a row
  // that has or gets focus would not be updated at all.
  // https://github.com/bigskysoftware/idiomorph#form-fields
  const active = document.activeElement;
  const options: IdiomorphOptions = {
    ignoreActiveValue: row.contains(active) && isField(active),
    // It throws where the new control has no text selection. `PinnedRows` restores focus.
    restoreFocus: false,
  };
  // By the tag: a morph keeps the element only when that is the same.
  const isReplaced = row.localName !== next.localName;
  turbo.morphElements(row, next, options);
  return isReplaced;
}

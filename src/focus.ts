import { keyOf } from "./renderer.ts";

// What may take focus, not what does: each is tried. One list for recording a position
// in a row and for finding it again, so that both count alike.
const FOCUSABLE =
  "a[href], area[href], button, input, select, textarea, summary, iframe, " +
  "audio[controls], video[controls], [contenteditable], [tabindex]";

/** What has a `focus` method: an HTML, SVG or MathML element. */
type Focusable = Element & HTMLOrSVGElement;

/** Which element of which row has focus. */
export interface FocusRecord {
  key: string;
  /** Position among the row and its focusable descendants. */
  nth: number;
  element: Element;
}

/** The focused element, when it is in a row of `list`. */
export function captureFocus(list: HTMLElement): FocusRecord | null {
  const element = list.ownerDocument.activeElement;
  const row = element && rowOf(list, element);
  if (!element || !row) return null;
  // Any element, as the one with focus need not be among them.
  const targets: readonly Element[] = focusTargets(row);
  const key = keyOf(row);
  // In a row that nobody knows there is nothing to bring focus back to.
  if (key === undefined) return null;
  return { key, nth: targets.indexOf(element), element };
}

/**
 * Focuses what `record` describes, without scrolling.
 *
 * @param sameRow - False when `row` only stands in for the recorded one. Then the row is
 * focused, or the first element in it that takes focus when the row cannot.
 */
export function restoreFocus(row: HTMLElement, record: FocusRecord, sameRow: boolean): void {
  const doc = row.ownerDocument;
  if (sameRow) {
    const targets = focusTargets(row);
    const { element, nth } = record;
    const kept = row.contains(element) ? (element as Focusable) : null;
    const sameId = targets.find((target) => element.id !== "" && target.id === element.id);
    // What had focus, or what is in its place. If that no longer takes focus, as a button
    // that is now disabled, then the row or the first element in it that does.
    focusFirst(doc, [...new Set([kept ?? sameId ?? targets[nth] ?? row, ...targets])]);
  } else if (doc.activeElement === record.element) {
    // Focus has left the list with its row, and stays there unless this row can hold it.
    focusFirst(doc, [row]);
  } else {
    focusRow(row);
  }
}

/** Focuses `row`, or the first element in it that takes focus when it cannot, without scrolling. */
export function focusRow(row: HTMLElement): void {
  focusFirst(row.ownerDocument, focusTargets(row));
}

/**
 * Focuses the first of `targets` that takes focus. Trying is the only test that knows of
 * everything that keeps an element from it: `disabled`, `inert`, `display: none`, a
 * hidden input.
 */
function focusFirst(doc: Document, targets: readonly Focusable[]): void {
  for (const target of targets) {
    if (doc.activeElement === target) {
      // Nothing to try on one that is losing focus.
      if (isLosingFocus(target)) continue;
      return;
    }
    if (takesFocus(doc, target)) return;
  }
}

/**
 * Whether the browser is about to take focus from `element`. It still names an element
 * as the active one for a while after that has been disabled, hidden or made inert.
 */
function isLosingFocus(element: Element): boolean {
  // By the prototype, as in `takesFocus`: a form can have controls of these names.
  // oxlint-disable-next-line typescript/unbound-method -- called on `element` below
  const { matches, closest, checkVisibility } = Element.prototype;
  if (matches.call(element, ":disabled") || closest.call(element, "[inert]")) return true;
  // Not in every browser that the element runs in. Without the option, `visibility: hidden`
  // does not count; older browsers know it by its first name.
  const visibility = { visibilityProperty: true, checkVisibilityCSS: true };
  // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- undefined where the method is missing
  return checkVisibility?.call(element, visibility) === false;
}

/**
 * Tries to focus `target`, and answers whether it got focus, also when a listener has
 * passed focus on since, or given it back to what had it.
 */
function takesFocus(doc: Document, target: Focusable): boolean {
  const before = doc.activeElement;
  let focused = false;
  const note = () => {
    focused = true;
  };
  // Not the methods as `target` has them: a form has its controls as properties, and one
  // named `focus` stands in the method's place. Other elements keep their own, as an
  // SVG element with a `tabindex` is no HTML element.
  // oxlint-disable-next-line typescript/unbound-method -- called on `target` below
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  // oxlint-disable-next-line typescript/unbound-method -- called on `target` below
  const focus = target instanceof HTMLFormElement ? HTMLElement.prototype.focus : target.focus;
  addEventListener.call(target, "focus", note);
  try {
    focus.call(target, { preventScroll: true });
  } finally {
    removeEventListener.call(target, "focus", note);
  }
  // A document that has no focus itself moves it without an event. A listener cannot
  // have given it back then.
  return focused || doc.activeElement !== before;
}

/** The row of `list` that `node` is in, or is. */
export function rowOf(list: HTMLElement, node: Node): HTMLElement | null {
  const row = [...list.children].find((candidate) => candidate.contains(node));
  return (row as HTMLElement | undefined) ?? null;
}

function focusTargets(row: HTMLElement): Focusable[] {
  return [row, ...row.querySelectorAll<Focusable>(FOCUSABLE)];
}

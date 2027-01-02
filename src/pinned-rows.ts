import { captureFocus, type FocusRecord, focusRow, restoreFocus, rowOf } from "./focus.ts";
import { isUnplaced, keyOf } from "./renderer.ts";
import { focusHoldsUpdates } from "./row-update.ts";

export const DEFAULT_PIN = ":focus-within, [data-turbo-virtual-pin]";

/** What {@link PinnedRows} needs to know of the list. */
export interface PinnedRowsOptions {
  /** Whether the list is not being shown. */
  isHidden: () => boolean;
  isPlaceholder: (row: Element) => boolean;
  /** Whether a row's content cannot be had: then focus is given up for it. */
  isUnavailable: (key: string) => boolean;
  /** Called when the list has to be rendered again. */
  onChange: () => void;
}

/** Focus to bring back, and the row to bring it to. */
export interface PendingFocus {
  /** The recorded row, or its neighbor once that has left the list. */
  key: string;
  record: FocusRecord;
}

/**
 * The rows of a list that have to stay mounted, and the one among them that is held.
 * The only one to put focus on a row.
 */
export class PinnedRows {
  selector: string;
  readonly #list: HTMLElement;
  readonly #options: PinnedRowsOptions;
  #keys: ReadonlySet<string> = new Set();
  /**
   * A row that is pinned though it has no focus, and not because the reader left it,
   * until focus next enters the list. Counts from the next update.
   */
  #held: string | null = null;
  /** The pinned row that still had the active element when its document lost focus. */
  #blurred: { row: HTMLElement; focusSelector: string | null; hidden: boolean } | null = null;
  /** A row whose children could not be replaced because one of them had focus. */
  #deferred: string | null = null;
  /** Carried over a refresh, and still to be placed when its row has yet to load. */
  #focus: PendingFocus | null = null;

  constructor(list: HTMLElement, selector: string, options: PinnedRowsOptions) {
    this.#list = list;
    this.selector = selector;
    this.#options = options;
  }

  /** The rows the window has to keep in the DOM, as of the last {@link PinnedRows.update}. */
  get staysMounted(): ReadonlySet<string> {
    return this.#keys;
  }

  /**
   * The rows that are pinned now, read from the DOM. Changes nothing. Also those that are
   * kept without a place: they are not mounted, and must not be lost all the same.
   */
  get current(): ReadonlySet<string> {
    const keys = pinnedKeys(this.#list, this.selector, true);
    if (this.#held !== null) keys.add(this.#held);
    return keys;
  }

  /** The row that focus is on its way to, whose position has to last until it is mounted. */
  get awaitsFocus(): string | null {
    return this.#focus?.key ?? null;
  }

  /** Lets go of rows that are no longer in the list: nothing is held for them. */
  release(keys: Iterable<string>): void {
    for (const key of keys) {
      if (this.#held === key) this.#held = null;
      if (this.#deferred === key) this.#deferred = null;
    }
  }

  /** Whether the row `key` is held, and so has to be left as it is. */
  isHeld(key: string): boolean {
    return key === this.#held || key === this.#deferred;
  }

  /** Works the pinned rows out from the DOM. Answers whether they have changed. */
  update(): boolean {
    const blurred = this.#blurred;
    if (blurred?.hidden) {
      // A script may have dropped the pin while renders were suspended.
      if (this.#canHold(blurred.row, blurred.focusSelector)) {
        this.#held = keyOf(blurred.row) ?? null;
      }
      this.#blurred = null;
    } else if (blurred && !blurred.row.contains(this.#list.ownerDocument.activeElement)) {
      this.#blurred = null;
    }
    const before = this.#keys;
    this.#keys = this.#read();
    return !sameKeys(before, this.#keys);
  }

  /** A background document can lose its active element to hiding without another focusout. */
  holdWhenHidden(): void {
    if (!this.#blurred) return;
    const { row, focusSelector } = this.#blurred;
    if (this.#canHold(row, focusSelector)) this.#blurred.hidden = true;
    else this.#blurred = null;
  }

  #canHold(row: HTMLElement, focusSelector: string | null): boolean {
    if (row.parentElement !== this.#list) return false;
    // A custom selector that stopped matching at blur can have other conditions
    // we can no longer check separately, as in .editing:focus-within.
    if (focusSelector !== this.selector && !row.matches(this.selector)) return false;
    const { activeElement, body } = this.#list.ownerDocument;
    return activeElement === body || row.contains(activeElement);
  }

  /**
   * From now on, calls `onChange` when the pinned rows may no longer be what they were
   * at the last update.
   *
   * @param signal - Ends all listening.
   */
  observe(signal: AbortSignal): void {
    const { isHidden, onChange } = this.#options;
    const check = () => {
      if (!sameKeys(this.#keys, this.#read())) onChange();
    };
    // Focus alone can have held back an update even if the row stays pinned.
    const focusLeftRow = () => {
      if (focusHoldsUpdates(this.#list.ownerDocument)) onChange();
      else check();
    };
    this.#list.addEventListener(
      "focusin",
      ({ target, relatedTarget }) => {
        this.#blurred = null;
        this.#held = null;
        // Only from another row: within its own, what was typed would be lost to the update.
        // Not known when what had focus is gone. The update then waits for the next render.
        const from = relatedTarget && rowOf(this.#list, relatedTarget as Node);
        if (from && from !== rowOf(this.#list, target as Node)) focusLeftRow();
        else check();
      },
      { signal },
    );
    this.#list.addEventListener(
      "focusout",
      ({ target, relatedTarget }) => {
        const row = rowOf(this.#list, target as Node);
        const key = row ? keyOf(row) : undefined;
        const isPinned = key !== undefined && this.#keys.has(key);
        const doc = this.#list.ownerDocument;
        if (row && doc.activeElement === target && !doc.hasFocus() && isPinned) {
          // The default pins on focus even when an explicit pin masks the loss of
          // :focus-within at window blur. For a custom selector, infer it from the loss.
          const pinsOnFocus = this.selector === DEFAULT_PIN || !row.matches(this.selector);
          this.#blurred = { row, focusSelector: pinsOnFocus ? this.selector : null, hidden: false };
        }
        if (isHidden() && isPinned) this.#held = key;
        // Focus moving inside the list is judged on arrival: in between, no row has
        // it, and a row that is only passed through would be updated.
        else if (!this.#list.contains(relatedTarget as Node | null)) focusLeftRow();
      },
      { signal },
    );
    // A background tab can delay resize callbacks until focus has fallen back
    // to body, or skip them altogether. Check at the mutation that hides the host.
    const visibility = new MutationObserver(() => {
      if (this.#blurred && isHidden()) this.holdWhenHidden();
    });
    const host = this.#list.parentElement;
    if (host) visibility.observe(host, { attributes: true });
    signal.addEventListener("abort", () => visibility.disconnect());
    const attributes = new MutationObserver(check);
    attributes.observe(this.#list, { attributes: true, subtree: true });
    signal.addEventListener("abort", () => attributes.disconnect());
  }

  /**
   * Runs the pass that updates the rows, and puts focus back in its row when the pass
   * took it: by removing what had it, or by leaving it unable to keep focus. Not after a
   * pass that answers null, as it was not finished.
   */
  updating<T extends { rows: ReadonlyMap<string, HTMLElement> } | null>(update: () => T): T {
    const captured = captureFocus(this.#list);
    // An update that waited for a control must keep waiting while its row
    // has focus. The control may already be gone by the time focus arrives.
    if (!captured || !focusHoldsUpdates(this.#list.ownerDocument)) this.#deferred = null;
    else if (captured.element.parentElement !== this.#list) this.#deferred = captured.key;
    else if (captured.key !== this.#deferred) this.#deferred = null;

    // Focus has gone elsewhere in the list: what a refresh carries is no longer wanted,
    // and this pass can take the focus there is. Gone out of the list, `afterRender` sees to it.
    if (captured && captured.element !== this.#focus?.record.element) {
      // Its row was held for it, and nothing else would let go of the row.
      if (this.#focus && this.#held === this.#focus.key) this.#held = null;
      this.#focus = null;
    }
    // Focus that a refresh carries is brought back after the render, by `afterRender`.
    const record = this.#focus ? null : captured;
    const result = update();
    if (!record || !result) return result;
    // Elsewhere by now: a listener has moved it, and there it stays.
    if (hasMovedOn(this.#list.ownerDocument, record)) return result;
    const row = result.rows.get(record.key);
    if (row && !this.#options.isPlaceholder(row)) restoreFocus(row, record, true);
    return result;
  }

  /** Focuses `row` for a reveal, or the first element in it that takes focus when it cannot. */
  focus(row: HTMLElement): void {
    focusRow(row);
  }

  /**
   * The focus to carry over a refresh that is about to change the list: what has it now,
   * or else what is still on its way from an earlier one.
   */
  capture(): PendingFocus | null {
    const record = captureFocus(this.#list);
    return record ? { key: record.key, record } : this.#focus;
  }

  /**
   * Has `focus` brought to its row over the next renders. Call once the keys have
   * changed, with the row that is in the new list. Null drops what was on its way.
   */
  carry(focus: PendingFocus | null): void {
    // Held to take the focus that was on its way, and still to load. Any other row that is
    // held can have a draft in it.
    const held = [...this.#list.children].find((row) => keyOf(row) === this.#held);
    if (!held || this.#options.isPlaceholder(held)) this.#held = null;
    this.#focus = focus;
    // Moving a row can blur it, and once unpinned it would be updated.
    if (focus && this.#keys.has(focus.key)) this.#held = focus.key;
  }

  /** Call after a render, with the mounted rows. */
  afterRender(rows: ReadonlyMap<string, HTMLElement>): void {
    if (!this.#focus) return;
    const { isPlaceholder, isUnavailable, onChange } = this.#options;
    const { key, record } = this.#focus;
    const row = rows.get(key);
    const movedOn = hasMovedOn(this.#list.ownerDocument, record);
    if (!movedOn && !row) {
      if (this.#held === key) return;
      this.#held = key;
      onChange();
      return;
    }
    const isReady = row !== undefined && !isPlaceholder(row);
    if (!movedOn && !isReady && !isUnavailable(key)) return;

    this.#focus = null;
    this.#held = null;
    if (!movedOn && isReady) restoreFocus(row, record, key === record.key);
    onChange();
  }

  #read(): Set<string> {
    const keys = pinnedKeys(this.#list, this.selector);
    if (this.#held !== null) keys.add(this.#held);
    return keys;
  }
}

/** Whether focus is on something other than what `record` was taken from, and not lost. */
function hasMovedOn(doc: Document, record: FocusRecord): boolean {
  // The frame can be left with only its body active when focus went to the parent.
  const frame = doc.defaultView?.frameElement;
  if (frame && !doc.hasFocus()) {
    // A shadow host can stand in for the frame in the parent document.
    const root = frame.getRootNode();
    if (!("activeElement" in root) || root.activeElement !== frame) return true;
  }
  const active = doc.activeElement;
  return active !== null && active !== doc.body && active !== record.element;
}

/**
 * Keys of the rows of `list` that match `selector`.
 *
 * @param withUnplaced - Whether to count rows that are kept aside until somebody knows
 * where they go. They stay without being mounted.
 */
function pinnedKeys(list: HTMLElement, selector: string, withUnplaced = false): Set<string> {
  const keys = new Set<string>();
  for (const row of list.children) {
    // A placeholder that nobody knows the row of is no row to pin.
    const counts = withUnplaced || !isUnplaced(row);
    const key = counts && row.matches(selector) ? keyOf(row) : undefined;
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

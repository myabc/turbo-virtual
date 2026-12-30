import { captureFocus, type FocusRecord, focusRow, restoreFocus, rowOf } from "./focus.ts";
import { keyOf } from "./renderer.ts";
import { focusHoldsUpdates, isField } from "./row-update.ts";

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

// What an application puts on a row that is to be left as it is.
const PINNED = "data-turbo-virtual-pin";

/**
 * The rows of a list that have to stay mounted, and those that have to stay as they are.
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
   * Whether a row's content must be left alone, as of now: a row the application pinned,
   * one that is held, and one whose update would replace what has focus. Focus alone
   * keeps a row mounted, and no more: what a reader enters is kept by the update itself.
   */
  staysAsIs(key: string): boolean {
    if (key === this.#held) return true;
    // A real row has its key as id.
    const row = this.#list.querySelector(`:scope > #${CSS.escape(key)}`);
    if (!row) return false;
    if (row.hasAttribute(PINNED)) return true;
    if (!focusHoldsUpdates()) return false;
    // Its children are replaced: what has focus among them, or what is typed into the row.
    const active = document.activeElement;
    return active === row ? isField(row) : row.contains(active);
  }

  /** Works the pinned rows out from the DOM. Answers whether they have changed. */
  update(): boolean {
    const before = this.#keys;
    this.#keys = this.#read();
    return !sameKeys(before, this.#keys);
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
    // Without a morph, focus alone can have kept a row from its update, also one that
    // stays pinned.
    const focusLeftRow = () => {
      if (focusHoldsUpdates()) onChange();
      else check();
    };
    this.#list.addEventListener(
      "focusin",
      ({ target, relatedTarget }) => {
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
        const key = keyOf(rowOf(this.#list, target as Node) ?? this.#list);
        if (isHidden() && this.#keys.has(key)) this.#held = key;
        // Focus moving inside the list is judged on arrival: in between, no row has
        // it, and a row that is only passed through would be updated.
        else if (!this.#list.contains(relatedTarget as Node | null)) focusLeftRow();
      },
      { signal },
    );
    const attributes = new MutationObserver(check);
    attributes.observe(this.#list, { attributes: true, subtree: true });
    signal.addEventListener("abort", () => attributes.disconnect());
  }

  /**
   * Runs the pass that updates the rows, and puts focus back in its row when the pass
   * took it: by removing what had it, or by leaving it unable to keep focus.
   */
  updating<T extends { rows: ReadonlyMap<string, HTMLElement> }>(update: () => T): T {
    const captured = captureFocus(this.#list);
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
    if (!record) return result;
    // Elsewhere by now: a listener has moved it, and there it stays.
    if (hasMovedOn(record)) return result;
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
    const movedOn = hasMovedOn(record);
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
function hasMovedOn(record: FocusRecord): boolean {
  const active = document.activeElement;
  return active !== null && active !== document.body && active !== record.element;
}

/** Keys of the rows of `list` that match `selector`. */
function pinnedKeys(list: HTMLElement, selector: string): Set<string> {
  return new Set([...list.children].filter((row) => row.matches(selector)).map(keyOf));
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

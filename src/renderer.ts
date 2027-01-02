import { mayUpdate, updateRow } from "./row-update.ts";

/** A row to mount and its position, in px from the top of the scroller's content. */
export interface RenderItem {
  /** Undefined for a row that nobody knows yet: only where it is. */
  key: string | undefined;
  index: number;
  start: number;
  end: number;
  size: number;
}

/** What a render left in the list, and what it took out. */
export interface RenderResult {
  /** Every mounted row that is known, by key, placeholders included. */
  rows: ReadonlyMap<string, HTMLElement>;
  /** Keys that were mounted before this render and no longer are. */
  removed: string[];
  /**
   * Indexes where a row with content has taken the place of a placeholder: one that nobody
   * knew the row of, or one whose row was known and had no content yet.
   */
  identified: number[];
}

// An attribute, not a record: it has to survive in a snapshot of the page.
const PLACEHOLDER = "data-turbo-virtual-placeholder";

// Marks the ARIA attributes as ours, so that the server's own are left alone.
const ANNOUNCED = "data-turbo-virtual-announced";

// Styles of the list that are ours; the rest of its attributes are the server's.
const PADDING = ["padding-top", "padding-bottom", "min-height"];
const LAYOUT = ["box-sizing", ...PADDING];

// Marks a list that a renderer has rendered: what is in it is not the server's slice.
const RENDERED = "data-turbo-virtual-rendered";

// Marks a row that is kept in the list while nobody knows where in the order it is, with
// the `display` of its own style for a value. An attribute, so that a snapshot of the
// page has the row as hidden as the page had it, and can show it as it was.
const UNPLACED = "data-turbo-virtual-unplaced";

/** Whether `row` is kept in the list without a place in it: see {@link setAside}. */
export function isUnplaced(row: Element): boolean {
  return row.hasAttribute(UNPLACED);
}

/**
 * Keeps `row` in the list, hidden and out of its flow, until {@link bringBack}: it holds
 * what must not be lost, and nobody knows yet where in the order it is. No renderer
 * takes it out or counts it meanwhile.
 */
export function setAside(row: HTMLElement): void {
  if (isUnplaced(row)) return;
  const { style } = row;
  const priority = style.getPropertyPriority("display");
  row.setAttribute(UNPLACED, `${style.getPropertyValue("display")}${priority && " !important"}`);
  style.setProperty("display", "none", "important");
}

/** Shows a row again that was {@link setAside}, as its own style would have it. */
export function bringBack(row: HTMLElement): void {
  const own = row.getAttribute(UNPLACED);
  if (own === null) return;
  row.removeAttribute(UNPLACED);
  const value = own.replace(/ !important$/, "");
  if (value === "") row.style.removeProperty("display");
  else row.style.setProperty("display", value, own === value ? "" : "important");
  if (row.getAttribute("style") === "") row.removeAttribute("style");
}

/**
 * The HTML of `row` as it is when it is shown. One that was {@link setAside} stays hidden:
 * it is read from a copy. That is made in a document of its own, where no custom element
 * in the row is built a second time.
 */
export function shownHtml(row: HTMLElement): string {
  if (!isUnplaced(row)) return row.outerHTML;
  const copy = document.implementation.createHTMLDocument("").importNode(row, true);
  bringBack(copy);
  return copy.outerHTML;
}

const placeholderKeys = new WeakMap<Element, string>();
/** Where a placeholder stands that nobody knows the row of, and in which order that was. */
const placeholderPositions = new WeakMap<Element, { index: number; order: number }>();

/** The key of a mounted row or placeholder; undefined for a placeholder nobody knows the row of. */
export function keyOf(row: Element): string | undefined {
  const key = placeholderKeys.get(row);
  if (key !== undefined) return key;
  return row.hasAttribute(PLACEHOLDER) ? undefined : row.id;
}

// What a mounted element stands for: a row by its key, or a position in the order. Apart,
// so that a row with the id "451" is never taken for the unknown row at index 451.
const byKey = (key: string): string => `k:${key}`;
const byIndex = (index: number): string => `i:${index}`;
const identityOf = (item: RenderItem): string =>
  item.key === undefined ? byIndex(item.index) : byKey(item.key);

/** Mounts rows in a list in normal flow, standing in for the rest with padding. */
export class Renderer {
  readonly #list: HTMLElement;
  readonly #placeholder: Element | null;
  /** The HTML each real row was built from or last updated to. */
  readonly #html = new WeakMap<Element, string>();
  /** Remembered, as a render can leave no row to read it from. */
  #rowTag: string;
  readonly #announcedSize: () => number | null;
  /** Counts the orders the list has had: a position in an earlier one is none in this. */
  #order = 0;

  /**
   * @param list - Its element children are the rows.
   * @param placeholder - Its first element stands in for rows without HTML.
   * @param announcedSize - Answers the number of all rows when their positions are to
   * be written as ARIA attributes, else null.
   */
  constructor(
    list: HTMLElement,
    placeholder: HTMLTemplateElement | null,
    announcedSize: () => number | null = () => null,
  ) {
    this.#announcedSize = announcedSize;
    this.#list = list;
    this.#placeholder = placeholder?.content.firstElementChild ?? null;
    this.#rowTag =
      list.firstElementChild?.localName ?? (list.matches("ul, ol, menu") ? "li" : "div");
  }

  /**
   * Mounts exactly `items`, in order, in normal flow.
   *
   * @param total - Height of the whole list.
   * @param margin - The list's offset inside the scroller.
   * @param html - Answers a row's HTML, or undefined to show a placeholder.
   * @param isHeld - Answers true for a row that is held, and so has to be left as it is.
   * @param signal - Aborts when the application takes the list out, which it can do from
   *   any change to a row. A list that was moved then already has the rows of its new start.
   * @returns Null when `signal` has aborted.
   */
  render(
    items: readonly RenderItem[],
    total: number,
    margin: number,
    html: (key: string) => string | undefined,
    isHeld: (key: string) => boolean,
    signal: AbortSignal,
  ): RenderResult | null {
    const { style } = this.#list;
    // First, so that the scroll position is not clamped while rows change.
    this.reserve(total);
    const size = this.#announcedSize();

    const { mounted, removed, vacated } = this.#removeUnwanted(
      new Set(items.map(identityOf)),
      signal,
    );
    const rows = new Map<string, HTMLElement>();
    const identified: number[] = [];
    const active = "moveBefore" in this.#list ? document.activeElement : null;
    let cursor = this.#list.firstElementChild;
    let previousEnd = items[0]?.start ?? margin;
    for (const item of items) {
      if (signal.aborted) return null;
      const { key } = item;
      const content = key === undefined ? undefined : html(key);
      let row = mounted.get(identityOf(item));
      let isFilled = vacated.has(item.index);
      if (row && key !== undefined && content !== undefined) {
        if (this.isPlaceholder(row)) {
          if (cursor === row) cursor = row.nextElementSibling;
          row.remove();
          row = undefined;
          // Named before its content came, as by a page that a change to the row overtook.
          isFilled = true;
        } else if (!isHeld(key) && mayUpdate(row)) {
          const updated = this.#update(row, content);
          if (cursor === row) cursor = updated;
          row = updated;
        } else if (!this.#html.has(row)) {
          // From the server's markup, and about to carry our traces.
          this.#html.set(row, row.outerHTML);
        }
      }
      if (!row && content !== undefined && isFilled) identified.push(item.index);
      row ??= content === undefined ? this.#buildPlaceholder(item) : this.#build(content);
      // By its update, or as a custom element that has just been built.
      if (signal.aborted) return null;

      // Chromium can scroll to a focused row moved with moveBefore. Leave it in
      // place and put the remaining rows after it, including any that preceded it.
      if (cursor === row || (active && row.contains(active))) {
        cursor = row.nextElementSibling;
      } else this.#place(row, cursor);
      if (signal.aborted) return null;

      row.setAttribute("data-index", String(item.index));
      // Every time, as a row that stays mounted can move and a morph drops the attributes.
      if (size === null) this.#unannounce(row);
      else this.#announce(row, item.index, size);
      setMarginTop(row, item.start - previousEnd);
      if (this.isPlaceholder(row)) row.style.height = `${item.size}px`;
      previousEnd = item.end;
      if (key !== undefined) rows.set(key, row);
    }
    if (signal.aborted) return null;

    style.paddingTop = `${(items[0]?.start ?? margin) - margin}px`;
    style.paddingBottom = `${Math.max(0, total - (previousEnd - margin))}px`;
    return { rows, removed, identified };
  }

  /** Marks the list as rendered, which stays through a snapshot of the page. */
  mark(): void {
    this.#list.setAttribute(RENDERED, "");
  }

  /** Call when the rows in the list are the server's again, as markup for another list is. */
  unmark(): void {
    this.#list.removeAttribute(RENDERED);
  }

  /** Whether a renderer has rendered the list, this one or one before a snapshot was taken. */
  get isMarked(): boolean {
    return this.#list.hasAttribute(RENDERED);
  }

  /** Call when the order of the rows has changed: no placeholder stands where it stood. */
  forgetPositions(): void {
    this.#order++;
  }

  /** Makes the list at least `total` px high, so that it can be scrolled that far. */
  reserve(total: number): void {
    this.#list.style.minHeight = `${total}px`;
  }

  /** Whether `row` stands in for a row whose HTML is not loaded. */
  isPlaceholder(row: Element): boolean {
    return row.hasAttribute(PLACEHOLDER);
  }

  /**
   * Removes everything a renderer wrote: placeholders, padding, `min-height`,
   * margins, `data-index` and position attributes. Works on markup restored from a
   * snapshot too.
   *
   * @returns Whether any row carried such traces.
   */
  clear(): boolean {
    let found = false;
    for (const row of this.#rows()) {
      if (this.isPlaceholder(row)) {
        row.remove();
        found = true;
      } else if (row.hasAttribute("data-index")) {
        row.removeAttribute("data-index");
        this.#unannounce(row);
        setMarginTop(row, 0);
        found = true;
      }
    }
    for (const property of PADDING) this.#list.style.removeProperty(property);
    return found;
  }

  /** Gives the list the attributes of `next`, the server's new one, but keeps our layout. */
  adoptAttributes(next: Element): void {
    const list = this.#list;
    const layout = LAYOUT.map((name) => [name, list.style.getPropertyValue(name)] as const);
    for (const name of list.getAttributeNames()) {
      if (name !== RENDERED && !next.hasAttribute(name)) list.removeAttribute(name);
    }
    for (const name of next.getAttributeNames()) {
      const value = next.getAttribute(name)!;
      if (list.getAttribute(name) !== value) list.setAttribute(name, value);
    }
    for (const [name, value] of layout) if (value) list.style.setProperty(name, value);
  }

  #announce(row: Element, index: number, size: number): void {
    row.setAttribute(ANNOUNCED, "");
    if (this.isPlaceholder(row)) {
      row.setAttribute("aria-hidden", "true");
    } else {
      row.setAttribute("aria-setsize", String(size));
      row.setAttribute("aria-posinset", String(index + 1));
    }
  }

  #unannounce(row: Element): void {
    if (!row.hasAttribute(ANNOUNCED)) return;
    row.removeAttribute(ANNOUNCED);
    const ours = this.isPlaceholder(row) ? ["aria-hidden"] : ["aria-setsize", "aria-posinset"];
    for (const name of ours) row.removeAttribute(name);
  }

  #rows(): HTMLElement[] {
    return [...this.#list.children] as HTMLElement[];
  }

  /**
   * @param wanted - What is to stay, each named as `identityOf` names it.
   * @returns What stayed, by those names; the keys of rows taken out; and the indexes
   * where a placeholder stood that nobody knew the row of.
   */
  #removeUnwanted(
    wanted: ReadonlySet<string>,
    signal: AbortSignal,
  ): {
    mounted: Map<string, HTMLElement>;
    removed: string[];
    vacated: Set<number>;
  } {
    const mounted = new Map<string, HTMLElement>();
    const removed: string[] = [];
    const vacated = new Set<number>();
    for (const row of this.#rows()) {
      if (signal.aborted) break;
      // Kept for what is in it, until somebody knows where it goes.
      if (isUnplaced(row)) continue;
      const key = keyOf(row);
      const position = key === undefined ? placeholderPositions.get(row) : undefined;
      // One from a snapshot, or from another order, stands for nothing.
      const index = position?.order === this.#order ? position.index : undefined;
      const identity = key !== undefined ? byKey(key) : index !== undefined ? byIndex(index) : null;
      if (identity !== null && wanted.has(identity) && !mounted.has(identity)) {
        mounted.set(identity, row);
      } else {
        row.remove();
        if (key !== undefined && !wanted.has(byKey(key))) removed.push(key);
        if (index !== undefined) vacated.add(index);
      }
    }
    return { mounted, removed, vacated };
  }

  #build(html: string): HTMLElement {
    const row = buildRow(html);
    this.#html.set(row, html);
    this.#rowTag = row.localName;
    return row;
  }

  #buildPlaceholder({ key, index }: RenderItem): HTMLElement {
    const row = (this.#placeholder?.cloneNode(true) ??
      document.createElement(this.#rowTag)) as HTMLElement;
    row.removeAttribute("id");
    row.setAttribute(PLACEHOLDER, "");
    row.style.boxSizing = "border-box";
    if (key !== undefined) placeholderKeys.set(row, key);
    else placeholderPositions.set(row, { index, order: this.#order });
    return row;
  }

  #update(row: HTMLElement, html: string): HTMLElement {
    // A row the server rendered inline has no record yet, nor any trace of ours.
    const current = this.#html.get(row) ?? row.outerHTML;
    this.#html.set(row, html);
    if (current === html) return row;
    const next = buildRow(html);
    return updateRow(row, next) ? this.#replacementOf(row, html) : row;
  }

  /** The row that a morph has put in the place of `row`, or `row` when it has not. */
  #replacementOf(row: HTMLElement, html: string): HTMLElement {
    const replacement = this.#rows().find((other) => other !== row && other.id === row.id);
    if (!replacement) return row;
    // Still there when a listener has canceled its morph. By then the morph has moved
    // what has an id in it to the new row.
    row.remove();
    this.#html.set(replacement, html);
    this.#rowTag = replacement.localName;
    return replacement;
  }

  #place(row: HTMLElement, before: Element | null): void {
    // Unlike insertBefore, moveBefore keeps focus and other state in the row.
    if (row.isConnected && "moveBefore" in this.#list) this.#list.moveBefore(row, before);
    else this.#list.insertBefore(row, before);
  }
}

/** Builds a row from its HTML. Answers null when there is no element in it. */
export function parseRow(html: string): HTMLElement | null {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content.firstElementChild as HTMLElement | null;
}

/** Builds a row from HTML that is known to hold one. */
function buildRow(html: string): HTMLElement {
  const row = parseRow(html);
  if (!row) throw new TypeError("Row HTML has no element");
  return row;
}

function setMarginTop(row: HTMLElement, margin: number): void {
  if (margin > 0) {
    row.style.marginTop = `${margin}px`;
  } else if (row.style.marginTop !== "") {
    row.style.marginTop = "";
    if (row.getAttribute("style") === "") row.removeAttribute("style");
  }
}

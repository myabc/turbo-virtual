import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  observeWindowOffset,
  observeWindowRect,
  type Range,
  Virtualizer,
  type VirtualizerOptions,
  windowScroll,
} from "@tanstack/virtual-core";
import { isUnplaced, type RenderItem } from "./renderer.ts";
import { RowHeights } from "./row-height.ts";
import type { RowOrder } from "./row-order.ts";
import type { Scroller } from "./scroller.ts";

const OVERSCAN = 5;

type ScrollTarget = Scroller["target"];
// Rows are laid out by index: what a row is, the order answers when it is mounted.
type ListVirtualizer = Virtualizer<ScrollTarget, HTMLElement, number>;
type ListOptions = VirtualizerOptions<ScrollTarget, HTMLElement, number>;

/** One function for good: virtual-core takes another for other rows, and lays all out again. */
const indexAsKey = (index: number): number => index;

/** What {@link RowWindowDelegate.mount} left in the list. */
export interface MountOutput {
  /** Every mounted row that is known, by key, placeholders included. */
  rows: ReadonlyMap<string, HTMLElement>;
  /** Mounted non-placeholder rows whose heights should be measured. */
  measure: Iterable<HTMLElement>;
  /** Indexes where a row with content has taken the place of a placeholder nobody knew the row of. */
  identified?: readonly number[];
  /**
   * True while a place is being restored: mounting rows can clamp the scroll
   * offset or move focus, which must not count as the reader taking over.
   */
  holdPlace?: boolean;
}

/** Where in the viewport to put a revealed row. */
export type RevealAlign = "start" | "center" | "end";

/** What {@link RowWindow} reports to {@link RowWindowDelegate.onScroll}. */
export interface ScrollNotice {
  /** Whether the scroller moved by more than 1 px since it was last settled. */
  moved: boolean;
  /** Whether this came from a browser scroll event or a catch-up ahead of a change. */
  source: "event" | "catchUp";
}

/** How {@link RowWindow} coordinates each render pass with the rest of the element. */
export interface RowWindowDelegate {
  /**
   * Mounts `items` into the list and returns the mounted rows, or null when the application
   * has taken the list out meanwhile.
   */
  mount(items: readonly RenderItem[], totalSize: number, scrollMargin: number): MountOutput | null;
  /** Called once a render pass converges without triggering another pass. */
  settled(items: readonly RenderItem[], rows: ReadonlyMap<string, HTMLElement>): void;
  /** Re-reads pins before eviction; returns whether the pinned set changed. */
  updatePins(): boolean;
  /** Keys of rows that must stay mounted (pure read; must not mutate pin state). */
  pinnedKeys(): ReadonlySet<string>;
  /** Whether the reader is to stay as far into the row at `index` as they are, as it gets its content. */
  keepsOffsetIn(index: number): boolean;
  /** Called on browser scroll events and catch-ups. */
  onScroll(notice: ScrollNotice): void;
  /** Called when render is skipped because the window is not open or is hidden. */
  onHidden(): void;
}

/** What {@link RowWindow} needs to manage the virtualized window of a list. */
export interface RowWindowOptions {
  host: HTMLElement;
  scroller: Scroller;
  list: HTMLElement;
  /** What is known of the order now. Its size is the number of rows to lay out. */
  order: () => RowOrder;
  estimatedHeight: () => number;
  /** Whether the list opens, and is held, at its end. */
  opensAtEnd: () => boolean;
  /** Whether to open at the start of the list instead of where the scroller is. */
  returnsToStart: boolean;
  /** Called when the order has changed, before the list is laid out anew. */
  onReorder?: () => void;
  /** Reserves at least `totalSize` px of list height so scrolling is not clamped. */
  reserve: (totalSize: number) => void;
  /** Ends all observation and internal virtual-core subscriptions. */
  signal: AbortSignal;
  delegate: RowWindowDelegate;
}

/**
 * The virtualized window of rows near the viewport: sole owner of `@tanstack/virtual-core`,
 * row-height measurement, scroll bookkeeping, layout observation, and the re-entrant render loop.
 */
export class RowWindow {
  readonly #options: RowWindowOptions;
  readonly #scroller: Scroller;
  readonly #list: HTMLElement;
  #state: { virtualizer: ListVirtualizer; heights: RowHeights; ready: boolean } | null = null;
  #started = false;
  /** One-shot size observer armed when a render is skipped while the scroller has no height. */
  #watchingShown: ResizeObserver | null = null;
  /** Nesting depth of active ResizeObserver callbacks (ours and virtual-core's). */
  #resizeObserverDepth = 0;
  #rendering = false;
  #renderAgain = false;
  /** How many changes of layout are under way, during which nothing is rendered. */
  #holding = 0;
  /** Whether a render was asked for meanwhile. */
  #renderOwed = false;
  /** The indexes of pinned rows that virtual-core has been told to keep in its range. */
  #pinned: readonly number[] = [];
  /** Where the scroller was when we last scrolled, rendered, or noticed a scroll. */
  #settledAt = 0;
  /** Whether virtual-core has scrolled while hidden, which a scroller ignores. */
  #scrollOwed = false;
  /** Tells virtual-core where the scroller is, ahead of the scroll event. */
  #reportOffset: () => void = () => {};

  constructor(options: RowWindowOptions) {
    this.#options = options;
    this.#scroller = options.scroller;
    this.#list = options.list;
  }

  /** Whether the virtualizer has opened and attached to the scroller. */
  get isOpen(): boolean {
    return this.#state?.ready ?? false;
  }

  /** Whether there is no window to work out, as the scroller has no height. */
  get isHidden(): boolean {
    // Shown again, virtual-core has no window either until it hears of it.
    return this.#scroller.height === 0 || this.#state?.virtualizer.scrollRect?.height === 0;
  }

  /** Whether the render under way is followed by another at once. */
  get rendersAgain(): boolean {
    return this.#renderAgain;
  }

  /** Whether someone else has scrolled since this was last settled. */
  get hasMoved(): boolean {
    return Math.abs(this.#scroller.offset - this.#settledAt) > 1;
  }

  /**
   * The scrollMargin currently applied to the layout (no forced layout read while open;
   * falls back to the live margin before open).
   */
  get scrollMargin(): number {
    return this.#state?.virtualizer.options.scrollMargin ?? this.#liveScrollMargin;
  }

  /**
   * The scroll offset at which the last row meets the bottom of the viewport.
   * virtual-core's own end is the scroller's, and reads as left once rows are added.
   */
  get endOffset(): number {
    const total = this.#state?.virtualizer.getTotalSize() ?? 0;
    const end = this.#liveScrollMargin + total;
    return Math.max(0, end - this.#scroller.height);
  }

  /**
   * Begins observing layout changes and opens the virtualizer immediately if visible.
   * All observers and subscriptions disconnect when `options.signal` aborts.
   */
  start(): void {
    if (this.#started || this.#options.signal.aborted) return;
    this.#started = true;
    const { host, signal } = this.#options;
    // Registered before the initial layout pass so a synchronous hide+abort inside it
    // still disconnects `#watchingShown`.
    signal.addEventListener("abort", () => this.#stopWatchingShown());
    this.#layoutChanged();
    if (signal.aborted) return;

    const sizes = new ResizeObserver(() => {
      // Arming another ResizeObserver inside an observer callback triggers WebKit's
      // "ResizeObserver loop completed with undelivered notifications" error.
      this.#duringResizeObserver(() => this.#layoutChanged());
    });
    const observeSizes = () => {
      sizes.disconnect();
      this.#scroller.observeSize(sizes);
      // Not the list itself, which every render resizes.
      for (const child of host.children) if (child !== this.#list) sizes.observe(child);
    };
    // Observing again reports once, also when a child has only been removed.
    const children = new MutationObserver(observeSizes);
    children.observe(host, { childList: true });
    observeSizes();
    signal.addEventListener("abort", () => {
      sizes.disconnect();
      children.disconnect();
    });
  }

  #layoutChanged(): void {
    if (this.#state) this.render();
    // Without a height there is no window to work out, nor an offset to open at.
    else if (!this.isHidden) this.#open();
  }

  #open(): void {
    if (this.#state || this.#options.signal.aborted) return;
    const { signal } = this.#options;
    const heights = new RowHeights(() => this.#scroller.offset - this.#liveScrollMargin);
    const virtualizer: ListVirtualizer = new Virtualizer({
      ...this.#virtualizerOptions(heights),
      ...this.#opening(),
    });
    if (this.#options.returnsToStart) this.#options.reserve(virtualizer.getTotalSize());
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) =>
      heights.movesReader(item.index);

    // measureElement(null) drops disconnected rows. A row moved to another
    // list stays connected, but its index and height no longer belong to us.
    const moves = new MutationObserver((changes) => {
      if (!changes.some((change) => change.removedNodes.length > 0)) return;
      for (const [key, row] of virtualizer.elementsCache) {
        if (row.parentElement === this.#list) continue;
        // The pinned virtual-core has no public way to unobserve one row.
        virtualizer["observer"].unobserve(row);
        virtualizer.elementsCache.delete(key);
      }
    });
    moves.observe(this.#list, { childList: true });

    const unmount = virtualizer._didMount();
    const state = { virtualizer, heights, ready: false };
    signal.addEventListener("abort", () => {
      moves.disconnect();
      unmount();
      this.#state = null;
    });
    // Assigned before `_willUpdate()` so `isHidden`, `scrollMargin`, and `endOffset`
    // see the virtualizer while it attaches; `ready` still gates `render()` until
    // after `_willUpdate()` so a render cannot throw away the server's rows.
    this.#state = state;
    virtualizer._willUpdate();
    state.ready = true;
    this.render();
  }

  /**
   * Takes in scrolling whose event may be still to come. Call before the list changes:
   * the end of the list is then no longer where the reader left it.
   */
  catchUp(): void {
    if (!this.#state || this.isHidden) return;
    if (this.#noticeScroll("catchUp")) this.#reportOffset();
  }

  /**
   * Catches up on pending scrolling, runs `apply` to swap the order and state (even while
   * closed or hidden), then lays the list out anew, reserves its height and has `approach`
   * scroll to where the reader goes. Nothing is rendered in between: measuring and
   * scrolling ask for renders, and one against the old offset would take out the rows in
   * view, request pages nobody reads, or move focus. One render follows at the end.
   *
   * @param apply - Answers whether the order of the rows has changed, at whatever count;
   * null when it has left everything as it was, and nothing is to follow.
   */
  changeKeys(apply: () => boolean | null, approach: () => void = () => {}): void {
    this.catchUp();
    this.#holding++;
    try {
      const reordered = apply();
      if (reordered === null) return;
      if (this.#state) {
        const { virtualizer, heights } = this.#state;
        if (reordered) {
          this.#options.onReorder?.();
          // First, or the new options would be laid out with heights of other rows.
          heights.reset();
          virtualizer.measure();
        }
        virtualizer.setOptions(this.#virtualizerOptions(heights));
        if (reordered) this.#measureMounted(virtualizer, heights);
        this.#options.reserve(virtualizer.getTotalSize());
      }
      approach();
    } finally {
      this.#holding--;
    }
    if (this.#holding === 0 && this.#renderOwed) this.render();
  }

  /**
   * Measures the rows that are mounted and still in the order, at the indexes they have
   * now. Else the window around the reader would be worked out from estimates alone, and
   * where rows are lower than estimated, some of those in view would be taken out.
   */
  #measureMounted(virtualizer: ListVirtualizer, heights: RowHeights): void {
    const order = this.#options.order();
    // Lays the rows out, so that there is something to resize.
    virtualizer.getTotalSize();
    for (const row of this.#list.children) {
      // Not a row that is kept aside: it is hidden, and has no height to go by until the
      // render that follows has shown it.
      const index = row.id === "" || isUnplaced(row) ? undefined : order.indexOf(row.id);
      if (index === undefined) continue;
      const height = heights.measure(row as HTMLElement, () =>
        virtualizer.options.estimateSize(index),
      );
      virtualizer.resizeItem(index, height);
    }
  }

  /** Brings the DOM in line with the window. Safe to call re-entrantly at any time. */
  render(): void {
    if (this.#holding > 0) {
      this.#renderOwed = true;
      return;
    }
    this.#renderOwed = false;
    const state = this.#state;
    // Hidden, there is no window to work out, so the rows stay as they are.
    if (!state || !state.ready || this.isHidden) {
      this.#options.delegate.onHidden();
      // For a list hidden so briefly that no observer of its size takes note.
      // Gated on `scroller.height === 0` (not `isHidden`) so a visible scroller whose
      // virtualizer `scrollRect` is still 0 cannot spin a new observer per frame;
      // virtual-core's row ResizeObserver is not wrapped (rows keep known heights under display: none).
      if (
        this.#started &&
        !this.#scroller.isWindow &&
        this.#scroller.height === 0 &&
        !this.#watchingShown &&
        this.#resizeObserverDepth === 0 &&
        !this.#options.signal.aborted
      ) {
        const shown = new ResizeObserver(() => {
          // WebKit delivers an initial 0x0 report while still hidden; keep watching
          // rather than disconnecting and re-arming inside the observer callback.
          if (this.#scroller.height === 0) return;
          this.#stopWatchingShown();
          this.#duringResizeObserver(() => this.#layoutChanged());
        });
        this.#watchingShown = shown;
        this.#scroller.observeSize(shown);
      }
      return;
    }
    this.#stopWatchingShown();
    // Measuring and scrolling report changes while a render is under way.
    this.#renderAgain = true;
    if (this.#rendering) return;
    this.#rendering = true;
    try {
      // Anything that changes or focuses a row can have the application take the list out.
      while (this.#renderAgain && !this.#options.signal.aborted) {
        this.#renderAgain = false;
        const pass = this.#renderPass(state.virtualizer, state.heights);
        if (!pass) return;
        if (this.#renderAgain) continue;
        // Before `settled`: our own scrolls inside `settled` update `#settledAt`
        // again, while anything else that scrolls stays visible as movement.
        // `items` still matches virtual-core's range because any resize or offset
        // change that alters it sets `#renderAgain` and loops instead of settling.
        this.#settledAt = this.#scroller.offset;
        this.#options.delegate.settled(pass.items, pass.rows);
      }
    } finally {
      this.#rendering = false;
    }
  }

  scrollToOffset(offset: number): void {
    this.#state?.virtualizer.scrollToOffset(offset);
  }

  scrollBy(delta: number): void {
    this.#state?.virtualizer.scrollBy(delta);
  }

  scrollToIndex(index: number, align: RevealAlign): void {
    this.#state?.virtualizer.scrollToIndex(index, { align });
  }

  /** Scrolls to where virtual-core has a place. Answers whether the scroll offset changed. */
  scrollToPlace(index: number, offset: number): boolean {
    const virtualizer = this.#state?.virtualizer;
    if (!virtualizer) return false;
    const before = this.#scroller.offset;
    const [start] = virtualizer.getOffsetForIndex(index, "start") ?? [];
    if (start !== undefined) virtualizer.scrollToOffset(start + offset);
    return this.#scroller.offset !== before;
  }

  /** Reports the scroller's current offset to virtual-core ahead of the scroll event. */
  syncOffset(): void {
    if (!this.#state || this.isHidden) return;
    this.#reportOffset();
  }

  /** Cancels any in-progress programmatic scroll. */
  cancelScroll(): void {
    this.#state?.virtualizer.cancelScroll();
  }

  /**
   * Syncs offset if virtual-core is drifting from the scroller by more than 1 px,
   * then cancels any in-progress programmatic scroll.
   */
  finishScroll(): void {
    const virtualizer = this.#state?.virtualizer;
    if (!virtualizer) return;
    // virtual-core would go on for some frames, and undo what scrolls ahead of it in one.
    // Not before it knows where the scroller is, or a correction would undo our own scroll.
    if (!this.isHidden && Math.abs((virtualizer.scrollOffset ?? 0) - this.#scroller.offset) > 1) {
      this.#reportOffset();
    }
    virtualizer.cancelScroll();
  }

  get #liveScrollMargin(): number {
    return this.#scroller.offsetOf(this.#list);
  }

  #stopWatchingShown(): void {
    if (!this.#watchingShown) return;
    this.#watchingShown.disconnect();
    this.#watchingShown = null;
  }

  #duringResizeObserver(run: () => void): void {
    this.#resizeObserverDepth++;
    try {
      run();
    } finally {
      this.#resizeObserverDepth--;
    }
  }

  #noticeScroll(source: ScrollNotice["source"]): boolean {
    const moved = this.hasMoved;
    if (moved) this.#settledAt = this.#scroller.offset;
    this.#options.delegate.onScroll({ moved, source });
    return moved;
  }

  /** Where to open, when that is not where the scroller is. */
  #opening(): Pick<ListOptions, "initialOffset"> {
    // So that the first render already mounts the last rows.
    if (this.#options.opensAtEnd()) {
      return {
        initialOffset: (list) => {
          const end = this.#liveScrollMargin + list.getTotalSize();
          return Math.max(0, end - this.#scroller.height);
        },
      };
    }
    return this.#options.returnsToStart ? { initialOffset: this.#liveScrollMargin } : {};
  }

  #scrollerOptions(): Pick<
    ListOptions,
    "getScrollElement" | "scrollToFn" | "observeElementRect" | "observeElementOffset"
  > {
    const base = this.#scroller.isWindow
      ? {
          scrollToFn: windowScroll,
          observeElementRect: observeWindowRect,
          observeElementOffset: observeWindowOffset,
        }
      : {
          scrollToFn: elementScroll,
          observeElementRect,
          observeElementOffset,
        };
    // Each is typed for one kind of scroller, the virtualizer for either.
    const typed = { getScrollElement: () => this.#scroller.target, ...base } as Required<
      Pick<
        ListOptions,
        "getScrollElement" | "scrollToFn" | "observeElementRect" | "observeElementOffset"
      >
    >;
    return {
      ...typed,
      scrollToFn: (offset, options, virtualizer) => {
        if (this.isHidden) {
          this.#scrollOwed = true;
          return;
        }
        // Not the scroller's `scroll-behavior`: positions on the way would read as
        // the reader's.
        typed.scrollToFn(offset, { ...options, behavior: "instant" }, virtualizer);
        this.#scroller.noteListScroll();
        this.#settledAt = this.#scroller.offset;
      },
      observeElementRect: (virtualizer, report) =>
        typed.observeElementRect(virtualizer, (rect) => {
          this.#duringResizeObserver(() => report(rect));
        }),
      observeElementOffset: (virtualizer, report) => {
        // Or its next correction, worked out from the old offset, would undo the scroll.
        this.#reportOffset = () => report(this.#scroller.offset, true);
        return typed.observeElementOffset(virtualizer, (offset, isScrolling) => {
          // A hidden scroller answers 0 and comes back without a scroll event.
          if (this.isHidden) return report(virtualizer.scrollOffset ?? offset, isScrolling);
          // Notice the reader leaving the end before report can render. A page
          // can arrive between separate listeners and cause a height correction
          // from the old offset. The idle callback only reports the offset.
          if (isScrolling) this.#noticeScroll("event");
          report(offset, isScrolling);
        });
      },
    };
  }

  #virtualizerOptions(heights: RowHeights): ListOptions {
    const estimate = this.#options.estimatedHeight();
    const opensAtEnd = this.#options.opensAtEnd();
    return {
      count: this.#options.order().size,
      getItemKey: indexAsKey,
      estimateSize: () => estimate,
      overscan: OVERSCAN,
      scrollMargin: this.#liveScrollMargin,
      rangeExtractor: this.#rangeExtractor((this.#pinned = this.#pinnedIndexes())),
      ...this.#scrollerOptions(),
      measureElement: (row, entry, virtualizer) => {
        // With an entry, virtual-core's observer has seen a change, and there is no render
        // that has taken in the scrolling first.
        if (entry) this.#catchUpFromObserver();
        return heights.measure(row, () =>
          virtualizer.options.estimateSize(virtualizer.indexFromElement(row)),
        );
      },
      onChange: () => this.render(),
      ...(opensAtEnd && { anchorTo: "end" }),
    };
  }

  /** Where the pinned rows are, as far as the order knows: sorted, each once. */
  #pinnedIndexes(): number[] {
    const order = this.#options.order();
    const indexes = new Set<number>();
    for (const key of this.#options.delegate.pinnedKeys()) {
      const index = order.indexOf(key);
      if (index !== undefined) indexes.add(index);
    }
    return [...indexes].toSorted((a, b) => a - b);
  }

  /**
   * Adds the pinned rows to the visible ones. A new function each time:
   * virtual-core works the range out again by identity.
   */
  #rangeExtractor(pinned: readonly number[]): (range: Range) => number[] {
    return (range) =>
      [...new Set([...defaultRangeExtractor(range), ...pinned])].toSorted((a, b) => a - b);
  }

  /**
   * Has virtual-core know of scrolling whose event is still to come, or its next correction
   * would undo it. Renders later: virtual-core is in the middle of measuring.
   */
  #catchUpFromObserver(): void {
    if (this.#rendering) return;
    this.#renderAgain = false;
    this.#rendering = true;
    try {
      this.catchUp();
    } finally {
      this.#rendering = false;
    }
    if (this.#renderAgain) queueMicrotask(() => this.render());
  }

  /** Answers null when the application has taken the list out meanwhile. */
  #renderPass(
    virtualizer: ListVirtualizer,
    heights: RowHeights,
  ): {
    items: readonly RenderItem[];
    rows: ReadonlyMap<string, HTMLElement>;
  } | null {
    this.catchUp();
    if (this.#scrollOwed) {
      this.#scrollOwed = false;
      virtualizer.scrollToOffset(virtualizer.scrollOffset ?? 0);
    }
    // Before a row can be evicted. Also when the pins are the same: a page or a lookup can
    // have told where one of them is, or the order have let go of where one was.
    this.#options.delegate.updatePins();
    const pinned = this.#pinnedIndexes();
    if (pinned.length !== this.#pinned.length || pinned.some((at, n) => at !== this.#pinned[n])) {
      this.#pinned = pinned;
      virtualizer.setOptions({
        ...virtualizer.options,
        rangeExtractor: this.#rangeExtractor(pinned),
      });
    }
    const scrollMargin = this.#liveScrollMargin;
    // Not for noise in the fractions, as each change rebuilds the layout.
    if (Math.abs(scrollMargin - virtualizer.options.scrollMargin) > 0.5) {
      virtualizer.setOptions({ ...virtualizer.options, scrollMargin });
    }
    const order = this.#options.order();
    const items: RenderItem[] = [];
    for (const { index, start, end, size } of virtualizer.getVirtualItems()) {
      items.push({ key: order.at(index), index, start, end, size });
    }
    const mounted = this.#options.delegate.mount(
      items,
      virtualizer.getTotalSize(),
      virtualizer.options.scrollMargin,
    );
    if (!mounted) return null;
    const { rows, measure, holdPlace, identified = [] } = mounted;
    heights.rendered(items, virtualizer.options.scrollMargin);
    for (const index of identified) {
      if (this.#options.delegate.keepsOffsetIn(index)) heights.keepOffsetIn(index);
    }

    // A row can scroll as it connects, before its height corrects the scroll offset.
    if (!holdPlace && this.hasMoved) this.catchUp();
    virtualizer.measureElement(null);
    for (const row of measure) {
      if (heights.isMeasuredBy(() => virtualizer.measureElement(row), row)) continue;
      // While scrolling, that leaves the height for later. In normal flow it counts
      // already, and a place corrected against the DOM would be corrected again.
      const height = heights.measure(row, () =>
        virtualizer.options.estimateSize(virtualizer.indexFromElement(row)),
      );
      virtualizer.resizeItem(virtualizer.indexFromElement(row), height);
    }
    // A row can answer for its own height. virtual-core has let go of the scroller by then,
    // and would listen to it again.
    if (this.#options.signal.aborted) return null;
    virtualizer._willUpdate();
    return { items, rows };
  }
}

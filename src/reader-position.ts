import { type Place, type ReaderPlace, readPlace, TOLERANCE } from "./place.ts";
import type { RevealAlign, RowWindow, ScrollNotice } from "./row-window.ts";
import type { Scroller } from "./scroller.ts";

/** What the reader does to scroll, or to act on what is in view. */
const TAKEOVERS = ["wheel", "touchstart", "pointerdown", "keydown"];

/** Configuration of a reveal. */
export interface RevealOptions {
  /** Default `start`. */
  align?: RevealAlign;
  /** Whether to focus the row once it is there, or the first element in it that takes focus. */
  focus?: boolean;
}

/** One call to reveal a row, until its promise is settled. */
interface Reveal {
  key: string;
  align: RevealAlign;
  /** Whether to focus the row once it is there. */
  focus: boolean;
  /** Call once, with null when the row will not be shown. */
  resolve: (row: HTMLElement | null) => void;
}

/** What {@link ReaderPosition} needs to know of the list. */
export interface ReaderPositionOptions {
  window: RowWindow;
  scroller: Scroller;
  list: HTMLElement;
  /** Whether the list opens, and is held, at its end. */
  opensAtEnd: () => boolean;
  /** The index of a row, if it is in the list. */
  indexOf: (key: string) => number | undefined;
  isPlaceholder: (row: Element) => boolean;
  /** Whether any rows are on their way. */
  isLoading: () => boolean;
  /** Whether a row's content is held, and the order of the list is not known to be wrong. */
  isConfirmed: (key: string) => boolean;
  /** Whether a row's content cannot be had, or confirmed. */
  isUnavailable: (key: string) => boolean;
  /** Whether a reveal of a row has nothing left to wait for. */
  isHopeless: (key: string) => boolean;
  /** Focuses a row, for a reveal that asks for it. */
  focusRow: (row: HTMLElement) => void;
  /** Ends all listening. */
  signal: AbortSignal;
}

/**
 * Where the reader is in the list, and the only one to scroll it: tells our own
 * scrolling from the reader's, holds the end of the list, and reveals rows.
 */
export class ReaderPosition {
  readonly #options: ReaderPositionOptions;
  readonly #scroller: Scroller;
  readonly #window: RowWindow;
  /** Recorded after every render and on every scroll event. */
  #last: ReaderPlace | null = null;
  /** Who had the scroller when that was recorded. */
  #lastClaim = 0;
  /** Whether the reader was at the anchor edge after the last render or scroll. */
  #lastAtEdge = true;
  /** A restore in progress. */
  #pending: Place | null = null;
  /** Under way until settled; until then its row is the pending place. */
  #reveal: Reveal | null = null;
  /**
   * When the reveal was last called whose place may still be pending, on the clock of
   * `Event.timeStamp`; 0 after a release. Outlasts the reveal's promise, which settles as
   * soon as the row is there, while the place is held for as long as rows that can move
   * it are loading. Not set back when the place is reached: no event from before it can
   * come by then.
   */
  #revealedAt = 0;
  /** Where the scroller was when the place was last recorded. */
  #recordedAt = 0;

  constructor(options: ReaderPositionOptions) {
    this.#options = options;
    this.#scroller = options.scroller;
    this.#window = options.window;
    for (const type of TAKEOVERS) {
      this.#scroller.target.addEventListener(
        type,
        (event) => {
          if (!this.#isBeforeReveal(event)) this.release();
        },
        { passive: true, signal: options.signal },
      );
    }
  }

  /** The reader's place as last recorded; null also while nobody knows the row at the top. */
  get last(): Place | null {
    const last = this.#last;
    return last?.key === undefined ? null : last;
  }

  /** The reader's place as last recorded, by its index where nobody knows the row at the top. */
  get lastSeen(): ReaderPlace | null {
    return this.#last;
  }

  /**
   * Whether the reader is to stay as far into the row at `index` as they are, when a row
   * with content takes the place of the placeholder there: only while they are still where
   * they were last seen, in that placeholder, away from the edge where the list opens, and
   * nobody has taken the scroller since, nor is a place or a reveal being sought. Not where
   * another list has brought the scroller: what is below the edge is then what was sought,
   * and stays where it is only when the row grows upwards.
   */
  keepsOffsetIn(index: number): boolean {
    const last = this.#last;
    return (
      last !== null &&
      last.key === undefined &&
      last.index === index &&
      !this.#lastAtEdge &&
      this.#pending === null &&
      this.#reveal === null &&
      this.#lastClaim === this.#scroller.claim &&
      !this.#scroller.isTakenFrom(this)
    );
  }

  /** Whether there is no window to work out, as the scroller has no height. */
  get isHidden(): boolean {
    return this.#window.isHidden;
  }

  /** Whether a place or reveal is currently being sought. */
  get isSeeking(): boolean {
    return this.#pending !== null;
  }

  /**
   * The place to {@link ReaderPosition.restore} after a change that is about to be made:
   * the one being restored already, or else the one in the DOM. Null for a reader at
   * the edge where the list opens, who stays there.
   */
  get current(): Place | null {
    const pending = this.#pending;
    const last = this.last;
    const lastAtEdge = this.#lastAtEdge;
    if (!this.#window.isOpen || this.#window.isHidden) return pending ?? (lastAtEdge ? null : last);
    if (pending && !this.#hasReaderMoved()) return pending;
    if (this.isAtEdge) return null;
    // A morph that has changed what is above the list has moved the rows already.
    if (Math.abs(this.#scroller.offset - this.#recordedAt) <= 1) return last;
    const read = readPlace(this.#options.list, this.#scroller);
    return read?.key === undefined ? null : read;
  }

  /** Whether the reader is at the edge where the list opens. */
  get isAtEdge(): boolean {
    const lastAtEdge = this.#lastAtEdge;
    if (!this.#window.isOpen || this.#window.isHidden) return lastAtEdge;
    return this.#isAtEdge() || (lastAtEdge && !this.#window.hasMoved);
  }

  /** Called by {@link RowWindow} on browser scroll events and catch-ups. */
  onScroll({ moved, source }: ScrollNotice): void {
    // An event for our own scrolling can come after the next resize: the end has
    // then moved, but the reader has not.
    if (moved && !this.#scroller.isWhereListPutIt) {
      this.#scroller.noteReaderScroll();
      this.release();
    }
    this.#lastAtEdge = this.#isAtEdge() || (this.#lastAtEdge && !moved);
    // In a placeholder that nobody knows the row of, the place is what is kept when its
    // row comes, and that can be before the event for this scrolling does.
    if (source === "event" || (moved && this.#last !== null && this.#last.key === undefined)) {
      this.#record();
    }
  }

  /** Starts revealing a row. Every render from now on brings it closer. */
  reveal(key: string, options: RevealOptions): Promise<HTMLElement | null> {
    // Or scrolling from before this call would read as the reader taking over.
    this.#window.catchUp();
    // That can render, and the application then take the list out.
    if (this.#options.signal.aborted) return Promise.resolve(null);
    this.release();
    const { align = "start", focus = false } = options;
    // The executor runs at once, so the reveal is under way from here on.
    const revealed = new Promise<HTMLElement | null>((resolve) => {
      this.#reveal = { key, align, focus, resolve };
    });
    // The list may have been adopted by a document with a different time origin.
    const target = this.#scroller.target;
    const view = "ownerDocument" in target ? target.ownerDocument.defaultView : target;
    this.#revealedAt = (view ?? window).performance.now();
    this.#pending = { key, offset: 0 };
    this.#scroller.startSeeking(this);
    return revealed;
  }

  /** Stops scrolling to a place: the reader or something newer goes first. */
  release(): void {
    const reveal = this.#reveal;
    if (this.#pending) this.#window.cancelScroll();
    this.#pending = null;
    this.#scroller.stopSeeking(this);
    this.#revealedAt = 0;
    this.#reveal = null;
    if (reveal) this.#settle(reveal, null);
  }

  /** Ends a reveal that nothing can come of any more. Also for a hidden list, which is not rendered. */
  settleHopeless(): void {
    if (this.#reveal && this.#options.isHopeless(this.#reveal.key)) this.release();
  }

  /** Brings the reader back to a place, over the next renders. Null leaves them be. */
  restore(place: Place | null): void {
    const pending = this.#pending;
    // A reveal of a row that is still there goes on.
    if (pending && pending.key === place?.key) return;
    this.release();
    this.#pending = place;
    if (place) this.#scroller.startSeeking(this);
  }

  /**
   * Scrolls to about where the place being restored is, before a render. Rendering
   * the old offset first would unmount the rows in view when they have moved far.
   */
  approach(): void {
    const pending = this.#pending;
    if (!pending || !this.#window.isOpen || this.#window.isHidden) return;
    const index = this.#options.indexOf(pending.key);
    if (index === undefined) return;
    // Without a scroll event to follow, virtual-core would go on as if scrolling.
    if (this.#window.scrollToPlace(index, pending.offset)) {
      this.#window.syncOffset();
    }
  }

  /** Scrolls to where the reader should be after a render, and records the place. */
  afterRender(rows: ReadonlyMap<string, HTMLElement>): void {
    if (this.#pending) {
      this.#seek(rows, this.#pending);
    } else if (this.#options.opensAtEnd() && this.#lastAtEdge && !this.#isAtEdge()) {
      this.#window.scrollToOffset(this.#window.endOffset);
    }
    this.#record();
    this.#lastAtEdge = this.#isAtEdge();
    this.#settleReveal(rows);
  }

  /**
   * Whether `event` began before the reveal was called whose place is pending: the one
   * whose listener called it, or one that was already on its way. So it is not the
   * reader's answer to that reveal.
   */
  #isBeforeReveal(event: Event): boolean {
    // Both clocks are rounded alike, so an event of the same instant is no later. Without
    // a time there is nothing to tell by, and the event counts as the reader's.
    return event.timeStamp > 0 && event.timeStamp <= this.#revealedAt;
  }

  /** Whether the list's first row, or its last when held at its end, is at its edge. */
  #isAtEdge(): boolean {
    const { offset } = this.#scroller;
    if (!this.#options.opensAtEnd()) return offset <= this.#window.scrollMargin + 1;
    return Math.abs(offset - this.#window.endOffset) <= 1;
  }

  #record(): void {
    this.#last = readPlace(this.#options.list, this.#scroller);
    this.#lastClaim = this.#scroller.claim;
    this.#recordedAt = this.#scroller.offset;
  }

  /** Whether the reader has scrolled, and not another list in the same scroller. */
  #hasReaderMoved(): boolean {
    return this.#window.hasMoved && !this.#scroller.isWhereListPutIt;
  }

  /** Scrolls towards the pending place, or the last bit when its row is mounted. */
  #seek(rows: ReadonlyMap<string, HTMLElement>, pending: Place): void {
    const { indexOf, isPlaceholder, isLoading, isConfirmed, isUnavailable } = this.#options;
    const row = rows.get(pending.key);
    if (!row || isPlaceholder(row)) {
      const index = indexOf(pending.key);
      // Not in the list, so there is nowhere to go.
      if (index === undefined) {
        this.release();
        return;
      }
      if (this.#reveal) {
        this.#window.scrollToIndex(index, this.#reveal.align);
        return;
      }
      this.#window.scrollToPlace(index, pending.offset);
      // Its content will not come, so this is as close as it gets.
      if (isUnavailable(pending.key)) this.release();
      return;
    }
    const scroller = this.#scroller;
    if (this.#reveal) pending.offset = this.#revealOffset(this.#reveal.align, row);
    // A reveal of a row that is not confirmed goes on, as a refresh can still move it.
    const loading = isLoading() || (this.#reveal !== null && !isConfirmed(pending.key));
    const delta = this.#correction(rows, loading);
    if (delta === 0) return;
    const before = scroller.offset;
    this.#window.scrollBy(delta);
    // At the end of the scroller this is as close as it gets.
    if (scroller.offset === before && !loading) this.#pending = null;
  }

  /**
   * Px to scroll by so that the pending place is exact, or 0. Clears it when the row
   * is real, in place, and nothing is loading that could still move it.
   */
  #correction(rows: ReadonlyMap<string, HTMLElement>, loading: boolean): number {
    const scrollerTop = this.#scroller.top;
    const pending = this.#pending;
    const row = pending && rows.get(pending.key);
    if (!pending || !row || this.#options.isPlaceholder(row)) return 0;
    const delta =
      (row.getBoundingClientRect().top - scrollerTop) / this.#scroller.zoom + pending.offset;
    if (Math.abs(delta) > TOLERANCE) return delta;
    if (!loading) this.#pending = null;
    return 0;
  }

  #settleReveal(rows: ReadonlyMap<string, HTMLElement>): void {
    const reveal = this.#reveal;
    if (!reveal) return;
    const { isPlaceholder, isConfirmed } = this.#options;
    const row = rows.get(reveal.key);
    if (row && !isPlaceholder(row) && isConfirmed(reveal.key)) {
      this.#reveal = null;
      this.#window.finishScroll();
      this.#settle(reveal, row);
    } else {
      this.settleHopeless();
    }
  }

  /** Px that `row` has to sit above the top of the viewport, for a reveal aligned so. */
  #revealOffset(align: RevealAlign, row: HTMLElement): number {
    if (align === "start") return 0;
    const spare = this.#scroller.height - row.getBoundingClientRect().height / this.#scroller.zoom;
    if (align === "end") return -spare;
    // Fails to compile when there is another alignment to tell apart.
    align satisfies "center";
    return -spare / 2;
  }

  /** Ends a reveal that is no longer under way, with null when the row will not be shown. */
  #settle(reveal: Reveal, row: HTMLElement | null): void {
    try {
      if (row && reveal.focus) this.#options.focusRow(row);
    } catch (error) {
      // The row is there all the same, and the caller waits for it.
      reportError(error);
    }
    reveal.resolve(row);
  }
}

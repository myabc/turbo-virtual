import { type Place, type ReaderPlace, readPlace, TOLERANCE } from "./place.ts";
import type { RevealAlign, RowWindow, ScrollNotice } from "./row-window.ts";
import type { Scroller } from "./scroller.ts";

/** What the reader does to scroll, or to act on what is in view. */
const TAKEOVERS = ["wheel", "touchstart", "pointerdown", "keydown"];

/**
 * Frames for which a field that was typed in may still be brought into view by the
 * browser. Firefox does so on the tick after the edit, and tells of it with the scroll
 * event of the tick after that.
 */
const EDIT_FRAMES = 3;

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
  /** Whether nobody knows yet where the row is: it is being looked up, and nothing is sought. */
  isAwaiting: boolean;
  /** Whether the lookup has ended without an answer, as it showed the list to be stale. */
  isLookedUp: boolean;
  /**
   * Whether it has heard that the list is stale, and waits for that to be put right: so
   * from the first such answer on, also while its row is asked for once more.
   */
  waitsForList: boolean;
  /** Aborts the lookup when the reveal ends before it does. */
  lookup: AbortController;
  /** Looks the row up, for a reveal that began with nobody knowing where it is. */
  ask?: (signal: AbortSignal) => Promise<RevealLookup>;
}

/**
 * What came of looking a row up for a reveal: it is `found` in the order, `missing` from
 * the list, the lookup has `failed` or could not be made, or its answer is `obsolete`, of
 * an order or a source that has gone since.
 */
export type RevealLookup = "found" | "missing" | "failed" | "obsolete" | "stale";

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
  /** Whether the list is out of date, so that where a row is said to be is in doubt. */
  isInDoubt: () => boolean;
  /** Focuses a row, for a reveal that asks for it. */
  focusRow: (row: HTMLElement) => void;
  /** Called when a reveal has ended, however: its row needs its position kept no longer. */
  onRevealEnd?: () => void;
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
  /** A restore in progress; by index where nobody knows the row to go to. */
  #pending: ReaderPlace | null = null;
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
  /** Calls of {@link ReaderPosition.reveal} so far: tells one that was called for meanwhile. */
  #calls = 0;
  /** The field that the reader has just typed in, for {@link EDIT_FRAMES} frames. */
  #edited: Element | null = null;
  #editFrames = 0;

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
    options.list.addEventListener("input", (event) => this.#noteEdit(event), {
      passive: true,
      signal: options.signal,
    });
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
      // In that placeholder, whether or not its row has a name by now.
      (last.key === undefined ? last.index : this.#options.indexOf(last.key)) === index &&
      !this.#lastAtEdge &&
      this.#pending === null &&
      // One that waits to learn where its row is leaves the reader where they are.
      (this.#reveal === null || this.#reveal.isAwaiting) &&
      this.#lastClaim === this.#scroller.claim &&
      !this.#scroller.isTakenFrom(this)
    );
  }

  /** Whether there is no window to work out, as the scroller has no height. */
  get isHidden(): boolean {
    return this.#window.isHidden;
  }

  /** Whether a place or reveal is currently being sought. Not while a reveal only waits to learn where its row is. */
  get isSeeking(): boolean {
    return this.#pending !== null;
  }

  /** The row of the reveal that is under way, from its call until it is settled. */
  get revealKey(): string | null {
    return this.#reveal?.key ?? null;
  }

  /** The row of a reveal that waits to learn where it is. Nothing is sought for it yet. */
  get awaitingKey(): string | null {
    return this.#reveal?.isAwaiting ? this.#reveal.key : null;
  }

  /**
   * The place to {@link ReaderPosition.restore} after a change that is about to be made:
   * the one being restored already, or else the one in the DOM. Null for a reader at
   * the edge where the list opens, who stays there.
   */
  get current(): Place | null {
    const seen = this.currentSeen;
    return seen?.key === undefined ? null : seen;
  }

  /**
   * {@link ReaderPosition.current}, also where nobody knows the row at the top: then by
   * the index of the placeholder there. Where the reader is, and not where a reveal that
   * is under way takes them: that goes on by itself, or ends.
   */
  get currentSeen(): ReaderPlace | null {
    const pending = this.#reveal ? null : this.#pending;
    const last = this.#last;
    const lastAtEdge = this.#lastAtEdge;
    if (!this.#window.isOpen || this.#window.isHidden) return pending ?? (lastAtEdge ? null : last);
    if (pending && !this.#hasReaderMoved()) return pending;
    if (this.isAtEdge) return null;
    // A morph that has changed what is above the list has moved the rows already.
    if (Math.abs(this.#scroller.offset - this.#recordedAt) <= 1) return last;
    return readPlace(this.#options.list, this.#scroller);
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
      if (this.#reveal && this.#isShowingEdit()) {
        // The browser's scrolling, and nobody's wish: the reveal goes on from here.
        this.#scroller.noteListScroll();
      } else {
        this.#scroller.noteReaderScroll();
        this.release();
      }
    }
    this.#lastAtEdge = this.#isAtEdge() || (this.#lastAtEdge && !moved);
    // In a placeholder that nobody knows the row of, the place is what is kept when its
    // row comes, and that can be before the event for this scrolling does.
    if (source === "event" || (moved && this.#last !== null && this.#last.key === undefined)) {
      this.#record();
    }
  }

  /**
   * Starts revealing a row. Every render from now on brings it closer.
   *
   * @param lookup - For a row whose position is not known: finds it out. The reveal is
   * under way at once all the same, so that a later one, the reader, or another list ends
   * it. Until the row is found nothing is sought, and the reader stays where they are.
   */
  reveal(
    key: string,
    options: RevealOptions,
    lookup?: (signal: AbortSignal) => Promise<RevealLookup>,
  ): Promise<HTMLElement | null> {
    // Or scrolling from before this call would read as the reader taking over.
    this.#window.catchUp();
    // That can render, and the application then take the list out.
    if (this.#options.signal.aborted) return Promise.resolve(null);
    const call = ++this.#calls;
    const { claim } = this.#scroller;
    this.release();
    // Whoever heard that the reveal before has ended can have called for another, which is
    // the later of the two: here, or in another list of the scroller, which has taken it.
    if (call !== this.#calls || claim !== this.#scroller.claim) return Promise.resolve(null);
    // Or can have taken the list out, and nothing begins in one that has ended.
    if (this.#options.signal.aborted) return Promise.resolve(null);
    const { align = "start", focus = false } = options;
    // The executor runs at once, so the reveal is under way from here on.
    const reveal: Reveal = {
      key,
      align,
      focus,
      resolve: () => {},
      isAwaiting: lookup !== undefined,
      isLookedUp: false,
      waitsForList: false,
      lookup: new AbortController(),
    };
    const revealed = new Promise<HTMLElement | null>((resolve) => {
      reveal.resolve = resolve;
    });
    this.#reveal = reveal;
    // The list may have been adopted by a document with a different time origin.
    const target = this.#scroller.target;
    const view = "ownerDocument" in target ? target.ownerDocument.defaultView : target;
    this.#revealedAt = (view ?? window).performance.now();
    if (!lookup) this.#pending = { key, offset: 0 };
    const wasCurrent = this.#lastClaim === this.#scroller.claim;
    // Also while it waits: whoever takes the scroller next ends it.
    this.#scroller.startSeeking(this);
    // That ends the reveal of another list, and whoever hears of it can have ended this one.
    if (this.#reveal !== reveal) return revealed;
    // Taking it has moved nobody: the place that was recorded is as good as it was.
    if (lookup && wasCurrent) this.#lastClaim = this.#scroller.claim;
    if (lookup) {
      reveal.ask = lookup;
      void this.#await(reveal, lookup);
    }
    return revealed;
  }

  /** Looks the row of `reveal` up, and has the reveal go on or end by what comes of it. */
  async #await(
    reveal: Reveal,
    lookup: (signal: AbortSignal) => Promise<RevealLookup>,
  ): Promise<void> {
    let outcome: RevealLookup;
    try {
      outcome = await lookup(reveal.lookup.signal);
    } catch (error) {
      // The lookup tells of failures itself; one that throws is a mistake in it.
      reportError(error);
      outcome = "failed";
    }
    // Ended meanwhile, by the reader or by something newer: nothing here is its to move.
    if (this.#reveal !== reveal) return;
    // Asked of an order or a source that has gone: the one that is there now can tell.
    if (outcome === "obsolete") return this.#await(reveal, lookup);
    // Shown to be out of date since the answer was given, by something else: nobody is
    // moved to where the row was said to be.
    if (outcome === "found" && this.#options.isInDoubt()) outcome = "stale";
    if (outcome === "found") this.resumeReveal();
    else if (outcome === "stale") {
      // The list is out of date: a refresh that is to come can tell where the row is, and
      // has the reveal go on then. Without one there is nothing to wait for.
      reveal.isLookedUp = true;
      reveal.waitsForList = true;
      this.settleHopeless();
    } else this.release();
  }

  /**
   * Has a reveal look its row up again, which found the list to be stale: call when a
   * refresh has left the order as it is, so that nothing has been found for it, and when
   * what showed the list to be stale has been asked again.
   */
  lookUpAgain(): void {
    const reveal = this.#reveal;
    if (!reveal?.isAwaiting || !reveal.isLookedUp || !reveal.ask) return;
    reveal.isLookedUp = false;
    void this.#await(reveal, reveal.ask);
  }

  /**
   * Has a reveal that is on its way to its row wait: the list is out of date, and where
   * the row is said to be is in doubt. Nobody is moved for it until the list is put
   * right, or found to be up to date, and the row is asked for again. Does nothing for a
   * reveal that waits already, or has ended.
   *
   * @param ask - Finds out where the row is, when the reveal is told to look again.
   */
  holdReveal(ask: (signal: AbortSignal) => Promise<RevealLookup>): void {
    const reveal = this.#reveal;
    if (!reveal || reveal.isAwaiting) return;
    reveal.isAwaiting = true;
    reveal.isLookedUp = true;
    reveal.waitsForList = true;
    reveal.ask = ask;
    if (this.#pending) this.#window.cancelScroll();
    this.#pending = null;
  }

  /**
   * Ends the reveal that is under way, and nothing else: not a place that the reader is
   * being brought back to.
   *
   * @param keys - Only a reveal of one of these rows, when given.
   */
  endReveal(keys?: readonly string[]): void {
    const reveal = this.#reveal;
    if (reveal && (!keys || keys.includes(reveal.key))) this.release();
  }

  /**
   * Has a reveal that waited to learn where its row is go on, now that the order knows.
   * Does nothing for any other.
   */
  resumeReveal(): void {
    const reveal = this.#reveal;
    if (!reveal?.isAwaiting) return;
    reveal.isAwaiting = false;
    this.#pending = { key: reveal.key, offset: 0 };
    this.#window.render();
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
    const reveal = this.#reveal;
    // While its row is looked up there is something to wait for, whatever the list holds.
    if (!reveal || (reveal.isAwaiting && !reveal.isLookedUp)) return;
    if (this.#options.isHopeless(reveal.key)) this.release();
  }

  /**
   * Ends a reveal that waits for the list to be up to date, as that has taken too long:
   * whatever is still to come moves nobody for it. Any other reveal ends only when
   * nothing can come of it.
   */
  endWait(): void {
    const reveal = this.#reveal;
    if (reveal?.isAwaiting && reveal.waitsForList) this.release();
    else this.settleHopeless();
  }

  /**
   * Brings the reader back to a place, over the next renders: to a row, or to an index
   * where nobody knows the row. Null leaves them be.
   */
  restore(place: ReaderPlace | null): void {
    const pending = this.#pending;
    // A reveal of a row that is still there goes on.
    if (pending && pending.key !== undefined && pending.key === place?.key) return;
    const calls = this.#calls;
    const { claim } = this.#scroller;
    this.release();
    // Whoever heard that a reveal has ended can have called for another, here or in
    // another list of the scroller: that is the later of the two, and keeps its place.
    if (calls !== this.#calls || claim !== this.#scroller.claim) return;
    // Or can have taken the element out: the run has ended, and takes no scroller.
    if (this.#options.signal.aborted) return;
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
    const index = pending.key === undefined ? pending.index : this.#options.indexOf(pending.key);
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

  /** Remembers the field of `event` for as long as the browser may still scroll to it. */
  #noteEdit(event: Event): void {
    if (!(event.target instanceof Element)) return;
    // Only where the browser does that. Anywhere else, scrolling that nothing else
    // explains is the reader's, also right after they have typed.
    if (!isGecko(event.target.ownerDocument.defaultView ?? window)) return;
    const isCounting = this.#editFrames > 0;
    this.#edited = event.target;
    this.#editFrames = EDIT_FRAMES;
    if (isCounting) return;
    const view = event.target.ownerDocument.defaultView ?? window;
    const count = () => {
      if (--this.#editFrames > 0 && !this.#options.signal.aborted)
        view.requestAnimationFrame(count);
      else this.#edited = null;
    };
    view.requestAnimationFrame(count);
  }

  /**
   * Whether scrolling that was not the list's is the browser bringing into view the field
   * that the reader has just typed in: it still has the focus, and is where the scroller
   * now shows it. Firefox does that a moment after the edit, from wherever a reveal made
   * meanwhile has gone, and without anything that the reader did since.
   */
  #isShowingEdit(): boolean {
    const field = this.#edited;
    if (!field?.isConnected || field.ownerDocument.activeElement !== field) return false;
    const { target } = this.#scroller;
    const box = field.getBoundingClientRect();
    if ("ownerDocument" in target) {
      const view = target.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    }
    return box.bottom > 0 && box.top < target.innerHeight;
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
  #seek(rows: ReadonlyMap<string, HTMLElement>, pending: ReaderPlace): void {
    const { indexOf, isPlaceholder, isLoading, isConfirmed, isUnavailable } = this.#options;
    if (pending.key === undefined) {
      this.#seekIndex(pending);
      return;
    }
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
   * Brings whatever is mounted at an index to its offset, once: with nobody to know the
   * row there, a page that arrives later has nothing to be held to.
   */
  #seekIndex(pending: { index: number; offset: number }): void {
    const at = [...this.#options.list.children].find(
      (row) => row.getAttribute("data-index") === String(pending.index),
    );
    if (!at) {
      this.#window.scrollToPlace(pending.index, pending.offset);
      return;
    }
    const scroller = this.#scroller;
    const delta = (at.getBoundingClientRect().top - scroller.top) / scroller.zoom + pending.offset;
    if (Math.abs(delta) > TOLERANCE) this.#window.scrollBy(delta);
    this.#pending = null;
  }

  /**
   * Px to scroll by so that the pending place is exact, or 0. Clears it when the row
   * is real, in place, and nothing is loading that could still move it.
   */
  #correction(rows: ReadonlyMap<string, HTMLElement>, loading: boolean): number {
    const scrollerTop = this.#scroller.top;
    const pending = this.#pending;
    const row = pending?.key === undefined ? undefined : rows.get(pending.key);
    if (!pending || !row || this.#options.isPlaceholder(row)) return 0;
    const delta =
      (row.getBoundingClientRect().top - scrollerTop) / this.#scroller.zoom + pending.offset;
    if (Math.abs(delta) > TOLERANCE) return delta;
    if (!loading) this.#pending = null;
    return 0;
  }

  #settleReveal(rows: ReadonlyMap<string, HTMLElement>): void {
    const reveal = this.#reveal;
    if (!reveal || reveal.isAwaiting) return;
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
    // A lookup that is still under way has nobody left to answer.
    reveal.lookup.abort();
    try {
      this.#options.onRevealEnd?.();
    } catch (error) {
      reportError(error);
    }
    try {
      if (row && reveal.focus) this.#options.focusRow(row);
    } catch (error) {
      // The row is there all the same, and the caller waits for it.
      reportError(error);
    }
    reveal.resolve(row);
  }
}

/** Whether the browser is Firefox, or another that is built on its engine. */
function isGecko(view: Window): boolean {
  // Every other engine says "like Gecko", without the build that follows the name here.
  return /\bGecko\/\d/.test(view.navigator.userAgent);
}

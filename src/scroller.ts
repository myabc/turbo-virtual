import { zoomOf } from "./css-zoom.ts";

type ScrollTarget = HTMLElement | Window;

/** Someone who is bringing a scroller to a place, over several renders. */
interface Seeker {
  /** Gives that up. */
  release(): void;
}

/** What the lists in one scroller have to know of each other. */
interface Shared {
  /** Where a list has last scrolled to; null once the reader has scrolled. */
  written: number | null;
  seeker: Seeker | null;
  /** Counts up each time a list begins to seek, or the reader scrolls. */
  claim: number;
  /** The list that last began to seek, also once it has arrived; null once the reader has scrolled. */
  claimant: Seeker | null;
}

const sharedByTarget = new WeakMap<ScrollTarget, Shared>();

/** What the list scrolls in: its host, an ancestor of that, or the window. */
export class Scroller {
  /** Null for the window. */
  readonly #element: HTMLElement | null;
  readonly #shared: Shared;

  /**
   * Finds the scroller that the `scroller` attribute of `host` names.
   *
   * @throws When that is not a selector, or matches no ancestor.
   */
  static of(host: HTMLElement): Scroller {
    const selector = host.getAttribute("scroller");
    if (selector === null) return new Scroller(host);
    if (selector === "window") return new Scroller(null);
    const element = host.closest<HTMLElement>(selector);
    if (!element) throw new TypeError(`No ancestor matches scroller="${selector}"`);
    // The page scrolls by the window, whose events these do not get.
    const isPage = [document.documentElement, document.body].includes(element);
    return new Scroller(isPage ? null : element);
  }

  private constructor(element: HTMLElement | null) {
    this.#element = element;
    let shared = sharedByTarget.get(this.target);
    if (!shared)
      sharedByTarget.set(
        this.target,
        (shared = { written: null, seeker: null, claim: 0, claimant: null }),
      );
    this.#shared = shared;
  }

  /** What scrolls, and what events of scrolling and of the reader arrive at. */
  get target(): ScrollTarget {
    return this.#element ?? window;
  }

  /** Px scrolled down. */
  get offset(): number {
    return this.#element ? this.#element.scrollTop : window.scrollY;
  }

  /** Whether the scroller is where a list has put it, this one or another. */
  get isWhereListPutIt(): boolean {
    const { written } = this.#shared;
    return written !== null && Math.abs(this.offset - written) <= 1;
  }

  /**
   * Scrolls by `delta` px at once, for a list that has changed height above where the
   * reader is. Not by way of that list's own scrolling, which would go on to where it
   * takes the reader to be.
   */
  moveBy(delta: number): void {
    // Not by `scrollTop`, which goes by the scroller's `scroll-behavior`: positions on the
    // way would read as the reader's.
    (this.#element ?? window).scrollBy({ top: delta, behavior: "instant" });
    this.noteListScroll();
  }

  /** Call after a list has scrolled. */
  noteListScroll(): void {
    this.#shared.written = this.offset;
  }

  /** Call when the reader has scrolled. */
  noteReaderScroll(): void {
    this.#shared.written = null;
    this.#shared.claim++;
    this.#shared.claimant = null;
  }

  /**
   * Whether another list was the last to take the scroller, and the reader has not scrolled
   * since. Where it is then is that list's doing: nothing to hold the reader to.
   */
  isTakenFrom(seeker: Seeker): boolean {
    const { claimant } = this.#shared;
    return claimant !== null && claimant !== seeker;
  }

  /**
   * Who last took the scroller: a list that began to seek, or the reader. Whoever noted it
   * and finds another number later has been overtaken, also when the other has arrived since.
   */
  get claim(): number {
    return this.#shared.claim;
  }

  /** Makes `seeker` the only one: two lists going to different places would never arrive. */
  startSeeking(seeker: Seeker): void {
    const previous = this.#shared.seeker;
    if (previous === seeker) return;
    // In place first: whoever hears of the release can have another list seek, which is
    // then the later of the two, and releases this one.
    this.#shared.seeker = seeker;
    this.#shared.claim++;
    this.#shared.claimant = seeker;
    previous?.release();
  }

  /** Call when `seeker` has given up. */
  stopSeeking(seeker: Seeker): void {
    if (this.#shared.seeker === seeker) this.#shared.seeker = null;
  }

  /** Height of the visible area; 0 while the scroller is hidden. */
  get height(): number {
    return this.#element ? this.#element.clientHeight : window.innerHeight;
  }

  /** The top edge of the visible area, in client coordinates. */
  get top(): number {
    if (!this.#element) return 0;
    return this.#element.getBoundingClientRect().top + this.#element.clientTop * this.zoom;
  }

  /** How many px in client coordinates it moves for each px it scrolls. */
  get zoom(): number {
    // The window does not scroll in the px of a zoomed page.
    return this.#element ? zoomOf(this.#element) : 1;
  }

  /** The offset of `element` from the top of the scroller's content. */
  offsetOf(element: Element): number {
    return (element.getBoundingClientRect().top - this.top) / this.zoom + this.offset;
  }

  /** Reports changes in size to `observer`, except the window's: virtual-core sees to those. */
  observeSize(observer: ResizeObserver): void {
    if (this.#element) observer.observe(this.#element);
  }

  /** Whether this scroller is the browser window. */
  get isWindow(): boolean {
    return this.#element === null;
  }
}

import { reportLoadError, reportLocateError, reportRefreshed, reportStale } from "./events.ts";
import { HttpPageSource } from "./http-page-source.ts";
import { fitsLayout } from "./layout-limit.ts";
import { isFormRow, readHostOrder, readInline, validateRowMarkup } from "./list-markup.ts";
import {
  checkedSource,
  type Page,
  type PageRequest,
  type PageRow,
  type PageSource,
} from "./page-loader.ts";
import { DEFAULT_PIN, PinnedRows } from "./pinned-rows.ts";
import type { Place } from "./place.ts";
import { type RevealLookup, ReaderPosition, type RevealOptions } from "./reader-position.ts";
import { Refresh, type RefreshResult } from "./refresh.ts";
import { bringBack, isUnplaced, parseRow, Renderer, setAside, shownHtml } from "./renderer.ts";
import type { RowLocation } from "./row-order.ts";
import { RowPages, type Staleness } from "./row-pages.ts";
import { RowWindow } from "./row-window.ts";
import { Scroller } from "./scroller.ts";
import { StaleList } from "./stale-list.ts";
import { connectTurbo, onTurboIdle, requestRefresh } from "./turbo-adapter.ts";

/** The rows that a run left in its list, and where they were then. */
interface LeftRows {
  list: HTMLElement;
  src: string | null;
  count: number;
  version: string;
  positions: RowLocation[];
  /** The selector that rows were pinned by. */
  pin: string;
  /** Why the list was out of date then; null when it was not. */
  stale: Staleness | null;
}

/**
 * `<turbo-virtual-list>`: windows the rows of a server-rendered list, and keeps the
 * reader's place when Turbo refreshes it by morphing. Only rows near the viewport are in
 * the DOM; the rest are fetched in pages. The attributes `src`, `count` (the number of all
 * rows) and `version` (a name for their order) are required. `offset` is the index of the
 * first row that the server rendered into the list, 0 when it is left out. `page-size`,
 * `estimated-height`, `anchor`, `scroller`, `pin`, `announce-position` and `recover` are
 * optional. The list learns the ids of rows as their pages arrive, and never has them all.
 *
 * When a page of rows shows that the list is out of date, it fires `turbo-virtual:stale`,
 * and leaves the refresh to the application. With `recover="auto"` it also refreshes
 * itself, unless a listener cancels the event: it reloads the closest `turbo-frame[src]`,
 * or else makes a replace visit to the current URL. It waits for what it can tell that
 * Turbo is doing, which is not everything; the README lists the limits.
 *
 * With the boolean attribute `announce-position`, off by default, rows get
 * `aria-setsize` and `aria-posinset`, and placeholders `aria-hidden="true"`. While on, it
 * overwrites any `aria-setsize` and `aria-posinset` the server put on rows, and turning it
 * off removes them rather than restoring them. Not yet checked with a screen reader.
 */
export class TurboVirtualListElement extends HTMLElement {
  static observedAttributes: string[] = [
    "count",
    "version",
    "src",
    "pin",
    "announce-position",
    "recover",
    "locate",
  ];

  #customSource: PageSource | null = null;
  #httpSource: PageSource | null = null;

  // Set by #start and valid until #stop.
  #list!: HTMLElement;
  #scroller!: Scroller;
  #renderer!: Renderer;
  #pages!: RowPages;
  #pins!: PinnedRows;
  #position!: ReaderPosition;
  #window!: RowWindow;
  #refresh!: Refresh;
  #staleList!: StaleList;
  /** Aborted by #stop; null while the element leaves its markup alone. */
  #running: AbortController | null = null;

  #connected = false;
  #updateQueued = false;
  /** The `src` of the rows in the DOM; null while none are ours. */
  #src: string | null = null;
  /** Whether to open at the start of the list, and not where the scroller is. */
  #returnsToStart = false;
  /** Whether the reader was at the opening edge when the previous run stopped. */
  #wasAtEdge = true;
  #hasWarnedOfInline = false;
  #hasWarnedOfForms = false;
  #hasWarnedOfReplacedList = false;
  #hasWarnedOfMargins = false;
  /** Whether enough rows have been looked at for margins since the element started. */
  #hasCheckedMargins = false;
  /** The rows looked at so far. */
  #checkedForMargins = new WeakSet<Element>();
  /** Whether Turbo has begun to morph the element since the last update. */
  #isMorphed = false;
  /** Whether `anchor` was `end` when the list started. */
  #anchorsEnd = false;
  /** The list element that a morph has brought since the host was last acted on. */
  #brought: Element | null = null;
  /**
   * The `src` that the host had when one last came: the source that its rows are of. Stays
   * when the host has been acted on, as what was brought is used only once the list starts.
   */
  #broughtFor: string | null = null;
  /**
   * The version and the offset that the host stated when the list of {@link #brought}
   * came: its rows are a slice of that order, and of no other that is stated later.
   */
  #broughtAs: string | null = null;
  /**
   * The list element that was in the host when a `src` was last named for it, and that
   * `src`: its rows came for that one. A list that is put in after a `src` was named came
   * for the `src` that the host has by then.
   */
  #listSeen: { list: Element | null; src: string | null } | null = null;
  /**
   * Whether a `src` was named since, with that list still in the host. A list that is
   * found in its place when yet another `src` is named came for the one before.
   */
  #isNamedSince = false;
  /**
   * Whether the rows of the list are being taken out for another `src`, and that was not
   * finished: what is in the list is then no state of any list, and is taken out anew.
   */
  #isDropping = false;
  /** Whether `locate` has changed since the host was last acted on. */
  #isLocateChanged = false;
  /**
   * Rows of a list that came rendered, as a snapshot of the page has it, which are kept
   * in it though nobody knows where in the order they are: they are pinned, and can hold
   * what the reader typed. Each is shown once a page or a lookup says where it goes.
   */
  #unplaced = new Map<string, HTMLElement>();
  /** Whether the lookup of those rows has failed, so that `retry()` makes it again. */
  #hasUnplacedFailed = false;
  /** Whether the list starts for another `src` without rows that came along for it. */
  #startsWithoutSlice = false;
  /** Whether the element itself is writing `count` and `version`, which proposes nothing. */
  #isReflecting = false;
  /**
   * Where the rows were that the last run left in the list, for a run that begins with the
   * same list as it was: this element put back into the document. Never for a copy of it.
   */
  #left: LeftRows | null = null;
  /**
   * Counts the starts, and the times the element is taken out: a start that is under way
   * tells by it whether it is still the one that counts, once application code has run.
   */
  #turn = 0;

  /**
   * Where pages come from: an {@link HttpPageSource} on `src`, unless set. One that is set
   * stays when `src` changes, so it has to read `src` itself if its rows depend on that.
   */
  get source(): PageSource | null {
    return this.#customSource ?? this.#httpSource;
  }

  set source(source: PageSource | null) {
    this.#customSource = source;
    if (!this.#running) return;
    const refresh = this.#refresh;
    const { call } = refresh;
    // The new source is asked at once, and can call `refresh()` as it is.
    this.#pages.sourceChanged();
    refresh.sourceChanged(call);
    // Whoever heard of that can have taken the list out.
    if (this.#running) this.#window.render();
  }

  /** The reader's place as last recorded. A copy: the element goes on using its own. */
  get place(): Place | null {
    // An element that never started has none.
    const last = this.#position?.last;
    return last ? { ...last } : null;
  }

  /** The number of all rows in the list, mounted or not. 0 before the element has started. */
  get count(): number {
    return this.#running ? this.#pages.order.size : 0;
  }

  /** The version of the order that the list shows. Null before the element has started. */
  get version(): string | null {
    return this.#running ? this.#pages.version : null;
  }

  /**
   * Whether the list is known to be out of date. True from when a page of rows does not fit
   * the list's `count` and `version`, also when `turbo-virtual:stale` is not fired for it
   * again. False once a refresh brings another `version`. After one that brings the same,
   * false only once what showed the list to be out of date has been asked again and fits:
   * that page or that lookup, and no other. So after a refresh of your own it tells
   * whether that has helped.
   */
  get stale(): boolean {
    return this.#running !== null && this.#pages.isStale;
  }

  /**
   * Scrolls to a row and waits until its content is mounted.
   *
   * @param options - `focus` focuses the row, or the first element in it that takes focus
   * when the row itself is not focusable.
   * @returns The row, or null when it is not in the list, could not be loaded, or
   * something else came first: the reader, another call (also on another list in the
   * same scroller), a new `src`. By then the list may already have scrolled. A key press
   * or pointer press that began before the call is not the reader coming first, so this
   * can be called from a listener of such an event.
   *
   * A list that is known to be stale answers no row, not even one that it shows, as the
   * order of any row may be wrong, and moves nobody. It answers null at once: call again
   * after the application's own refresh. Only while something is under way that can tell
   * does the promise wait for it: a refresh, or the element asking again for what showed
   * the list to be stale. With `recover="auto"` the element's refresh comes first, and
   * the answer is by the new order: the row where it is now, or null when it is gone. Null
   * too when `turbo-virtual:stale` is canceled, or the refresh does not help or takes over
   * 10 s.
   */
  reveal(key: string, options: RevealOptions = {}): Promise<HTMLElement | null> {
    if (!this.#running) return Promise.resolve(null);
    const pages = this.#pages;
    const refresh = this.#refresh;
    const position = this.#position;
    // Under way all the same, so that it ends whatever reveal there was, here or in
    // another list of the scroller; then it has no row to go to, and moves nobody.
    const none = () => position.reveal(key, options, () => Promise.resolve("missing"));
    // Where any row is may be wrong, and nothing is coming that would tell.
    if (pages.isRefuted && !this.#staleList.isBeingRefreshed && !refresh.isUnderWay) return none();
    const isKnown = pages.order.indexOf(key) !== undefined;
    // An order waits to take over, and no page comes meanwhile: only what is held is shown.
    // Not even that where its rows could not be looked up, until `retry()` asks again.
    if (refresh.hasFailed) return none();
    if (refresh.isBlocked && !(isKnown && pages.holds(key))) return none();
    // Where the row is, for a reveal that has to find out. In a list that is out of date
    // nothing is asked for it: it is told so at once, and asked again when the list is
    // refreshed, or is found to be up to date after all.
    const ask = (signal: AbortSignal): Promise<RevealLookup> => {
      if (pages.isStale) return Promise.resolve("stale");
      if (pages.order.indexOf(key) !== undefined) return Promise.resolve("found");
      if (!pages.canLocate) return Promise.resolve("missing");
      return this.#lookUp(key, signal);
    };
    if (pages.isStale) {
      // Out of date, and something is under way that can put it right: the reveal waits
      // for that. Nobody is moved to where a row is said to be meanwhile, known or not.
      // However a refresh ends, the reveal asks again then: see `onEnded` of the refresh.
      return position.reveal(key, options, ask);
    }
    if (isKnown) {
      const revealed = position.reveal(key, options);
      this.#window.render();
      return revealed;
    }
    // A list without rows has no row to show, unless a refresh is about to bring some.
    if (pages.order.size === 0 && !refresh.isUnderWay) return none();
    if (!pages.canLocate) {
      // Nobody knows where it is, and a source that only loads pages cannot find out: only
      // a refresh that is under way can still bring it.
      if (!refresh.isUnderWay) return none();
      return position.reveal(key, options, async () => {
        await refresh.whenEnded();
        return pages.order.indexOf(key) === undefined ? "missing" : "found";
      });
    }
    return position.reveal(key, options, ask);
  }

  /** Asks the source where a row is, for a reveal of it. */
  async #lookUp(key: string, signal: AbortSignal): Promise<RevealLookup> {
    const pages = this.#pages;
    const result = await pages.locate([key], signal);
    // Shown to be out of date meanwhile, by something else: where the row is said to be
    // is as much in doubt as where any row is.
    if (result.status === "located" && pages.isStale) return "stale";
    if (result.status === "located") return result.missing.includes(key) ? "missing" : "found";
    if (result.status === "inconsistent") return "stale";
    return result.status === "obsolete" ? "obsolete" : "failed";
  }

  /**
   * Asks the source for the list as it is now, and takes that over with the reader left in
   * place: another count and order, and the rows where the reader is. The other rows are
   * fetched again as they are needed. For a change that only the list shows; when the page
   * around it has changed too, refresh that instead.
   *
   * @returns How this call ended. It never rejects. A call that has to wait for a row
   * that is pinned or has focus, and cannot be looked up, settles once that row is let go
   * of. `turbo-virtual:refreshed` is fired when the list has changed.
   */
  refresh(): Promise<RefreshResult> {
    if (!this.#connected) return Promise.resolve({ status: "disconnected" });
    if (!this.#running) return Promise.resolve({ status: "failed" });
    return this.#refresh.direct();
  }

  /**
   * Requests pages again that failed to load, each once its rows are near the viewport.
   * A `turbo-virtual:error` event has told of each failure. A refresh that waits because
   * rows it must not lose could not be looked up, which `turbo-virtual:locate-error` has
   * told of, asks for them again.
   */
  retry(): void {
    if (!this.#running) return;
    this.#pages.retry();
    // A refresh that could not find its rows asks for them again.
    this.#refresh.retry();
    // As do rows that are kept without a place: only those that still have none.
    if (this.#running && this.#hasUnplacedFailed) void this.#locateUnplaced();
    if (this.#running) this.#window.render();
  }

  /**
   * Has rows fetched again when they are next needed, for changes the element cannot see.
   * A row in view stays as it is until its new content arrives. Requests under way for
   * these rows are given up, as they may bring the old content. A page that has failed
   * still takes {@link TurboVirtualListElement.retry}, unless every row is invalidated.
   *
   * @param key - The row; without it, every row.
   */
  invalidate(key?: string): void {
    if (!this.#running) return;
    if (key === undefined) this.#pages.invalidateAll();
    else this.#pages.invalidate(key);
    // What a refresh that is under way brings of it is from before.
    this.#refresh.invalidate(key);
    this.#window.render();
  }

  connectedCallback(): void {
    this.#connected = true;
    // One that was put in while the element was out of the page, with no `src` named after.
    this.#noteList();
    this.#start();
  }

  disconnectedCallback(): void {
    this.#connected = false;
    this.#turn++;
    document.removeEventListener("DOMContentLoaded", this.#startParsed);
    this.#stop("disconnected");
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    // Also out of the page, where nothing else of the host is acted on. Not for a `src`
    // that is written as it was, which names nothing.
    if (name === "src" && old !== value) this.#noteList(old);
    // Until then, connectedCallback is still to come and reads them all.
    if (!this.#connected) return;
    if (name === "recover") {
      // Until then, #start is still to come and reads it.
      if (this.#running) this.#staleList.recoverChanged();
    } else if (name === "count" || name === "version") {
      if (!this.#isReflecting) this.#refreshStarting();
    } else if (name === "locate") {
      // Read at each lookup. An order that waited for rows to be found can go on now: once
      // the host is done changing and has been acted on, so that it asks where the
      // attribute says in the end, and nothing of a list or an order that ends with it.
      this.#isLocateChanged = true;
      this.#queueUpdate();
    } else this.#queueUpdate();
  }

  /**
   * Notes which `src` the list element that is in the host has come for.
   *
   * @param before - The `src` that the host had until now, when it has just been named
   *   another.
   */
  #noteList(before?: string | null): void {
    const list = this.#findList();
    if (this.#listSeen?.list === list) {
      if (before !== undefined) this.#isNamedSince = true;
      return;
    }
    // Put in between two names: it came for the first of them. Otherwise it was put in
    // first, for the `src` that is named now. A host without a `src` named none.
    const isOfBefore = before != null && this.#isNamedSince;
    this.#listSeen = { list, src: isOfBefore ? before : this.getAttribute("src") };
    // Which was then named with this list in the host.
    this.#isNamedSince = isOfBefore;
  }

  /** As the list started: where it opens stays the same for as long as it runs. */
  get #opensAtEnd(): boolean {
    return this.#anchorsEnd && this.#scroller.target === this;
  }

  // ---- Lifecycle -----------------------------------------------------------

  /** Call while the DOM is still as the reader sees it. */
  #refreshStarting(): void {
    if (this.#running) this.#refresh.begin();
    this.#queueUpdate();
  }

  /**
   * Acts on new attributes and rows, once for all that change together. A morph is
   * synchronous, so by then it has finished.
   */
  #queueUpdate(): void {
    if (this.#updateQueued) return;
    this.#updateQueued = true;
    queueMicrotask(() => {
      // A morph can replace the list itself: for one with another tag, or when Turbo does
      // not take the two for the same element.
      const replaced = this.#running && this.#list.parentElement !== this;
      const isSameList = this.getAttribute("src") === this.#src;
      const restart = !this.#running || replaced || !isSameList;
      const isMorphed = this.#isMorphed;
      this.#isMorphed = false;
      const isLocateChanged = this.#isLocateChanged;
      this.#isLocateChanged = false;
      this.#updateQueued = false;
      // Out of the page: what a morph brought stays for the start that puts it back.
      if (!this.#connected) return;
      // Rows came for the `src` that their markup named. A script can have set another
      // since, in the same turn: they are not that list's.
      const brought = this.getAttribute("src") === this.#broughtFor ? this.#brought : null;
      const isForeign = this.#brought !== null && brought === null;
      this.#brought = null;
      // Another `src` is another list, which opens afresh in any case.
      if (replaced && isMorphed && isSameList) this.#warnOfReplacedList();
      // The list stays: a `src` that was named and put back meanwhile named no other.
      if (!restart) this.#isNamedSince = false;
      if (restart) {
        const wasRunning = this.#running !== null;
        this.#stop("superseded", brought);
        // No run to hand it to, as for a host that could not be read: it stays for the
        // start that follows.
        if (!wasRunning) this.#brought = brought;
        // Whoever was told that the old list has ended can have started the new one, or
        // have taken the element out.
        if (this.#connected && !this.#running) this.#start();
        return;
      }
      const refresh = this.#refresh;
      // Also for the list that stays: a `src` that is put back leaves what came for the
      // other one behind, rows and attributes of its list alike.
      if (isForeign) refresh.forget();
      refresh.endBatch();
      // A morph of the host has turned it on again, and the new order can be a while in
      // coming: until then the browser would scroll for what other lists do above.
      if (isMorphed) this.#turnOffScrollAnchoring();
      // What a morph brought is a slice of the list; a script that sets the host brings none.
      const staged = isMorphed ? refresh.staged : null;
      const proposal = this.#attempt(() => {
        const attributes = this.#readAttributes();
        const inline = staged && refresh.hasBegun ? readInline(this, staged as HTMLElement) : null;
        return { ...attributes, rows: inline?.rows ?? [], offset: inline?.offset ?? null };
      });
      if (!proposal) {
        // The list stays as it is, and the host says again what that is.
        if (refresh.hasBegun) refresh.reject();
        return;
      }
      this.#pins.selector = proposal.pin;
      if (refresh.hasBegun) {
        const { count, version, rows, offset } = proposal;
        const proposed = this.#attempt(() => {
          refresh.propose({ count, version, rows, offset, list: staged });
          return true;
        });
        if (!proposed) refresh.reject();
        return;
      }
      if (isLocateChanged) refresh.reconsider();
      this.#window.render();
    });
  }

  /** Has the host state the count and the version that the list has. */
  #reflect(): void {
    if (!this.#running) return;
    this.#isReflecting = true;
    try {
      const count = String(this.#pages.order.size);
      if (this.getAttribute("count") !== count) this.setAttribute("count", count);
      if (this.getAttribute("version") !== this.#pages.version) {
        this.setAttribute("version", this.#pages.version);
      }
    } finally {
      this.#isReflecting = false;
    }
  }

  /** One function, so that waiting twice still starts the element once. */
  readonly #startParsed = (): void => {
    if (!this.#running) this.#start();
  };

  #start(): void {
    // Defined before the page was parsed, the element connects without its children.
    if (document.readyState === "loading" && !this.#findList()) {
      document.addEventListener("DOMContentLoaded", this.#startParsed, { once: true });
      return;
    }
    const turn = ++this.#turn;
    const isOwner = () => this.#turn === turn;
    // As often as whoever is called meanwhile names another list, or puts one in.
    while (isOwner() && !this.#begin(isOwner)) {}
  }

  /**
   * Makes the list ready and starts a run with it. The rows and the list element are of
   * the application, which can answer what is done to them: by naming another list, by
   * putting another list element in, or by taking the element out or putting it back.
   * After each step that it can answer, this asks whether the start still counts.
   *
   * @param isOwner - Whether no other start has begun since, and the element was not
   *   taken out: otherwise whatever came after has the say.
   * @returns False when it is to begin again, for another `src` or list element.
   */
  #begin(isOwner: () => boolean): boolean {
    const named = this.getAttribute("src");
    /** How this start ends, when it is not to go on: see the return value. */
    const overtaken = (): boolean | null => {
      if (!isOwner()) return true;
      return this.getAttribute("src") === named ? null : false;
    };
    const isReadable = () =>
      this.#attempt(() => {
        if (!named) throw new TypeError("The src attribute is required");
        // Throws when the scroller that the host names is not there.
        Scroller.of(this);
        return this.#readAttributes();
      });
    if ((this.#src !== null && named !== this.#src) || this.#isDropping) {
      // Before anything of the old list is touched: a host that cannot be read leaves it.
      if (!isReadable()) return true;
      const end = this.#dropOldList(named, overtaken);
      if (end !== null) return end;
    }
    // A list element put in the place of this one's, for another `src` than the host
    // names in the end: also where that is the `src` that the list had all along.
    const put = this.#findList();
    const had = this.#list as HTMLElement | undefined;
    const seen = this.#listSeen;
    if (put && had && put !== had && seen?.list === put && seen.src !== named) {
      // As before a drop: a host that cannot be read leaves what is there.
      if (!isReadable()) return true;
      put.replaceChildren();
      // Empty, it is as much this list's as any.
      this.#listSeen = { list: put, src: named };
      this.#isNamedSince = false;
      // A row of the application's own can answer that it is taken out, also by
      // putting yet another list in, which is looked at anew.
      const end = overtaken() ?? (this.#findList() === put ? null : false);
      if (end !== null) return end;
      this.#startsWithoutSlice = true;
    }
    const markup =
      this.#attempt(() => this.#readMarkup()) ??
      // What the host states cannot be a list: it is refused as any such order is, and
      // the list that this element has just left is taken up as it was.
      (this.#statesLeft() ? this.#attempt(() => this.#readMarkup()) : null);
    if (!markup) return true;
    const { list, scroller, renderer, pin, src, inline } = markup;
    // The same list put back: it is as it was when it was taken out, whatever the host
    // states by now. That is an order to change to, as any that a script states.
    const left = this.#left;
    const resumed =
      inline === null && left?.list === list && left.src === this.getAttribute("src") ? left : null;
    const { count, version } = resumed ?? markup;
    const isChanged = resumed !== null && (markup.count !== count || markup.version !== version);
    // First of all: a rendered list that this element has not just left is a copy, and
    // where its rows were is not known. Those that are pinned stay all the same.
    const unplaced = new Map<string, HTMLElement>();
    this.#unplaced = unplaced;
    this.#hasUnplacedFailed = false;
    // From here on the rows in this list are those of `named`, whatever becomes of this
    // start: one that follows for another `src` takes them out, marked or not.
    this.#src = named;
    this.#list = list;
    this.#renderer = renderer;
    // Whoever answers what is done to the rows and the list from here to the mark can
    // have named another list, or put another list element in: what was read is then
    // not what a run is to start with, and this begins again.
    const moved = () => overtaken() ?? (this.#findList() === list ? null : false);
    // As the list has them by then: a row that answers can have put another in.
    for (const row of list.children as Iterable<HTMLElement>) {
      if (renderer.isPlaceholder(row) || row.id === "") continue;
      const isKept = isUnplaced(row) || (markup.isRendered && !resumed && row.matches(pin));
      if (!isKept) continue;
      setAside(row);
      const end = moved();
      if (end !== null) return end;
      unplaced.set(row.id, row);
    }
    // Before anything else reads the rows: a snapshot of the page has our traces.
    for (const step of [() => renderer.clear(), () => renderer.mark()]) {
      step();
      const end = moved();
      if (end !== null) return end;
    }
    // Only now: with our traces in it, what is kept of a row would not be what the row is,
    // and the first render would update it. A row that was hidden would be hidden again.
    const kept = markup.isRendered ? readRows(list) : [];

    // What the list starts with stays for the run: a morph that brings other settings
    // would lay out anew a list that the reader is in.
    this.#anchorsEnd = this.getAttribute("anchor") === "end";
    const estimatedHeight = this.#number("estimated-height", 88);
    const pageSize = this.#number("page-size", 32);
    this.#hasCheckedMargins = false;
    this.#checkedForMargins = new WeakSet();
    this.#scroller = scroller;
    this.#pins = new PinnedRows(list, pin, {
      isHidden: () => this.#window.isHidden,
      isPlaceholder: (row) => renderer.isPlaceholder(row),
      isUnavailable: (key) => this.#pages.unavailable(key),
      onChange: () => {
        this.#window.render();
        // A row that is let go of can be what a new order waited for.
        if (this.#running) this.#refresh.reconsider();
      },
    });
    this.#httpSource = src;
    this.#running = new AbortController();
    const { signal } = this.#running;
    const staleList = (this.#staleList = new StaleList({
      isStale: () => this.#pages.isStale,
      isReconciling: () => this.#refresh.isUnderWay,
      // Not by a render, which a hidden list does without.
      onGivenUp: (isOverdue) => {
        // The reveal there is by then is of the run after this one.
        if (signal.aborted) return;
        // The time is up for whatever reveal the stale list kept waiting, also one that is
        // on its way to a row: a refresh that is still under way moves nobody for it.
        if (isOverdue && this.#pages.isStale) this.#position.release();
        else if (isOverdue) this.#position.endWait();
        else this.#position.settleHopeless();
      },
      // A listener can take the element out, which ends this run.
      report: (detail) => reportStale(this, detail) && !signal.aborted,
      recovers: () => this.getAttribute("recover") === "auto",
      onIdle: (idle) => onTurboIdle(this, idle, signal),
      requestRefresh: () => requestRefresh(this),
      signal,
    }));
    const locator = () => this.#locator();
    this.#pages = new RowPages({
      source: {
        load: (request) => this.#loadPage(request),
        // Read at each lookup: whether rows can be looked up is for the source of then to say.
        get locate() {
          return locator();
        },
      },
      pageSize,
      count,
      version,
      protectedKeys: () => this.#protectedKeys(),
      // Out of date as it was when it was taken out, from the first render on.
      stale: resumed?.stale,
      onChange: () => this.#window.render(),
      onStale: (reason) => staleList.found({ reason }),
      onError: (offset, error) => reportLoadError(this, { offset, error }),
      onLocateError: (keys, error) => reportLocateError(this, { keys, error }),
      // A reveal that waited to hear whether the list is up to date goes on, or ends.
      onChecked: (missing = []) => {
        // Said to be gone by the very answer that shows the list to be up to date.
        this.#dropUnplaced(missing);
        this.#position.lookUpAgain();
        this.#position.settleHopeless();
      },
    });
    this.#window = new RowWindow({
      host: this,
      scroller,
      list,
      order: () => this.#pages.order,
      onReorder: () => renderer.forgetPositions(),
      estimatedHeight: () => estimatedHeight,
      opensAtEnd: () => this.#opensAtEnd,
      returnsToStart: this.#returnsToStart,
      reserve: (total) => renderer.reserve(total),
      signal,
      delegate: {
        mount: (items, total, margin) => {
          const result = this.#pins.updating(() =>
            renderer.render(
              items,
              total,
              margin,
              (key) => this.#pages.get(key),
              (key) => this.#pins.isHeld(key),
              signal,
            ),
          );
          // Restoring focus can have the list taken out as well.
          if (!result || signal.aborted) return null;
          const { rows, removed, identified } = result;
          this.#pages.evicted(removed);
          this.#warnOfMargins(rows);
          const measure: HTMLElement[] = [];
          for (const row of rows.values()) {
            if (!renderer.isPlaceholder(row)) measure.push(row);
          }
          return { rows, measure, identified, holdPlace: this.#position.isSeeking };
        },
        settled: (items, rows) => {
          // Each can have the application take the list out: by its source, or as focus moves.
          this.#pages.want(items.map((item) => item.index));
          // It can also have given up the requests that a reveal waits for, to be made anew.
          if (signal.aborted || this.#window.rendersAgain) return;
          this.#position.afterRender(rows);
          if (signal.aborted) return;
          this.#pins.afterRender(rows);
        },
        updatePins: () => {
          // Before the pinned rows are read: one that has a place now is one of them.
          this.#placeUnplaced();
          return this.#pins.update();
        },
        pinnedKeys: () => this.#pins.staysMounted,
        keepsOffsetIn: (index) => this.#position.keepsOffsetIn(index),
        onScroll: (notice) => this.#position.onScroll(notice),
        onHidden: () => {
          this.#pins.holdWhenHidden();
          this.#position.settleHopeless();
        },
      },
    });
    this.#position = new ReaderPosition({
      window: this.#window,
      scroller,
      list,
      opensAtEnd: () => this.#opensAtEnd,
      indexOf: (key) => this.#pages.order.indexOf(key),
      isPlaceholder: (row) => renderer.isPlaceholder(row),
      isLoading: () => this.#pages.loading,
      isConfirmed: (key) => this.#pages.isConfirmed(key),
      isUnavailable: (key) => this.#pages.unavailable(key),
      isHopeless: (key) =>
        // A refresh that is under way can put a stale list right as well, whoever began
        // it: a call of `refresh()`, or an order that a script states.
        this.#pages.isHopeless(
          key,
          staleList.isBeingRefreshed || (this.#pages.isStale && this.#refresh.isUnderWay),
        ) ||
        // Nothing that the list has can be gone by until `retry()` has found its rows.
        this.#refresh.hasFailed ||
        // No page comes while an order waits to take over.
        (this.#refresh.isBlocked && !this.#pages.holds(key)),
      onRevealEnd: () => this.#pages.prune(),
      focusRow: (row) => this.#pins.focus(row),
      signal,
    });
    const pinWatch = new MutationObserver(() => {
      if (!signal.aborted) this.#refresh.reconsider();
    });
    this.#refresh = new Refresh({
      window: this.#window,
      pages: this.#pages,
      pins: this.#pins,
      position: this.#position,
      staleList,
      scroller,
      list,
      pageSize,
      isPlaceholder: (row) => renderer.isPlaceholder(row),
      adopt: (next) => renderer.adoptAttributes(next),
      reflect: () => this.#reflect(),
      onTakenOver: (released) => {
        // Kept without a place, and not in the order that counts now.
        this.#dropUnplaced(released);
        // A morph of the host has turned it on again.
        this.#turnOffScrollAnchoring();
      },
      onRefreshed: (detail) => reportRefreshed(this, detail),
      followsEnd: () => this.#opensAtEnd && this.#position.isAtEdge,
      onError: (offset, error) => reportLoadError(this, { offset, error }),
      onDeferral: (waits) => {
        if (waits) pinWatch.observe(list, { attributes: true, subtree: true });
        else pinWatch.disconnect();
      },
      // However a refresh ends, also one that nothing comes of: a reveal that has found
      // the list stale, before it began or while it was read, asks again, and ends when
      // there is nothing left to wait for. Once whoever ended the refresh is done.
      onEnded: () =>
        queueMicrotask(() => {
          if (signal.aborted) return;
          this.#position.lookUpAgain();
          this.#position.settleHopeless();
        }),
      signal,
    });
    // Focus that moves tells of itself; a Pin that is set or taken off does not.
    const reconsider = () => queueMicrotask(() => this.#running && this.#refresh.reconsider());
    list.addEventListener("focusin", reconsider, { signal });
    list.addEventListener("focusout", reconsider, { signal });
    signal.addEventListener("abort", () => pinWatch.disconnect());
    // A list that a script takes out or replaces says nothing on the host: this run ends
    // all the same, and with it whatever was under way for the list that is gone.
    const listWatch = new MutationObserver(() => {
      if (this.#running && list.parentElement !== this) this.#queueUpdate();
    });
    listWatch.observe(this, { childList: true });
    signal.addEventListener("abort", () => listWatch.disconnect());
    const disconnectTurbo = connectTurbo(this, list, {
      refreshStarting: () => {
        this.#isMorphed = true;
        this.#refreshStarting();
      },
      refreshList: (next) => {
        this.#warnOfForms(next.children);
        // Nothing of it counts until the order that came with it does.
        this.#brought = next;
        this.#broughtFor = this.getAttribute("src");
        this.#broughtAs = this.#statedSlice();
        this.#refresh.receive(next);
      },
    });
    signal.addEventListener("abort", disconnectTurbo);

    if (inline) this.#pages.opened(inline.rows, inline.offset);
    // What a rendered list has kept can be older than the server's rows, and says nothing
    // of where they are: only this element itself can know that, from its last run.
    else this.#restore(kept, count, version);
    this.#left = null;

    list.style.boxSizing = "border-box";
    this.#turnOffScrollAnchoring();
    if (this.#anchorsEnd && !this.#opensAtEnd) {
      console.error(
        'turbo-virtual-list: anchor="end" does not work with an outer scroller yet; using "start"',
        this,
      );
    }
    // What a morph brought is taken, or was for another list. Not what came for this
    // one while the host is still to be acted on, which reads it once more.
    if (!this.#updateQueued || this.#broughtFor !== named) this.#brought = null;
    this.#listSeen = { list, src: named };
    this.#isNamedSince = false;
    this.#warnOfInline();
    this.#window.start();
    // Its first render can have the application take the list out.
    if (signal.aborted) return true;
    this.#pins.observe(signal);
    void this.#locateUnplaced();
    if (isChanged) this.#refreshStarting();
    return true;
  }

  /**
   * How the source that is set now looks rows up, with the list's id for it to tell its
   * answer by. Undefined when it cannot: a source that only loads serves a list that is
   * only scrolled.
   */
  #locator(): PageSource["locate"] {
    const source = this.source;
    // Read once, and bound: a getter can answer otherwise by the time it would be called.
    const locate = source?.locate?.bind(source);
    if (!locate) return undefined;
    return (request) => locate(this.id ? { ...request, hostId: this.id } : request);
  }

  /**
   * The list's own source for `src`. It looks rows up where the `locate` attribute says
   * at the time of each lookup, and all parts of that lookup there: without a value where
   * the pages come from, else at that URL, as the document resolves it then. Without the
   * attribute it has no `locate` at all, so that whoever wraps it can tell.
   */
  #hostSource(src: string): HttpPageSource {
    // Resolved once, for pages and for a `locate` without a value alike: what the base of
    // the document is by the time of a lookup has nothing to say about where the rows are.
    const pages = new URL(src, document.baseURI);
    const source = new HttpPageSource(pages);
    Object.defineProperty(source, "locate", {
      configurable: true,
      enumerable: true,
      get: (): PageSource["locate"] => {
        const locate = this.getAttribute("locate");
        if (locate === null) return undefined;
        return (request) => new HttpPageSource(pages, { locate }).locate!(request);
      },
    });
    return source;
  }

  /**
   * Loads a page from the source that is set now, and takes it only when its form and its
   * rows are as a page has to be. The element's own source has checked that already.
   */
  async #loadPage(request: PageRequest): Promise<Page> {
    const asked = this.id ? { ...request, hostId: this.id } : request;
    const source = this.#customSource
      ? checkedSource(() => this.#customSource!, validateRowMarkup)
      : this.#httpSource!;
    const page = await source.load(asked);
    if (page.rows.some(({ html }) => isFormRow(html))) this.#warnOfForm();
    return page;
  }

  /**
   * The keys whose positions are still needed when no row of them is mounted or held: of
   * the reader's place, and of rows that are pinned or wait for focus. Only reads.
   */
  *#protectedKeys(): Iterable<string> {
    const place = this.#position.last;
    if (place) yield place.key;
    // From the call on: what a lookup learns of it has to last until it is mounted.
    const revealed = this.#position.revealKey;
    if (revealed !== null) yield revealed;
    yield* this.#pins.staysMounted;
    // Focus that a refresh carries to a row that is not mounted yet, nor held so far.
    const focused = this.#pins.awaitsFocus;
    if (focused !== null) yield focused;
    // For as long as a new order waits: what is brought over is told by where it was.
    yield* this.#refresh.keys();
  }

  /**
   * Has the host say again what the list had when the run before this one left it, when
   * it is still that list. Answers whether it is.
   */
  #statesLeft(): boolean {
    const left = this.#left;
    if (!left || left.list !== this.#findList() || left.src !== this.getAttribute("src")) {
      return false;
    }
    this.#isReflecting = true;
    try {
      this.setAttribute("count", String(left.count));
      this.setAttribute("version", left.version);
    } finally {
      this.#isReflecting = false;
    }
    // A pin that is no selector as well: rows are pinned by the one that was in use.
    if (!isSelector(this, this.getAttribute("pin") ?? DEFAULT_PIN)) {
      if (left.pin === DEFAULT_PIN) this.removeAttribute("pin");
      else this.setAttribute("pin", left.pin);
    }
    return true;
  }

  /**
   * Shows the rows that were kept without a place, as far as the order says by now where
   * they go: the render that follows mounts each at its index, the very element. One that
   * is no longer pinned, or was taken out of the list, is nothing to keep any more.
   */
  #placeUnplaced(): void {
    for (const [key, row] of this.#unplaced) {
      const isGone = row.parentElement !== this.#list;
      if (!isGone && !row.matches(this.#pins.selector)) row.remove();
      else if (isGone || this.#pages.order.indexOf(key) !== undefined) bringBack(row);
      else continue;
      this.#unplaced.delete(key);
    }
  }

  /**
   * Asks the source where the rows are that are kept without a place, when it can look
   * rows up. One that is not in the list is taken out: only that answer says so. A lookup
   * that fails is made once more and then told of; the pages come all the same, and can
   * say where a row is as well.
   */
  async #locateUnplaced(): Promise<void> {
    const running = this.#running;
    const pages = this.#pages;
    if (!running || this.#unplaced.size === 0 || !pages.canLocate) return;
    this.#hasUnplacedFailed = false;
    const result = await pages.locate(this.#unplaced.keys(), running.signal, { retries: 1 });
    if (this.#running !== running) return;
    if (result.status === "failed") this.#hasUnplacedFailed = true;
    if (result.status !== "located") return;
    this.#dropUnplaced(result.missing);
    this.#window.render();
  }

  /** Takes out the rows among `keys` that are kept without a place: they are not in the list. */
  #dropUnplaced(keys: Iterable<string>): void {
    for (const key of keys) {
      this.#unplaced.get(key)?.remove();
      this.#unplaced.delete(key);
    }
  }

  /**
   * Ends the run of the element.
   *
   * @param reason - Why: the element has left the document, or another list takes over
   * while it is in it. What a call of `refresh()` answers that was under way.
   */
  #stop(reason: "disconnected" | "superseded", brought: Element | null = null): void {
    const running = this.#running;
    if (!running) return;
    // Read before aborting: aborting closes RowWindow, after which isAtEdge only
    // answers its last recorded value.
    this.#wasAtEdge = this.#position.isAtEdge;
    this.#returnsToStart &&= !this.#window.isOpen;
    // Whoever is told of the end can put the element back, which starts it anew: what is
    // ended here is this run alone.
    const refresh = this.#refresh;
    const position = this.#position;
    const pages = this.#pages;
    this.#left = this.#leave();
    this.#running = null;
    refresh.stop(reason, brought);
    running.abort();
    position.release();
    pages.reset();
  }

  /**
   * Notes where the rows are that stay in the list as the run ends, and why the list is
   * out of date when it is: a run that takes the same list up again goes on from there.
   */
  #leave(): LeftRows | null {
    const pages = this.#pages;
    const positions: RowLocation[] = [];
    for (const row of this.#list.children) {
      if (this.#renderer.isPlaceholder(row) || row.id === "") continue;
      const index = pages.order.indexOf(row.id);
      if (index !== undefined) positions.push({ key: row.id, index });
    }
    return {
      list: this.#list,
      src: this.#src,
      count: pages.order.size,
      version: pages.version,
      positions,
      pin: this.#pins.selector,
      stale: pages.staleness,
    };
  }

  /**
   * Takes the rows that a rendered list has kept, and where they were when this element
   * last ran with this very list, `src`, count and version.
   */
  #restore(kept: readonly PageRow[], count: number, version: string): void {
    const left = this.#left;
    const isSame =
      left !== null &&
      left.list === this.#list &&
      left.src === this.#src &&
      left.count === count &&
      left.version === version;
    const keys = new Set(kept.map(({ key }) => key));
    const positions = isSame ? left.positions.filter(({ key }) => keys.has(key)) : [];
    try {
      this.#pages.restored(kept, positions);
    } catch {
      // Rows have been moved or copied in the list meanwhile: where they are is not known.
      this.#pages.restored(kept, []);
    }
  }

  /** The version and the offset that the host states: which slice of which order rows are. */
  #statedSlice(): string {
    const offset = this.getAttribute("offset");
    // None is the start of the list, as a slice is read.
    const at = offset === null ? 0 : Number(offset);
    const slice = offset?.trim() !== "" && Number.isFinite(at) ? at : offset;
    return `${this.getAttribute("version")}\n${slice}`;
  }

  /**
   * Takes the rows of another `src` out, and puts in those that a morph brought for this
   * one, with the attributes of their list. Begun anew by a start that follows one that
   * did not finish it: from the first row that is touched, what is in the list is no
   * state of any list.
   *
   * @param named - The `src` that the start is for.
   * @param overtaken - How the start ends, when it is not to go on, asked after each step
   *   that the application can answer.
   * @returns What `overtaken` said, or null when the start goes on.
   */
  #dropOldList(named: string | null, overtaken: () => boolean | null): boolean | null {
    // A `src` that was put back while the rows were taken out is the same list still.
    const isOther = named !== this.#src;
    // Of the run before, where there was one: a first start that did not get as far as
    // a run has left the list and its renderer, and nothing that a morph brought.
    const refresh = this.#refresh as Refresh | undefined;
    const list = this.#list;
    const renderer = this.#renderer;
    // Rows came for the `src` that the host had then, as a slice of the order that it
    // stated then. Whoever was told that the old list has ended can have set yet another
    // `src` since, and a script can have stated another order while the element was out
    // of the page: nothing that a morph brought is of those.
    if (named !== this.#broughtFor || this.#statedSlice() !== this.#broughtAs) {
      refresh?.forget();
      this.#brought = null;
    }
    // An element put back after a morph starts before it has acted on the morph, or
    // was out of the page when it would have.
    else if (this.#brought) refresh?.receive(this.#brought);
    const staged = refresh?.staged ?? null;
    const rows = refresh?.rows ?? [];
    /**
     * The application has put another list element in the place of the old one, which
     * is left alone. The new one is read with its rows, unless it was there already
     * when another `src` was named: those rows are of that list, and none of them stays.
     */
    const replaced = (): boolean | null => {
      const now = this.#findList();
      const isForeign = this.#listSeen?.list === now && this.#listSeen.src !== named;
      if (isForeign) {
        now?.replaceChildren();
        // A row of the application's own can answer that it is taken out.
        const end = overtaken();
        if (end !== null) return end;
        // Or by putting yet another list in, which is looked at as this one was.
        if (this.#findList() !== now) return replaced();
        // Empty, it is as much this list's as any: it is not emptied again.
        this.#listSeen = { list: now, src: named };
        this.#isNamedSince = false;
      }
      this.#startsWithoutSlice = isForeign;
      // Another list in any case: the reader is not left in the middle of it.
      this.#returnsToStart ||= !this.#wasAtEdge;
      this.#isDropping = false;
      this.#src = named;
      return null;
    };
    const steps = [
      // First: what came can be a copy of a rendered list, and have its marks.
      () => staged && renderer.adoptAttributes(staged),
      () => renderer.clear(),
      // What comes in is a slice at the offset that the host has now.
      () => renderer.unmark(),
      // Without what holds no element, which `Refresh.apply` leaves out as well.
      () => list.replaceChildren(...rows.flatMap((html) => parseRow(html) ?? [])),
    ];
    for (const [at, step] of steps.entries()) {
      // A list element or a row of the application's own can answer each of these.
      if (this.#findList() !== list) return replaced();
      // The attributes of a list say nothing of its rows: those stay what they were.
      if (at > 0) this.#isDropping = true;
      step();
      const end = overtaken();
      if (end !== null) return end;
    }
    if (this.#findList() !== list) return replaced();
    // A reader who has not come to the list yet, or has just begun it, is not moved.
    // Only now: a `src` that is put back meanwhile leaves the reader where they were.
    if (isOther) this.#returnsToStart ||= !this.#wasAtEdge;
    // A script that sets `src` brings no rows, and the host's offset is of rows long gone.
    this.#startsWithoutSlice = staged === null;
    // Rows came as a slice of the order that the host stated then. Whoever answered any
    // of the steps can have stated another: they are not rows of that one.
    if (staged && this.#statedSlice() !== this.#broughtAs) {
      list.replaceChildren();
      // A row of the application's own can answer that it is taken out.
      const end = overtaken();
      if (end !== null) return end;
      if (this.#findList() !== list) return replaced();
      this.#startsWithoutSlice = true;
    }
    this.#isDropping = false;
    this.#src = named;
    return null;
  }

  /**
   * The browser would correct the offset for changes the element corrects it for. In an
   * outer scroller this keeps it from doing so by our rows, though not by what is around.
   */
  #turnOffScrollAnchoring(): void {
    this.style.overflowAnchor = "none";
  }

  /** An inline box has no height to scroll in, which looks the same as a hidden list. */
  #warnOfInline(): void {
    if (this.#hasWarnedOfInline || this.#scroller.target !== this) return;
    if (getComputedStyle(this).display !== "inline") return;
    this.#hasWarnedOfInline = true;
    console.warn(
      "turbo-virtual-list: no rows are loaded while the element is display: inline; " +
        "give it display: block and a height",
      this,
    );
  }

  /**
   * A form's controls stand by their names in the place of its own properties and methods,
   * so with one named `id` or `contains` the row has no key, or a call on it throws. Hence
   * it is asked before anything is read from a row, and not by a property such as `localName`.
   */
  #warnOfForms(rows: Iterable<Element>): void {
    if ([...rows].some((row) => row instanceof HTMLFormElement)) this.#warnOfForm();
  }

  #warnOfForm(): void {
    if (this.#hasWarnedOfForms) return;
    this.#hasWarnedOfForms = true;
    console.warn(
      "turbo-virtual-list: a row is a form, which breaks the list when a control in it has a " +
        "name such as id, contains or matches; put the form inside the row",
      this,
    );
  }

  /**
   * A row's margin is in neither its measured height nor the padding that stands in for
   * the rows left out, so each row with one moves the others from where they are taken to
   * be. Looks at each row with content once, until a render has had two of them: a rule
   * such as `li + li` gives the first row no margin. In that render it looks at all of
   * them, as a row that was the first before may have a margin now.
   */
  #warnOfMargins(rows: ReadonlyMap<string, HTMLElement>): void {
    if (this.#hasCheckedMargins || this.#hasWarnedOfMargins) return;
    const real = [...rows.values()].filter((row) => !this.#renderer.isPlaceholder(row));
    this.#hasCheckedMargins = real.length >= 2;
    const hasMargin = real.some((row) => {
      if (!this.#hasCheckedMargins && this.#checkedForMargins.has(row)) return false;
      this.#checkedForMargins.add(row);
      const { marginTop, marginBottom } = getComputedStyle(row);
      // An inline margin at the top is ours, for the rows left out above a pinned one.
      return px(marginBottom) !== 0 || (row.style.marginTop === "" && px(marginTop) !== 0);
    });
    if (!hasMargin) return;
    this.#hasWarnedOfMargins = true;
    console.warn(
      "turbo-virtual-list: rows have a margin-top or margin-bottom, which is not counted " +
        "in the height of the list, so rows are not where the list expects them; " +
        "use padding inside the rows",
      this,
    );
  }

  /**
   * Turbo pairs the old list with the new one by their ids, or by ids of rows that both
   * have. Without either it puts the new list in, the element starts over, and the reader's
   * place is lost. So it is for a list without an id, and for one whose id is another, or
   * gone, in the new markup. Not for a list with another tag, which no id would keep.
   */
  #warnOfReplacedList(): void {
    const next = this.#findList();
    if (this.#hasWarnedOfReplacedList || next?.localName !== this.#list.localName) return;
    if (this.#list.id !== "" && next.id === this.#list.id) return;
    this.#hasWarnedOfReplacedList = true;
    console.warn(
      "turbo-virtual-list: a morph replaced the list element, and the reader's place is lost; " +
        "give the element with data-turbo-virtual-list an id that stays the same, " +
        "so that Turbo morphs it",
      this,
    );
  }

  #findList(): HTMLElement | null {
    return this.querySelector<HTMLElement>(":scope > [data-turbo-virtual-list]");
  }

  /** Checks everything the element needs before it touches the DOM. */
  #readMarkup() {
    const src = this.getAttribute("src");
    if (!src) throw new TypeError("The src attribute is required");
    const list = this.#findList();
    if (!list) throw new TypeError("A child with data-turbo-virtual-list is required");
    if (list instanceof HTMLTemplateElement) {
      throw new TypeError("The list in the page has to be an element, not a template");
    }
    const renderer = new Renderer(
      list,
      this.querySelector<HTMLTemplateElement>(":scope > template[data-turbo-virtual-placeholder]"),
      () => (this.hasAttribute("announce-position") ? this.#pages.order.size : null),
    );
    this.#warnOfForms(list.children);
    // What a renderer has left in a list is no slice: rows between those that stayed are
    // missing, and the host's offset is that of the markup it first had.
    // Told by what is the list's own to set. Not by `data-index`, which a row of the page
    // can have for its own ends before the list has put its own there.
    const isRendered =
      renderer.isMarked || [...list.children].some((row) => renderer.isPlaceholder(row));
    const inline = isRendered || this.#startsWithoutSlice ? null : readInline(this, list);
    const attributes = this.#readAttributes();
    // Only now: a host that cannot be read yet is tried again, for the same list.
    this.#startsWithoutSlice = false;
    if (
      isRendered &&
      [...list.children].some((row) => !renderer.isPlaceholder(row) && row.id === "")
    ) {
      throw new TypeError("Every row needs an id");
    }
    const scroller = Scroller.of(this);
    const source = this.#hostSource(src);
    return { ...attributes, list, scroller, renderer, inline, isRendered, src: source };
  }

  /**
   * The attributes that can change without starting over. Not `offset`: that is of the
   * rows in markup that has just come, and is read with them. Whatever it says counts
   * for nothing in a list that has its rows, or when a script states an order.
   *
   * @throws TypeError when one is missing or malformed, or the list is too long to lay out.
   */
  #readAttributes(): { count: number; version: string; pin: string } {
    const { count, version } = readHostOrder(this);
    if (!fitsLayout(count)) throw new TypeError(`A list of ${count} rows is too long to lay out`);
    const pin = this.getAttribute("pin") ?? DEFAULT_PIN;
    // Throws when it is not a selector.
    this.matches(pin);
    return { count, version, pin };
  }

  /** Answers null, and says why on the console, when `read` throws. */
  #attempt<T>(read: () => T): T | null {
    try {
      return read();
    } catch (error) {
      console.error("turbo-virtual-list:", error instanceof Error ? error.message : error, this);
      return null;
    }
  }

  #number(attribute: string, fallback: number): number {
    const value = Number.parseInt(this.getAttribute(attribute) ?? "", 10);
    return value > 0 ? value : fallback;
  }
}

/** The rows of a list without placeholders, each as it is when it is shown. */
function readRows(list: HTMLElement): PageRow[] {
  return ([...list.children] as HTMLElement[]).map((row) => ({
    key: row.id,
    html: shownHtml(row),
  }));
}

/** Whether `selector` is one that `element` can be matched against. */
function isSelector(element: Element, selector: string): boolean {
  try {
    element.matches(selector);
    return true;
  } catch {
    return false;
  }
}

/** A CSS length in px as a number, 0 when it is not one. */
function px(length: string): number {
  return Number.parseFloat(length) || 0;
}

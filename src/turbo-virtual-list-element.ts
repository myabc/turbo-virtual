import { reportLoadError, reportStale } from "./events.ts";
import { HttpPageSource } from "./http-page-source.ts";
import { KeyList } from "./key-list.ts";
import type { Page, PageRequest, PageSource } from "./page-loader.ts";
import { DEFAULT_PIN, PinnedRows } from "./pinned-rows.ts";
import type { Place } from "./place.ts";
import { ReaderPosition, type RevealOptions } from "./reader-position.ts";
import { Refresh } from "./refresh.ts";
import { parseRow, Renderer } from "./renderer.ts";
import { RowPages } from "./row-pages.ts";
import { RowWindow } from "./row-window.ts";
import { Scroller } from "./scroller.ts";
import { StaleList } from "./stale-list.ts";
import { connectTurbo, onTurboIdle, requestRefresh } from "./turbo-adapter.ts";

/**
 * `<turbo-virtual-list>`: windows the rows of a server-rendered list, and keeps the
 * reader's place when Turbo refreshes it by morphing. Only rows near the viewport are in
 * the DOM; the rest are fetched in pages. The attributes `src`, `keys` (the ids of all
 * rows, separated by spaces) and `version` are required; `page-size`, `estimated-height`, `anchor`,
 * `scroller`, `pin`, `announce-position` and `recover` are optional.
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
    "keys",
    "version",
    "src",
    "pin",
    "announce-position",
    "recover",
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
    this.#pages.sourceChanged();
    this.#window.render();
  }

  /** The reader's place as last recorded. A copy: the element goes on using its own. */
  get place(): Place | null {
    // An element that never started has none.
    const last = this.#position?.last;
    return last ? { ...last } : null;
  }

  /** The keys of all rows in list order, mounted or not. A copy, for tests and debugging. */
  get keys(): string[] {
    // An element that never started has none.
    return [...(this.#pages?.keys.keys ?? [])];
  }

  /**
   * Whether the list is known to be out of date. True from when a page of rows does not fit
   * `keys` and `version`, also when `turbo-virtual:stale` is not fired for it again. False
   * once a refresh brings other `keys` or another `version`, or once a page requested after
   * a refresh fits. So after a refresh of your own it tells whether that has helped.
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
   * order of any row may be wrong. It answers null at once: call again after the
   * application's own refresh. With `recover="auto"` the element's refresh comes first, and
   * the answer is by the new order: the row where it is now, or null when it is gone. Null
   * too when `turbo-virtual:stale` is canceled, or the refresh does not help or takes over
   * 10 s.
   */
  reveal(key: string, options: RevealOptions = {}): Promise<HTMLElement | null> {
    if (!this.#running || !this.#pages.keys.has(key)) return Promise.resolve(null);
    const revealed = this.#position.reveal(key, options);
    this.#window.render();
    return revealed;
  }

  /**
   * Requests pages again that failed to load, each once its rows are near the viewport.
   * A `turbo-virtual:error` event has told of each failure.
   */
  retry(): void {
    if (!this.#running) return;
    this.#pages.retry();
    this.#window.render();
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
    this.#window.render();
  }

  connectedCallback(): void {
    this.#connected = true;
    this.#start();
  }

  disconnectedCallback(): void {
    this.#connected = false;
    document.removeEventListener("DOMContentLoaded", this.#startParsed);
    this.#stop();
  }

  attributeChangedCallback(name: string): void {
    // Until then, connectedCallback is still to come and reads them all.
    if (!this.#connected) return;
    if (name === "recover") {
      // Until then, #start is still to come and reads it.
      if (this.#running) this.#staleList.recoverChanged();
    } else if (name === "keys" || name === "version") this.#refreshStarting();
    else this.#queueUpdate();
  }

  get #opensAtEnd(): boolean {
    return this.getAttribute("anchor") === "end" && this.#scroller.target === this;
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
      this.#updateQueued = false;
      if (!this.#connected) return;
      // Another `src` is another list, which opens afresh in any case.
      if (replaced && isMorphed && isSameList) this.#warnOfReplacedList();
      if (restart) {
        this.#stop();
        this.#start();
        return;
      }
      const attributes = this.#attempt(() => this.#readAttributes());
      if (!attributes) {
        this.#refresh.abandon();
        return;
      }
      this.#pins.selector = attributes.pin;
      this.#refresh.apply(attributes.keys, attributes.version);
      this.#window.render();
    });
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
    if (this.#src !== null && this.getAttribute("src") !== this.#src) this.#dropOldList();
    const markup = this.#attempt(() => this.#readMarkup());
    if (!markup) return;
    const { list, scroller, renderer, keys, version, pin, src } = markup;
    // Before anything else reads the rows: a snapshot of the page has our traces.
    const isSeenBefore = renderer.clear();

    this.#src = this.getAttribute("src");
    this.#hasCheckedMargins = false;
    this.#checkedForMargins = new WeakSet();
    this.#list = list;
    this.#scroller = scroller;
    this.#renderer = renderer;
    this.#pins = new PinnedRows(list, pin, {
      isHidden: () => this.#window.isHidden,
      isPlaceholder: (row) => renderer.isPlaceholder(row),
      isUnavailable: (key) => this.#pages.unavailable(key),
      onChange: () => this.#window.render(),
    });
    this.#httpSource = src;
    this.#running = new AbortController();
    const { signal } = this.#running;
    const staleList = (this.#staleList = new StaleList({
      isStale: () => this.#pages.isStale,
      // Not by a render, which a hidden list does without.
      onGivenUp: () => this.#position.settleHopeless(),
      // A listener can take the element out, which ends this run.
      report: (detail) => reportStale(this, detail) && !signal.aborted,
      recovers: () => this.getAttribute("recover") === "auto",
      onIdle: (idle) => onTurboIdle(this, idle, signal),
      requestRefresh: () => requestRefresh(this),
    }));
    this.#pages = new RowPages({
      source: { load: (request) => this.#loadPage(request) },
      pageSize: this.#number("page-size", 32),
      keys,
      version,
      onChange: () => this.#window.render(),
      onStale: (reason) => staleList.found({ reason }),
      onError: (offset, error) => reportLoadError(this, { offset, error }),
    });
    this.#window = new RowWindow({
      host: this,
      scroller,
      list,
      order: () => this.#pages.keys,
      estimatedHeight: () => this.#number("estimated-height", 88),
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
          const { rows, removed } = result;
          this.#pages.evicted(removed);
          this.#warnOfMargins(rows);
          const measure: HTMLElement[] = [];
          for (const row of rows.values()) {
            if (!renderer.isPlaceholder(row)) measure.push(row);
          }
          return { rows, measure, holdPlace: this.#position.isSeeking };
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
        updatePins: () => this.#pins.update(),
        pinnedKeys: () => this.#pins.staysMounted,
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
      indexOf: (key) => this.#pages.keys.indexOf(key),
      isPlaceholder: (row) => renderer.isPlaceholder(row),
      isLoading: () => this.#pages.loading,
      isConfirmed: (key) => this.#pages.isConfirmed(key),
      isUnavailable: (key) => this.#pages.unavailable(key),
      isHopeless: (key) => this.#pages.isHopeless(key, staleList.isBeingRefreshed),
      focusRow: (row) => this.#pins.focus(row),
      signal,
    });
    this.#refresh = new Refresh({
      window: this.#window,
      pages: this.#pages,
      pins: this.#pins,
      position: this.#position,
      staleList,
      // A morph of the host has turned it on again.
      onTakenOver: () => this.#turnOffScrollAnchoring(),
      signal,
    });
    const disconnectTurbo = connectTurbo(this, list, {
      refreshStarting: () => {
        this.#isMorphed = true;
        this.#refreshStarting();
      },
      refreshList: (next) => {
        this.#warnOfForms(next.children);
        renderer.adoptAttributes(next);
        this.#refresh.receive([...next.children].map((row) => row.outerHTML));
      },
    });
    signal.addEventListener("abort", disconnectTurbo);

    const rows = [...list.children].map((row) => ({ key: row.id, html: row.outerHTML }));
    // A snapshot can be older than the server's rows.
    this.#pages.opened(rows, isSeenBefore);

    list.style.boxSizing = "border-box";
    this.#turnOffScrollAnchoring();
    if (this.getAttribute("anchor") === "end" && !this.#opensAtEnd) {
      console.error(
        'turbo-virtual-list: anchor="end" does not work with an outer scroller yet; using "start"',
        this,
      );
    }
    this.#warnOfInline();
    this.#window.start();
    // Its first render can have the application take the list out.
    if (signal.aborted) return;
    this.#pins.observe(signal);
  }

  async #loadPage(request: PageRequest): Promise<Page> {
    const page = await this.source!.load(request);
    // One that is missing would count as another version, and so would every later one.
    if (page.version !== null && typeof page.version !== "string") {
      throw new TypeError("The version of a page has to be a string or null");
    }
    // From here on every row is taken to be one, and to be found by its key.
    for (const { key, html } of page.rows) {
      const row = parseRow(html);
      if (!row) throw new TypeError(`Row "${key}" has no element`);
      this.#warnOfForms([row]);
      if (row.id !== key) throw new TypeError(`Row "${key}" has the id "${row.id}"`);
    }
    return page;
  }

  #stop(): void {
    if (!this.#running) return;
    // Read before aborting: aborting closes RowWindow, after which isAtEdge only
    // answers its last recorded value.
    this.#wasAtEdge = this.#position.isAtEdge;
    this.#returnsToStart &&= !this.#window.isOpen;
    this.#running.abort();
    this.#running = null;
    this.#position.release();
    this.#pages.reset();
  }

  /** Takes the rows of another `src` out, and puts in those that a morph brought for this one. */
  #dropOldList(): void {
    // A reader who has not come to the list yet, or has just begun it, is not moved.
    this.#returnsToStart ||= !this.#wasAtEdge;
    this.#renderer.clear();
    // Without what holds no element, which `Refresh.apply` leaves out as well.
    this.#list.replaceChildren(...this.#refresh.rows.flatMap((html) => parseRow(html) ?? []));
    this.#src = null;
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
    if (this.#hasWarnedOfForms) return;
    if (![...rows].some((row) => row instanceof HTMLFormElement)) return;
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
    const attributes = this.#readAttributes();
    const src = this.getAttribute("src");
    if (!src) throw new TypeError("The src attribute is required");
    const list = this.#findList();
    if (!list) throw new TypeError("A child with data-turbo-virtual-list is required");
    const renderer = new Renderer(
      list,
      this.querySelector<HTMLTemplateElement>(":scope > template[data-turbo-virtual-placeholder]"),
      () => (this.hasAttribute("announce-position") ? this.#pages.keys.size : null),
    );
    this.#warnOfForms(list.children);
    if ([...list.children].some((row) => row.id === "" && !renderer.isPlaceholder(row))) {
      throw new TypeError("Every row needs an id");
    }
    const scroller = Scroller.of(this);
    return { ...attributes, list, scroller, renderer, src: new HttpPageSource(src) };
  }

  /** The attributes that can change without starting over. */
  #readAttributes(): { keys: KeyList; version: string; pin: string } {
    const keys = KeyList.parse(this.getAttribute("keys"));
    const version = this.getAttribute("version");
    if (!version) throw new TypeError("The version attribute is required");
    const pin = this.getAttribute("pin") ?? DEFAULT_PIN;
    // Throws when it is not a selector.
    this.matches(pin);
    return { keys, version, pin };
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

/** A CSS length in px as a number, 0 when it is not one. */
function px(length: string): number {
  return Number.parseFloat(length) || 0;
}

import type { StaleDetail } from "./events.ts";
import { inconsistencyOf, type LookupResult, uniqueKeys, validateLocations } from "./locations.ts";
import { PageLoader, type Page, type PageRow, type PageSource } from "./page-loader.ts";
import { RowCache } from "./row-cache.ts";
import { type RowLocation, type RowOrder, SparseOrder } from "./row-order.ts";

/** Stands in for the offset of a page, where it is a lookup that did not fit the order. */
const LOOKUP = -1;

/** Pages kept beyond the rows that are mounted. */
const SPARE_PAGES = 10;

/** Configuration of {@link RowPages}. */
export interface RowPagesOptions {
  source: PageSource;
  pageSize: number;
  /** Number of rows in the list. */
  count: number;
  /** Names the order that the count and all positions belong to. */
  version: string;
  /**
   * Answers the keys whose positions are still needed although no row of them is mounted
   * or held: of the reader's place, a reveal, focus, pins. Read each time positions are
   * let go of, and has to change nothing.
   */
  protectedKeys?(): Iterable<string>;
  /** Called when a page has brought rows, after any `onStale` for it, or has failed. */
  onChange(): void;
  /**
   * Called when a page does not fit the order. Not again until a refresh has brought
   * another version, or pages fit again after it.
   */
  onStale(reason: StaleDetail["reason"]): void;
  /** Called when a page has failed. */
  onError(offset: number, error: unknown): void;
  /** Called when a lookup has failed, or its answer was malformed. */
  onLocateError?(keys: readonly string[], error: unknown): void;
}

/**
 * The order of a list as far as it is known, and the HTML of its rows: what is held, what
 * is missing, and which pages to ask for.
 */
export class RowPages {
  readonly #pageSize: number;
  readonly #cache = new RowCache();
  readonly #loader: PageLoader;
  readonly #options: RowPagesOptions;
  #order: SparseOrder;
  #version: string;
  /** The indexes last stated as mounted. */
  #wanted: readonly number[] = [];
  #isStale = false;
  /** Whether `onStale` has been called for that. */
  #isReported = false;
  /** Whether a refresh, or another source, has come since the order was last found stale. */
  #isRefreshed = false;
  /** Pages reported not to fit this order, by offset, with the version they had. */
  readonly #reported = new Map<number, string>();
  /** Offsets whose page did not fit; asking for it again would loop. */
  readonly #refused = new Set<number>();
  /** Aborts the lookups of the source that is asked now. */
  #lookups = new AbortController();

  constructor(options: RowPagesOptions) {
    const { source, pageSize, count, version } = options;
    this.#options = options;
    this.#pageSize = pageSize;
    this.#order = new SparseOrder(count);
    this.#version = version;
    this.#loader = new PageLoader({
      source,
      pageSize,
      onPage: (_offset, page) => {
        this.commitPage(page);
        // Last, so that nobody acts on the rows before it is known whether they fit.
        options.onChange();
      },
      onError: (offset, error) => {
        // The placeholders stay.
        options.onChange();
        options.onError(offset, error);
      },
    });
  }

  /** What is known of the order of the rows, as of the last refresh. */
  get order(): RowOrder {
    return this.#order;
  }

  /** The version that the order belongs to. */
  get version(): string {
    return this.#version;
  }

  /** Number of positions known. Bounded by the rows mounted, held and still needed. */
  get known(): number {
    return this.#order.known;
  }

  /** Whether the source can look rows up by their ids. Asked anew each time. */
  get canLocate(): boolean {
    return typeof this.#options.source.locate === "function";
  }

  /**
   * Finds out where rows are, all of them in one request. Whoever asks has to protect the
   * keys beforehand, or what is learned is let go of at once.
   *
   * What comes back is checked whole before any of it counts: against what was asked,
   * then against the order that is held. Positions are learned all or none.
   *
   * @param keys - Ids of rows; those whose position is known are not asked for.
   * @param signal - Aborts when the answer is no longer waited for.
   * @param options - With `includeKnown`, rows that are known are asked for too, and
   * the answer then has to agree with where they are.
   */
  async locate(
    keys: Iterable<string>,
    signal?: AbortSignal,
    options: { includeKnown?: boolean } = {},
  ): Promise<LookupResult> {
    const asked = uniqueKeys(keys).filter(
      (key) => options.includeKnown || this.#order.indexOf(key) === undefined,
    );
    if (asked.length === 0) return { status: "located", missing: [] };
    const { source } = this.#options;
    // Read once: it can be gone by the time it would be called again.
    const locate = source.locate?.bind(source);
    if (!locate) return { status: "unsupported" };

    const run = this.#lookups.signal;
    const order = this.#order;
    const given = signal ? AbortSignal.any([run, signal]) : run;
    // Another order, or another source: the answer is then of something else.
    const isObsolete = () => given.aborted || order !== this.#order;
    let answer: unknown;
    try {
      answer = await locate({ keys: asked, signal: given });
      if (isObsolete()) return { status: "obsolete" };
      validateLocations(answer, asked);
    } catch (error) {
      if (isObsolete()) return { status: "obsolete" };
      const reason = inconsistencyOf(error);
      if (reason) return this.#contradicted(reason, "lookup");
      this.#options.onLocateError?.(asked, error);
      return { status: "failed", error };
    }

    if (answer.version !== this.#version) return this.#contradicted("version", answer.version);
    if (answer.count !== order.size) return this.#contradicted("rows", answer.version);
    const hits = answer.positions.filter((position) => position.missing === undefined);
    try {
      order.learn(hits);
    } catch {
      // A row where another is known to be, or a known row somewhere else.
      return this.#contradicted("rows", answer.version);
    }
    const missing = answer.positions.flatMap((position) =>
      position.missing ? [position.key] : [],
    );
    return { status: "located", missing };
  }

  /** Whether any page is on its way. */
  get loading(): boolean {
    return this.#loader.pending > 0;
  }

  /** Whether a page did not fit the order, and nothing has shown it to be right since. */
  get isStale(): boolean {
    return this.#isStale;
  }

  /** Whether the list is stale, and no page is on its way that can still show otherwise. */
  get isRefuted(): boolean {
    return this.#isStale && !(this.#isRefreshed && this.loading);
  }

  /**
   * Whether the HTML of a row is held, its position is known, and the order is not known
   * to be wrong. In a stale list no row is confirmed: a change that shows in one page can
   * have moved or removed any row.
   */
  isConfirmed(key: string): boolean {
    return !this.#isStale && this.#order.indexOf(key) !== undefined && this.#isHeld(key);
  }

  /**
   * Whether the HTML of a row cannot be had by asking for its page: the page has failed
   * or did not fit, or nobody knows which page it is.
   */
  unavailable(key: string): boolean {
    if (this.#isHeld(key)) return false;
    const index = this.#order.indexOf(key);
    if (index === undefined) return true;
    const offset = this.#pageOf(index);
    return this.#loader.failedAt(offset) || this.#refused.has(offset);
  }

  /**
   * Whether a reveal of a row has nothing left to wait for, given whether a refresh is to
   * come. One that is neither this nor confirmed may still come.
   */
  isHopeless(key: string, isBeingRefreshed: boolean): boolean {
    // In this order: to ask whether a row is unavailable counts as use of its HTML, and
    // so decides which rows are kept.
    return !isBeingRefreshed && (this.isRefuted || this.unavailable(key));
  }

  /** The HTML of a row, fresh or stale. */
  get(key: string): string | undefined {
    return this.#cache.get(key);
  }

  /**
   * Takes the rows that the server rendered into the list: a slice without gaps that
   * starts at `offset`. They are as fresh as the page they came in.
   *
   * @throws When the rows do not fit the order, which the caller checks beforehand.
   */
  opened(rows: readonly PageRow[], offset: number): void {
    this.#order.learn(rows.map(({ key }, at) => ({ key, index: offset + at })));
    for (const { key, html } of rows) this.#cache.set(key, html);
  }

  /**
   * Takes rows that a list kept in its DOM while it was out of the document, and the
   * positions that were confirmed for them then. Where a row is in the DOM says nothing:
   * rows between them may be missing. The rows are shown, and requested when wanted.
   *
   * @throws When the positions do not fit the order.
   */
  restored(rows: Iterable<PageRow>, positions: readonly RowLocation[]): void {
    this.#order.learn(positions);
    for (const { key, html } of rows) this.#cache.set(key, html, true);
  }

  /**
   * Takes positions that were looked up for this order, all or none. A row that is
   * missing teaches nothing here: whoever asked keeps that.
   *
   * @throws TypeError or `OrderConflict` as `SparseOrder.check` does.
   */
  located(positions: readonly RowLocation[]): void {
    this.#order.learn(positions);
  }

  /**
   * Takes over the rows of a refresh that leaves the order as it is. What is held is kept
   * for display, and requested again when wanted.
   */
  refreshed(rows: readonly PageRow[], offset: number): void {
    this.#isRefreshed = true;
    this.#markStale();
    const positions = rows.map(({ key }, at) => ({ key, index: offset + at }));
    try {
      this.#order.learn(positions);
      for (const { key, html } of rows) this.#cache.set(key, html);
    } catch {
      // Rows that do not fit the order are left to the pages, which tell of it.
    }
    // The response can be from before the change that made the list stale, and its rows fit
    // the order then too. So those in view are requested, as only a later page can tell.
    if (this.#isStale) this.#markStale();
  }

  /**
   * Takes a page that was asked for under this order, if it fits: its positions and its
   * HTML, all or none. One that does not fit teaches nothing, is not shown, and makes the
   * list stale.
   */
  commitPage(page: Page): void {
    const reason = this.#mismatch(page);
    if (reason) {
      this.#refused.add(page.offset);
      this.#reportStale(reason, page.offset, page.version);
      return;
    }
    this.#order.learn(positionsOf(page));
    for (const { key, html } of page.rows) this.#cache.set(key, html);
    this.prune();
    this.#noteFit(page.offset);
  }

  /** States the rows mounted now, and requests the pages of those that are not fresh. */
  want(indexes: readonly number[]): void {
    this.#wanted = indexes;
    // Mounted rows have to fit with room for the pages that arrive, or each page
    // would push out rows that are then requested again, without end.
    this.#cache.limit = indexes.length + SPARE_PAGES * this.#pageSize;
    const offsets = new Set<number>();
    for (const index of indexes) {
      if (index < 0 || index >= this.#order.size) continue;
      const key = this.#order.at(index);
      // A row nobody knows is asked for by where it is.
      if (key !== undefined && this.#cache.isFresh(key)) continue;
      const offset = this.#pageOf(index);
      if (!this.#refused.has(offset)) offsets.add(offset);
    }
    this.prune();
    this.#loader.want(offsets);
  }

  /**
   * Lets go of the positions that nothing needs: of rows that are neither mounted nor
   * held, nor named by `protectedKeys`. Called as rows come and go; call it also when a
   * reason to protect a key ends without a render to follow.
   */
  prune(): void {
    const keep = new Set(this.#cache.keys());
    for (const index of this.#wanted) {
      const key = this.#order.at(index);
      if (key !== undefined) keep.add(key);
    }
    for (const key of this.#options.protectedKeys?.() ?? []) keep.add(key);
    this.#order.retain(keep);
  }

  /** Call when rows leave the DOM. */
  evicted(keys: Iterable<string>): void {
    for (const key of keys) this.#cache.evicted(key);
  }

  /** Keeps all HTML for display, but requests it again when wanted. */
  #markStale(): void {
    this.#cache.markAllStale();
    this.#forgetRequests();
  }

  /** Gives up the lookups that are under way: their answers count for nothing. */
  #retireLookups(): void {
    const lookups = this.#lookups;
    // First, so that a listener who asks again is not given up with the rest.
    this.#lookups = new AbortController();
    lookups.abort();
  }

  /** Aborts the requests for pages and forgets what earlier answers lacked. */
  #forgetRequests(): void {
    this.#loader.reset();
    this.#refused.clear();
  }

  /** Takes a lookup for evidence that the list is out of date. */
  #contradicted(reason: StaleDetail["reason"], version: string): LookupResult {
    this.#reportStale(reason, LOOKUP, version);
    return { status: "inconsistent", reason };
  }

  /**
   * Call when pages come from elsewhere: all are requested again, and tell anew whether
   * the order fits. The order itself stays, as the source is one of the same list.
   */
  sourceChanged(): void {
    this.#isRefreshed = true;
    this.#retireLookups();
    this.#markStale();
  }

  /** Requests failed pages again when they are wanted. */
  retry(): void {
    this.#loader.retry();
  }

  /**
   * Forgets the HTML of a row, and gives up a request that may bring it as it was. Where
   * the row is stays known; of a row nobody knows, no request is given up.
   */
  invalidate(key: string): void {
    this.#cache.drop(key);
    const index = this.#order.indexOf(key);
    if (index !== undefined) this.#loader.supersede(this.#pageOf(index));
  }

  /** {@link RowPages.invalidate} for every row. */
  invalidateAll(): void {
    this.#cache.clear();
    this.#forgetRequests();
  }

  /** Aborts all requests, for pages and for positions, and forgets what earlier answers lacked. */
  reset(): void {
    this.#forgetRequests();
    this.#retireLookups();
  }

  #isHeld(key: string): boolean {
    return this.#cache.get(key) !== undefined;
  }

  /** The offset of the page that holds the row at `index`. */
  #pageOf(index: number): number {
    return index - (index % this.#pageSize);
  }

  #reportStale(reason: StaleDetail["reason"], offset: number, version: string): void {
    this.#isStale = true;
    if (this.#isReported) return;
    // A page that never fits would ask for refreshes without end, beside one that does.
    if (this.#reported.get(offset) === version) return;
    this.#isReported = true;
    this.#isRefreshed = false;
    this.#reported.set(offset, version);
    this.#options.onStale(reason);
  }

  /** Takes a page that fits for a sign that the list is up to date, if it can be one. */
  #noteFit(offset: number): void {
    // Without a refresh in between, it can be an answer from before the change.
    if (!this.#isRefreshed) return;
    this.#isStale = false;
    this.#isReported = false;
    this.#reported.delete(offset);
  }

  /**
   * What shows that a page is not of the order that is held, if anything: first another
   * version, whatever else is wrong with it, then what cannot be under this version.
   */
  #mismatch(page: Page): StaleDetail["reason"] | null {
    if (page.version !== this.#version) return "version";
    const { size } = this.#order;
    if (page.count !== size) return "rows";
    const length = Math.min(this.#pageSize, Math.max(0, size - page.offset));
    if (page.rows.length !== length) return "rows";
    try {
      this.#order.check(positionsOf(page));
    } catch {
      // A row twice in the page, or elsewhere than it is known to be.
      return "rows";
    }
    return null;
  }
}

function positionsOf({ rows, offset }: Page): RowLocation[] {
  return rows.map(({ key }, at) => ({ key, index: offset + at }));
}

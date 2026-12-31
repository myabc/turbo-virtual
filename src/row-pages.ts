import type { StaleDetail } from "./events.ts";
import type { KeyList } from "./key-list.ts";
import { PageLoader, type Page, type PageRow, type PageSource } from "./page-loader.ts";
import { RowCache } from "./row-cache.ts";

/** Pages kept beyond the rows that are mounted. */
const SPARE_PAGES = 10;

/** Configuration of {@link RowPages}. */
export interface RowPagesOptions {
  source: PageSource;
  pageSize: number;
  keys: KeyList;
  /** The version the keys belong to. */
  version: string;
  /** Called when a page has brought rows, after any `onStale` for it, or has failed. */
  onChange(): void;
  /**
   * Called when a page does not fit the keys. Not again until a refresh has brought other
   * keys or another version, or pages fit again after it.
   */
  onStale(reason: StaleDetail["reason"]): void;
  /** Called when a page has failed. */
  onError(offset: number, error: unknown): void;
}

/** The HTML of a list's rows: what is held, what is missing, and which pages to ask for. */
export class RowPages {
  readonly #pageSize: number;
  readonly #cache = new RowCache();
  readonly #loader: PageLoader;
  readonly #options: RowPagesOptions;
  #keys: KeyList;
  #version: string;
  #isStale = false;
  /** Whether `onStale` has been called for that. */
  #isReported = false;
  /** Whether a refresh, or another source, has come since the keys were last found stale. */
  #isRefreshed = false;
  /** Pages reported not to fit these keys, by offset, with the version they had. */
  readonly #reported = new Map<number, string | null>();
  /** Rows their own page did not bring; asking for it again would loop. */
  readonly #missing = new Set<string>();
  /** Rows whose HTML came in a page that did not fit: shown, but not to be relied on. */
  readonly #unconfirmed = new Set<string>();

  constructor(options: RowPagesOptions) {
    const { source, pageSize, keys, version } = options;
    this.#options = options;
    this.#pageSize = pageSize;
    this.#keys = keys;
    this.#version = version;
    this.#loader = new PageLoader({
      source,
      pageSize,
      onPage: (offset, page) => this.#arrived(offset, page),
      onError: (offset, error) => {
        // The placeholders stay.
        options.onChange();
        options.onError(offset, error);
      },
    });
  }

  /** The keys of all rows in list order, as of the last refresh. */
  get keys(): KeyList {
    return this.#keys;
  }

  /** Whether any page is on its way. */
  get loading(): boolean {
    return this.#loader.pending > 0;
  }

  /** Whether a page did not fit the keys, and nothing has shown them to be right since. */
  get isStale(): boolean {
    return this.#isStale;
  }

  /** Whether the list is stale, and no page is on its way that can still show otherwise. */
  get isRefuted(): boolean {
    return this.#isStale && !(this.#isRefreshed && this.loading);
  }

  /**
   * Whether the HTML of a row is held, and the order fits the keys. In a stale list no row
   * is confirmed: a change that shows in one page can have moved or removed any row.
   */
  isConfirmed(key: string): boolean {
    return !this.#isStale && this.#isHeld(key);
  }

  /** Whether the HTML of a row cannot be had, as its page has failed, came without it or did not fit. */
  unavailable(key: string): boolean {
    if (this.#isHeld(key)) return false;
    const index = this.#keys.indexOf(key);
    return (
      // One that is not in the list will not come.
      index === undefined ||
      this.#missing.has(key) ||
      this.#loader.failedAt(this.#pageOf(index)) ||
      // One that is not fresh is about to be requested again.
      (this.#unconfirmed.has(key) && this.#cache.isFresh(key))
    );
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
   * Takes the rows that the list has in its markup when it starts. From a page seen before
   * they can be older than the server's: they are shown, and requested when wanted.
   */
  opened(rows: Iterable<PageRow>, isSeenBefore: boolean): void {
    this.#add(rows);
    if (isSeenBefore) this.#markStale();
  }

  /**
   * Takes over a refresh: the new keys, their version, and the rows that the server sent
   * along. Requests made for the old keys are given up.
   */
  refreshed(keys: KeyList, version: string, rows: Iterable<PageRow>): void {
    this.#replaceKeys(keys, version);
    // What is held is kept for display, and requested again when wanted.
    this.#markStale();
    this.#add(rows);
    // The response can be from before the change that made the list stale, and its rows fit
    // its keys then too. So those in view are requested, as only a later page can tell.
    if (this.#isStale) this.#markStale();
  }

  /** Stores rows the server sent, in a page or outside one. */
  #add(rows: Iterable<PageRow>): void {
    for (const { key, html } of rows) {
      if (!this.#keys.has(key)) continue;
      this.#cache.set(key, html);
      this.#missing.delete(key);
      this.#unconfirmed.delete(key);
    }
  }

  /** States the rows mounted now, and requests the pages of those that are not fresh. */
  want(indexes: readonly number[]): void {
    // Mounted rows have to fit with room for the pages that arrive, or each page
    // would push out rows that are then requested again, without end.
    this.#cache.limit = indexes.length + SPARE_PAGES * this.#pageSize;
    const offsets = new Set<number>();
    for (const index of indexes) {
      const key = this.#keys.at(index);
      if (key === undefined || this.#cache.isFresh(key) || this.#missing.has(key)) continue;
      offsets.add(this.#pageOf(index));
    }
    this.#loader.want(offsets);
  }

  /** Call when rows leave the DOM. */
  evicted(keys: Iterable<string>): void {
    for (const key of keys) this.#cache.evicted(key);
  }

  /** Takes over a new order or membership, and gives up requests made for the old one. */
  #replaceKeys(keys: KeyList, version: string): void {
    this.#isRefreshed = true;
    // One that brings the same again may not have helped, and then nor would another.
    if (version !== this.#version || !isSame(keys.keys, this.#keys.keys)) {
      this.#isStale = false;
      this.#isReported = false;
      this.#reported.clear();
    }
    this.#keys = keys;
    this.#version = version;
    this.#cache.dropAllExcept((key) => keys.has(key));
    this.reset();
  }

  /** Keeps all HTML for display, but requests it again when wanted. */
  #markStale(): void {
    this.#cache.markAllStale();
    this.reset();
  }

  /** Call when pages come from elsewhere: all are requested again, and tell anew whether the keys fit. */
  sourceChanged(): void {
    this.#isRefreshed = true;
    this.#markStale();
  }

  /** Requests failed pages again when they are wanted. */
  retry(): void {
    this.#loader.retry();
  }

  /** Forgets the HTML of a row, and gives up a request that may bring it as it was. */
  invalidate(key: string): void {
    const index = this.#keys.indexOf(key);
    if (index === undefined) return;
    this.#cache.drop(key);
    this.#missing.delete(key);
    this.#loader.supersede(this.#pageOf(index));
  }

  /** {@link RowPages.invalidate} for every row. */
  invalidateAll(): void {
    this.#cache.clear();
    this.reset();
  }

  /** Aborts all requests and forgets what earlier answers lacked. */
  reset(): void {
    this.#loader.reset();
    this.#missing.clear();
  }

  /** Whether the HTML of a row is held, and did not come in a page that did not fit. */
  #isHeld(key: string): boolean {
    return this.#cache.get(key) !== undefined && !this.#unconfirmed.has(key);
  }

  /** The offset of the page that holds the row at `index`. */
  #pageOf(index: number): number {
    return index - (index % this.#pageSize);
  }

  #arrived(offset: number, page: Page): void {
    const expected = this.#keys.keys.slice(offset, offset + this.#pageSize);
    const reason = this.#mismatch(expected, page);
    // Of a page that does not fit, too: they are the server's rows, wherever they belong.
    this.#add(page.rows);
    for (const key of expected) {
      if (!this.#cache.isFresh(key)) this.#missing.add(key);
    }
    if (reason) {
      for (const { key } of page.rows) if (this.#keys.has(key)) this.#unconfirmed.add(key);
      this.#reportStale(reason, offset, page.version);
    } else {
      this.#noteFit(offset, page.version);
    }
    // Last, so that nobody acts on the rows before it is known whether they fit.
    this.#options.onChange();
  }

  #reportStale(reason: StaleDetail["reason"], offset: number, version: string | null): void {
    this.#isStale = true;
    if (this.#isReported) return;
    // A page that never fits would ask for refreshes without end, beside one that does.
    if (this.#reported.has(offset) && this.#reported.get(offset) === version) return;
    this.#isReported = true;
    this.#isRefreshed = false;
    this.#reported.set(offset, version);
    this.#options.onStale(reason);
  }

  /** Takes a page that fits for a sign that the list is up to date, if it can be one. */
  #noteFit(offset: number, version: string | null): void {
    // Without a refresh in between, it can be an answer from before the change; without
    // a version, it can be a page that the change has left alone.
    if (!this.#isRefreshed || version === null) return;
    this.#isStale = false;
    this.#isReported = false;
    this.#reported.delete(offset);
  }

  /** What shows that a page is not from the list these keys describe, if anything. */
  #mismatch(expected: readonly string[], { rows, version }: Page): StaleDetail["reason"] | null {
    if (version !== null && version !== this.#version) return "version";
    const keys = rows.map((row) => row.key);
    return isSame(keys, expected) ? null : "rows";
  }
}

function isSame(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

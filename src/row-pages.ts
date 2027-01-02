import type { StaleDetail } from "./events.ts";
import { inconsistencyOf, type LookupResult, uniqueKeys, validateLocations } from "./locations.ts";
import { PageLoader, type Page, type PageRow, type PageSource } from "./page-loader.ts";
import { RowCache } from "./row-cache.ts";
import { OrderConflict, type RowLocation, type RowOrder, SparseOrder } from "./row-order.ts";

/**
 * What showed the list to be out of date: the page at an offset, a lookup of keys, or what
 * the host stated. Kept for as long as the list is stale, wherever the reader goes.
 */
type Dispute =
  | { kind: "page"; offset: number }
  | { kind: "lookup"; keys: readonly string[] }
  | { kind: "host" };

/** Why a list is out of date, and what showed it. */
export interface Staleness {
  reason: StaleDetail["reason"];
  dispute: Dispute;
}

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
  /**
   * Why the list was out of date when the run before this one ended, for the same list:
   * it still is, and whoever was to hear of it has heard. Nothing is told again.
   */
  stale?: Staleness | null;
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
  /** What showed the list to be stale, to be asked again before it counts as up to date. */
  #dispute: Dispute | null = null;
  #staleReason: StaleDetail["reason"] = "version";
  /** Ends the asking again that is under way; null when none is. */
  #check: AbortController | null = null;
  /** Whether asking again has failed, and `retry()` is to have it asked once more. */
  #isCheckOwed = false;
  /** Offsets whose page did not fit; asking for it again would loop. */
  readonly #refused = new Set<number>();
  /** Aborts the lookups of the source that is asked now. */
  #lookups = new AbortController();
  /** The offset that a refresh reads, which nothing else asks for meanwhile. */
  #reserved: number | null = null;
  /** Settles when the list asks its source again; null while it does. */
  #paused: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(options: RowPagesOptions) {
    const { source, pageSize, count, version } = options;
    this.#options = options;
    this.#pageSize = pageSize;
    this.#order = new SparseOrder(count);
    this.#version = version;
    if (options.stale) {
      this.#isStale = true;
      this.#isReported = true;
      this.#staleReason = options.stale.reason;
      this.#dispute = options.stale.dispute;
    }
    this.#loader = new PageLoader({
      source,
      pageSize,
      onPage: (_offset, page, excluded) => {
        this.commitPage(page, excluded);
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
   * the answer then has to agree with where they are. With `target`, the rows are looked
   * up in an order that a refresh proposes: the answer has to be of that order, is learned
   * into it alone, and stays good whatever the list itself learns meanwhile. With
   * `retries`, a lookup that fails is made again that many times before it has failed,
   * and is told of only then; an answer that contradicts the order is never asked for again.
   */
  async locate(
    keys: Iterable<string>,
    signal?: AbortSignal,
    options: {
      includeKnown?: boolean;
      target?: { order: SparseOrder; version: string };
      retries?: number;
    } = {},
  ): Promise<LookupResult> {
    const { target } = options;
    // Whoever has paused the list takes it to another order, which answers then.
    if (!target && this.#paused) await this.#whenAsking();
    if (signal?.aborted) return { status: "obsolete" };
    const order = target?.order ?? this.#order;
    const version = target?.version ?? this.#version;
    const asked = uniqueKeys(keys).filter(
      (key) => options.includeKnown || order.indexOf(key) === undefined,
    );
    if (asked.length === 0) return { status: "located", missing: [] };
    const { source } = this.#options;
    // Read for each try, and once in it: whoever looks rows up can be another by the time
    // a lookup is made again, or nobody.
    let locate = source.locate?.bind(source);
    if (!locate) return { status: "unsupported" };

    const run = this.#lookups.signal;
    const given = signal ? AbortSignal.any([run, signal]) : run;
    // Another order, or another source: the answer is then of something else. A proposed
    // order is its owner's to give up, by the signal.
    const isObsolete = () => given.aborted || (!target && order !== this.#order);
    let answer: unknown;
    for (let tries = options.retries ?? 0; ; tries--) {
      let isAnswered = false;
      try {
        // Not for longer than it is waited for: a source need not heed the signal.
        // oxlint-disable-next-line no-await-in-loop -- one try after the other
        answer = await Promise.race([locate({ keys: asked, signal: given }), ended(given)]);
        if (isObsolete()) return { status: "obsolete" };
        isAnswered = true;
        validateLocations(answer, asked);
        break;
      } catch (error) {
        if (isObsolete()) return { status: "obsolete" };
        const reason = inconsistencyOf(error);
        if (reason) return this.#contradicted(reason, asked);
        // An answer that is not well formed is no better the next time.
        if (tries > 0 && !isAnswered) {
          locate = source.locate?.bind(source);
          if (!locate) return { status: "unsupported" };
          continue;
        }
        this.#options.onLocateError?.(asked, error);
        return { status: "failed", error };
      }
    }

    if (answer.version !== version) return this.#contradicted("version", asked);
    if (answer.count !== order.size) return this.#contradicted("rows", asked);
    const hits = answer.positions.filter((position) => position.missing === undefined);
    try {
      // The whole answer first: a row that is known and said to be missing contradicts
      // the order as much as one that is said to be elsewhere.
      order.check(answer.positions);
      order.learn(hits);
    } catch {
      // A row where another is known to be, a known row somewhere else, or one gone.
      return this.#contradicted("rows", asked);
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

  /**
   * Whether the list is stale, and what showed it is not being asked again: nothing is on
   * its way that can still show otherwise.
   */
  get isRefuted(): boolean {
    return this.#isStale && this.#check === null;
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
    const offset = this.pageOf(index);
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

  /** Whether HTML of a row is held, fresh or stale. */
  holds(key: string): boolean {
    return this.#isHeld(key);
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
   * Takes over what a refresh has brought: the order that it proposed, or the same one
   * again, and the rows that came with it. All other HTML is kept for display, and
   * requested again when wanted. Whoever calls has checked that all of it fits, and has
   * `order` know where `rows` are.
   *
   * @returns The controllers of what was under way for the list as it was: requests for
   * pages, and for another order also lookups. None of them is delivered any more. The
   * caller aborts them once everything else is in place, as whoever listens can call back in.
   */
  commitOrder(order: SparseOrder, version: string, rows: readonly PageRow[]): AbortController[] {
    const isSame = order === this.#order;
    const detached = this.#loader.detachAll();
    this.#refused.clear();
    if (!isSame) {
      detached.push(this.#lookups);
      this.#lookups = new AbortController();
      this.#order = order;
      this.#version = version;
      // Another order: whatever was in dispute was of the one that is gone.
      this.#settleDispute();
    }
    this.resume();
    this.#cache.markAllStale();
    // The response can be from before the change that made the list stale, and its rows fit
    // the order then too. So they are requested as well, as only a later page can tell.
    if (!this.#isStale) for (const { key, html } of rows) this.#cache.set(key, html);
    else for (const { key, html } of rows) this.#cache.set(key, html, true);
    // The same order again, which the host or a page has stated anew: what was in dispute
    // is asked once more, and only that can show the list to be up to date.
    if (this.#isStale) this.#recheck();
    return detached;
  }

  /**
   * Takes a page that was asked for under this order, if it fits: its positions and its
   * HTML, all or none. One that does not fit teaches nothing, is not shown, and makes the
   * list stale.
   */
  commitPage(page: Page, excluded?: ReadonlySet<string>): void {
    const reason = this.#mismatch(page);
    if (reason) {
      this.#refused.add(page.offset);
      this.#reportStale(reason, { kind: "page", offset: page.offset });
      return;
    }
    this.#order.learn(positionsOf(page));
    for (const { key, html } of page.rows) {
      // Invalidated since the page was asked for: it is as the row was, and is asked for again.
      if (!excluded?.has(key)) this.#cache.set(key, html);
    }
    this.prune();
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
      const offset = this.pageOf(index);
      // What a refresh reads is its own to ask for, however often the list renders.
      if (!this.#refused.has(offset) && offset !== this.#reserved) offsets.add(offset);
    }
    this.prune();
    if (!this.#paused) this.#loader.want(offsets);
  }

  /**
   * Keeps the page at `offset` for a refresh to read: its request is given up, and none is
   * made for it until {@link RowPages.release}. One offset at a time.
   */
  reserve(offset: number): void {
    this.#reserved = offset;
    this.#loader.supersede(offset);
  }

  /** Ends {@link RowPages.reserve} for `offset`, if that is the one reserved. The caller renders. */
  release(offset: number): void {
    if (this.#reserved === offset) this.#reserved = null;
  }

  /**
   * Reads the page at `offset` for a refresh, asked for as scrolling asks. Nothing of it
   * counts here: it can be of another order, which is for the refresh to propose. Nor does
   * its failure count as that of a page.
   *
   * @throws TypeError when the page has not the rows that its own count calls for.
   */
  async read(offset: number, signal: AbortSignal): Promise<Page> {
    const limit = this.#pageSize;
    const page = await this.#options.source.load({ offset, limit, signal });
    const length = Math.min(limit, Math.max(0, page.count - page.offset));
    if (page.offset !== offset || page.rows.length !== length) {
      throw new TypeError(
        `The page at ${offset} has ${page.rows.length} rows, not ${length} as its count calls for`,
      );
    }
    return page;
  }

  /** The offset of the page that holds the row at `index`. */
  pageOf(index: number): number {
    return index - (index % this.#pageSize);
  }

  /**
   * Checks what a refresh proposes against what is held, and answers the order to gather
   * its positions in: the one that is held when the version is the same, which `rows` are
   * not yet learned into, or else a new one that knows `rows`. Null when the proposal
   * cannot be: the same version with another count, or with rows elsewhere than they are
   * known to be. The list is then stale, and stays so however often the like is brought.
   *
   * @param offset - Index of the first of `rows`.
   * @throws TypeError when the rows are not well formed among themselves.
   */
  stage(
    count: number,
    version: string,
    rows: readonly PageRow[],
    offset: number,
  ): SparseOrder | null {
    const positions = rows.map(({ key }, at) => ({ key, index: offset + at }));
    const proposed = () => {
      const order = new SparseOrder(count);
      order.learn(positions);
      return order;
    };
    if (version !== this.#version) return proposed();
    try {
      if (count !== this.#order.size) throw new OrderConflict("Another count in the same version");
      this.#order.check(positions);
    } catch (error) {
      if (!(error instanceof OrderConflict)) throw error;
      // Also for a list that is known to be out of date: the same thing said twice is no
      // more of a new order than it was the first time. Only another version is.
      this.#reportStale("rows", { kind: "host" });
      return null;
    }
    return this.#order;
  }

  /**
   * Stops asking the source for the list as it is, as another order is about to take over:
   * requests for pages are given up and none are made, and lookups wait. What is held stays.
   * Ends with {@link RowPages.commitOrder} or {@link RowPages.resume}.
   */
  pause(): void {
    if (this.#paused) return;
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    this.#paused = { promise, resolve };
    this.#loader.reset();
    this.#retireLookups();
  }

  /** Has the source asked again after {@link RowPages.pause}. The caller renders. */
  resume(): void {
    const paused = this.#paused;
    this.#paused = null;
    paused?.resolve();
  }

  /**
   * Takes what a refresh has brought for evidence that the list is out of date: it cannot
   * be under the version that it names, by what is held of that.
   */
  dispute(reason: StaleDetail["reason"]): void {
    this.#reportStale(reason, { kind: "host" });
  }

  /** Settles once the source is asked for the list as it is: at once, unless paused. */
  async #whenAsking(): Promise<void> {
    if (!this.#paused) return;
    await this.#paused.promise;
    return this.#whenAsking();
  }

  /** Whether the source is not asked for the list as it is. */
  get isPaused(): boolean {
    return this.#paused !== null;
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
  #contradicted(reason: StaleDetail["reason"], keys: readonly string[]): LookupResult {
    this.#reportStale(reason, { kind: "lookup", keys });
    return { status: "inconsistent", reason };
  }

  /**
   * Call when pages come from elsewhere: all are requested again, and tell anew whether
   * the order fits. The order itself stays, as the source is one of the same list.
   */
  sourceChanged(): void {
    this.#retireLookups();
    this.#markStale();
    // What was in dispute is for the new source to answer.
    if (this.#isStale) this.#recheck();
  }

  /**
   * Requests failed pages again when they are wanted. What showed the list to be stale is
   * asked again as well, when asking has failed before.
   */
  retry(): void {
    this.#loader.retry();
    if (this.#isStale && this.#isCheckOwed) this.#recheck();
  }

  /**
   * Forgets the HTML of a row, and gives up a request that may bring it as it was. Where
   * the row is stays known. Of a row nobody knows, no request is given up: whichever of
   * those under way brings it has its other rows taken, and this one asked for again.
   */
  invalidate(key: string): void {
    this.#cache.drop(key);
    const index = this.#order.indexOf(key);
    if (index !== undefined) this.#loader.supersede(this.pageOf(index));
    else this.#loader.exclude(key);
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
    this.#check?.abort();
    this.#check = null;
  }

  #isHeld(key: string): boolean {
    return this.#cache.get(key) !== undefined;
  }

  #reportStale(reason: StaleDetail["reason"], dispute: Dispute): void {
    // The first of an episode is what is asked again: what follows can be its consequence.
    if (!this.#isStale) {
      this.#dispute = dispute;
      this.#staleReason = reason;
    }
    this.#isStale = true;
    if (this.#isReported) return;
    this.#isReported = true;
    this.#options.onStale(reason);
  }

  /**
   * Why the list is out of date, for a run that takes up where this one ends; null when
   * it is not.
   */
  get staleness(): Staleness | null {
    if (!this.#isStale) return null;
    return { reason: this.#staleReason, dispute: this.#dispute ?? { kind: "host" } };
  }

  /** The list is up to date as far as anyone knows: nothing is in dispute. */
  #settleDispute(): void {
    this.#check?.abort();
    this.#check = null;
    this.#isCheckOwed = false;
    this.#dispute = null;
    this.#isStale = false;
    this.#isReported = false;
  }

  /**
   * Asks again for what showed the list to be stale, once: the page, or the whole lookup.
   * Only an answer that fits the order shows the list to be up to date. One that
   * contradicts it again leaves the list stale, for another refresh; one that fails can
   * be asked for with `retry()`. No other page can stand in for it.
   */
  #recheck(): void {
    this.#check?.abort();
    this.#isCheckOwed = false;
    const dispute = this.#dispute;
    // What the host stated is put right by the host stating what fits, which it has.
    if (!dispute || dispute.kind === "host") {
      this.#settleDispute();
      return;
    }
    const check = (this.#check = new AbortController());
    const options = this.#options;
    const { source } = options;
    const order = this.#order;
    const isCurrent = () => this.#check === check && !check.signal.aborted;
    const end = (isOwed: boolean) => {
      this.#check = null;
      this.#isCheckOwed = isOwed;
    };
    const askPage = async (offset: number) => {
      let page: Page;
      try {
        page = await source.load({ offset, limit: this.#pageSize, signal: check.signal });
      } catch (error) {
        if (!isCurrent()) return;
        end(true);
        options.onError(offset, error);
        return;
      }
      if (!isCurrent()) return;
      if (this.#mismatch(page)) {
        end(false);
        return;
      }
      order.learn(positionsOf(page));
      for (const { key, html } of page.rows) this.#cache.set(key, html);
      this.#refused.delete(offset);
      this.#settleDispute();
    };
    const askLookup = async (keys: readonly string[]) => {
      const locate = source.locate?.bind(source);
      if (!locate) {
        // Nobody to ask for now.
        end(true);
        return;
      }
      let answer: unknown;
      try {
        answer = await locate({ keys, signal: check.signal });
        if (!isCurrent()) return;
        validateLocations(answer, keys);
      } catch (error) {
        if (!isCurrent()) return;
        if (inconsistencyOf(error)) {
          end(false);
          return;
        }
        end(true);
        options.onLocateError?.(keys, error);
        return;
      }
      try {
        if (answer.version !== this.#version || answer.count !== order.size) throw new RangeError();
        order.check(answer.positions);
      } catch {
        end(false);
        return;
      }
      order.learn(answer.positions.filter((position) => position.missing === undefined));
      this.#settleDispute();
    };
    void (async () => {
      await (dispute.kind === "page" ? askPage(dispute.offset) : askLookup(dispute.keys));
      // Whoever waits to hear whether the list is up to date is told either way.
      if (order === this.#order && this.#check === null) options.onChange();
    })();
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

/** Rejects once `signal` is aborted, and never settles otherwise. */
function ended(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const end = () => reject(new DOMException("The lookup was given up", "AbortError"));
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

function positionsOf({ rows, offset }: Page): RowLocation[] {
  return rows.map(({ key }, at) => ({ key, index: offset + at }));
}

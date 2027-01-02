import type { StaleDetail } from "./events.ts";
import {
  inconsistencyOf,
  type LookupResult,
  sharesIndex,
  uniqueKeys,
  validateLocations,
} from "./locations.ts";
import { PageLoader, type Page, type PageRow, type PageSource } from "./page-loader.ts";
import { RowCache } from "./row-cache.ts";
import { OrderConflict, type RowLocation, type RowOrder, SparseOrder } from "./row-order.ts";

/** A row and the index that it was known to be at. */
interface KnownPosition {
  key: string;
  index: number;
}

/**
 * What showed the list to be out of date: the rows from an offset on, as many as were
 * asked for then, a lookup of keys, or what the host stated. With `known`, the positions
 * that were held when it came and that it contradicted. Kept for as long as the list is
 * stale, wherever the reader goes, and whatever the list lets go of meanwhile.
 */
export type Dispute =
  | { kind: "page"; offset: number; limit: number; known: readonly KnownPosition[] }
  | { kind: "lookup"; keys: readonly string[]; known: readonly KnownPosition[] }
  | { kind: "host"; known: readonly KnownPosition[] };

/** Who states an order: the host, by its markup, or a page that `refresh()` asked for. */
export type OrderOrigin = "host" | "direct";

/** Why a list is out of date, and what showed it. */
export interface Staleness {
  reason: StaleDetail["reason"];
  dispute: Dispute;
  /**
   * Whether what is in dispute can be asked again with `retry()`: asking has failed, or
   * was cut short as the run ended. Not once it has been contradicted again.
   */
  isOwed?: boolean;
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
  /**
   * Called when asking again for what was in dispute has ended: the list is up to date,
   * or stays out of date with nothing on its way that can show otherwise.
   *
   * @param missing - Rows that a lookup which was asked again says are not in the list,
   * when that has shown the list to be up to date.
   */
  onChecked?(missing?: readonly string[]): void;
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
  /**
   * How far asking again for what is in dispute has come: `due` once an order is taken
   * over and until {@link RowPages.startChecks}, `active` while the answer is on its way,
   * and `owed` when it has failed, for `retry()` to have it asked once more.
   */
  #check: "none" | "due" | "active" | "owed" = "none";
  /**
   * Goes up whenever asking again begins or ends: whoever has told a listener in between
   * knows by it whether the asking that they would end is still the one they began with.
   */
  #checkId = 0;
  /**
   * Who holds the asking again back: each a refresh that reads the list anew, for as long
   * as it does. Nothing is asked again while there is one.
   */
  readonly #holders = new Set<object>();
  /**
   * Those of {@link #holders} that were reading when a contradiction came: stating the
   * order that is held again is then no answer to it.
   */
  readonly #overtaken = new WeakSet<object>();
  /** Whether the run that the list is of has ended: nothing is asked again from then on. */
  #isClosed = false;
  /** The offsets of the pages that are asked again, and have not answered. */
  readonly #checkPages = new Set<number>();
  /** Ends the lookup that is made again; null when none is. */
  #checkLookup: AbortController | null = null;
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
      // What was known then is known still: it is what an answer has to agree with.
      this.#order.learn(knownOf(this.#dispute));
      if (options.stale.isOwed && this.#dispute.kind !== "host") this.#check = "owed";
    }
    this.#loader = new PageLoader({
      source,
      pageSize,
      onPage: (offset, page, excluded) => {
        const check = this.#checkId;
        const fits = this.commitPage(page, excluded);
        // Whoever was told that the list is stale can have begun to ask again, of another
        // source: that asking is not what this page has an answer to.
        const isSame = this.#checkId === check;
        // A page that is not asked again and does not fit ends the asking all the same.
        const isChecked =
          isSame &&
          (this.#pageChecked(offset, fits ? "fits" : "contradicts") || (!fits && this.#refute()));
        // Last, so that nobody acts on the rows before it is known whether they fit.
        options.onChange();
        if (isChecked) options.onChecked?.();
      },
      onError: (offset, error) => {
        const isChecked = this.#pageChecked(offset, "failed");
        // The placeholders stay.
        options.onChange();
        if (isChecked) options.onChecked?.();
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
    if (sharesIndex(answer)) return this.#contradicted("rows", asked);
    const hits = answer.positions.filter((position) => position.missing === undefined);
    try {
      // The whole answer first: a row that is known and said to be missing contradicts
      // the order as much as one that is said to be elsewhere.
      order.check(answer.positions);
      order.learn(hits);
    } catch {
      // A row where another is known to be, a known row somewhere else, or one gone.
      return this.#contradicted("rows", asked, target ? [] : answer.positions);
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
    return this.#isStale && (this.#check === "none" || this.#check === "owed");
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
    if (isBeingRefreshed) return false;
    // Asked again, and not answered: that tells whether the order is to be gone by.
    if (this.#isStale && !this.isRefuted) return false;
    // In this order: to ask whether a row is unavailable counts as use of its HTML, and
    // so decides which rows are kept.
    return this.isRefuted || this.unavailable(key);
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
   * Nobody is asked anything here. Where the list stays out of date, what showed it is
   * to be asked again: by {@link RowPages.startChecks}, once the caller has everything
   * else in place.
   *
   * @param origin - Who stated the order. What the host stated wrongly before is put
   * right only by the host.
   * @returns The controllers of what was under way for the list as it was: requests for
   * pages, and for another order also lookups. None of them is delivered any more. The
   * caller aborts them once everything else is in place, as whoever listens can call back in.
   */
  commitOrder(
    order: SparseOrder,
    version: string,
    rows: readonly PageRow[],
    origin: OrderOrigin = "host",
  ): AbortController[] {
    const isSame = order === this.#order;
    const detached = this.#loader.detachAll();
    this.#refused.clear();
    // Whatever was asked again was asked before this order was stated. Its lookup is
    // given up with the rest, by the caller.
    detached.push(...this.#endCheck());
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
    // The same order again, which the host or a page has stated anew. What the host had
    // wrong it has put right by that. Anything else is asked once more, and only the
    // answer can show the list to be up to date.
    if (this.#isStale) {
      const kind = this.#dispute?.kind ?? "host";
      // Not for a call that was reading when the source showed once more that the list
      // is not as it is held: what it brings can be from before. Only a refresh that
      // has begun since is another one.
      const isOvertaken = [...this.#holders].some((holder) => this.#overtaken.has(holder));
      if (kind !== "host" && !isOvertaken) this.#check = "due";
      else if (origin === "host") this.#settleDispute();
    }
    return detached;
  }

  /**
   * Takes a page that was asked for under this order, if it fits: its positions and its
   * HTML, all or none. One that does not fit teaches nothing, is not shown, and makes the
   * list stale.
   *
   * @returns Whether the page fits.
   */
  commitPage(page: Page, excluded?: ReadonlySet<string>): boolean {
    const reason = this.#mismatch(page);
    if (reason) {
      this.#refused.add(page.offset);
      this.#reportStale(reason, () => this.#pageDispute(page.offset, positionsOf(page)));
      return false;
    }
    this.#order.learn(positionsOf(page));
    for (const { key, html } of page.rows) {
      // Invalidated since the page was asked for: it is as the row was, and is asked for again.
      if (!excluded?.has(key)) this.#cache.set(key, html);
    }
    this.prune();
    return true;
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
    // Wherever the reader is: a page that is asked again to tell whether the list is up
    // to date. In view as well, one request serves both.
    for (const offset of this.#checkPages) {
      if (offset !== this.#reserved) offsets.add(offset);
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
   * @param origin - Who states it, which is who can put it right.
   * @throws TypeError when the rows are not well formed among themselves.
   */
  stage(
    count: number,
    version: string,
    rows: readonly PageRow[],
    offset: number,
    origin: OrderOrigin = "host",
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
      this.#contradict("rows", () => this.#disputeOf(origin, offset, positions));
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
    // What was asked again is given up with the rest, and is asked once more should the
    // list stay as it is.
    this.#giveUpCheck();
    this.#loader.reset();
    this.#retireLookups();
  }

  /**
   * Holds back asking again for what is in dispute, for a refresh that reads the list
   * anew: what it brings comes first. What is asked by now is given up, and nothing is
   * asked, by {@link RowPages.startChecks} or after `retry()`, until `holder` has
   * {@link RowPages.releaseChecks let go} and nobody else holds.
   *
   * @param holder - Whoever reads: what lets go again.
   */
  holdChecks(holder: object): void {
    this.#holders.add(holder);
    // Another asking from here on, also where none was under way: a contradiction that
    // whoever holds has just been told of came before it, and is what it answers.
    this.#checkId++;
    this.#giveUpCheck();
  }

  /**
   * Ends {@link RowPages.holdChecks} for `holder`. Nothing is asked here: the caller has
   * {@link RowPages.startChecks} do that, once everything else is in place.
   */
  releaseChecks(holder: object): void {
    this.#holders.delete(holder);
  }

  /** Gives up what is asked again by now. It is due once more. */
  #giveUpCheck(): void {
    if (this.#check !== "active") return;
    abortAll(this.#endCheck("due"));
  }

  /**
   * Call as the run ends that the list is of, before anything of it is let go: the source
   * is not asked again for what is in dispute, by whatever is resumed or let go of on the
   * way. What was to be asked stays so, for {@link RowPages.staleness} to hand on.
   */
  close(): void {
    this.#isClosed = true;
  }

  /** Has the source asked again after {@link RowPages.pause}. The caller renders. */
  resume(): void {
    const paused = this.#paused;
    this.#paused = null;
    paused?.resolve();
    this.startChecks();
  }

  /**
   * Takes what a refresh has brought for evidence that the list is out of date: it cannot
   * be under the version that it names, by what is held of that.
   *
   * @param offset - Of the page that `refresh()` asked for, when that is what brought it.
   * @param positions - Where that page says its rows are. What is known to be otherwise
   * is kept, for the answer that is asked again to be held against.
   */
  dispute(
    reason: StaleDetail["reason"],
    origin: OrderOrigin = "host",
    offset = 0,
    positions: readonly RowLocation[] = [],
  ): void {
    this.#contradict(reason, () => this.#disputeOf(origin, offset, positions));
  }

  /**
   * Asks again for what showed the list to be stale, when that is due: the rows of the
   * page, or the whole lookup, once. Only an answer that fits the order, and what was
   * known when the list went stale, shows the list to be up to date. One that contradicts
   * again leaves the list stale, for another refresh; one that fails can be asked for
   * with `retry()`. No other page can stand in for it, nor a request from before.
   * Nothing is asked while a refresh {@link RowPages.holdChecks holds} it back.
   *
   * Pages are asked for as any page is, so that a row that is invalidated meanwhile, a
   * refresh that reads the page, and whoever ends the requests of the list all count for
   * them as well.
   */
  startChecks(): void {
    const dispute = this.#dispute;
    if (this.#check !== "due" || this.#paused || this.#holders.size > 0 || this.#isClosed) return;
    if (!dispute || dispute.kind === "host") return;
    this.#check = "active";
    this.#checkId++;
    if (dispute.kind === "lookup") {
      void this.#checkByLookup(dispute.keys);
      return;
    }
    // As the pages are now, which need not be as they were when the rows were asked for.
    // The first of them in any case, also past the end or in a list without rows: what
    // was in dispute can be the count, which only the source can state again.
    const first = this.pageOf(dispute.offset);
    const end = Math.min(dispute.offset + Math.max(1, dispute.limit), this.#order.size);
    const given: AbortController[] = [];
    for (let offset = first; offset === first || offset < end; offset += this.#pageSize) {
      this.#checkPages.add(offset);
      this.#refused.delete(offset);
      // Nothing that was asked before counts: not a request that is on its way, nor one
      // that has failed, which would leave the page out until `retry()`.
      const request = this.#loader.detach(offset);
      if (request) given.push(request);
      this.#loader.forget(offset);
    }
    this.want(this.#wanted);
    abortAll(given);
  }

  /** Takes note of a page that has come or failed, and answers whether that ends a check. */
  #pageChecked(offset: number, outcome: "fits" | "contradicts" | "failed"): boolean {
    if (!this.#checkPages.has(offset)) return false;
    if (outcome === "fits") {
      this.#checkPages.delete(offset);
      if (this.#checkPages.size > 0) return false;
      this.#settleDispute();
      return true;
    }
    abortAll(this.#endCheck(outcome === "failed" ? "owed" : "none"));
    return true;
  }

  async #checkByLookup(keys: readonly string[]): Promise<void> {
    const check = (this.#checkLookup = new AbortController());
    const result = await this.locate(keys, check.signal, { includeKnown: true });
    if (this.#checkLookup !== check) return;
    this.#checkLookup = null;
    if (result.status === "located") this.#settleDispute();
    // Again what cannot be: only another refresh helps. Anything else can be asked again,
    // also nobody being there to ask for now.
    else abortAll(this.#endCheck(result.status === "inconsistent" ? "none" : "owed"));
    this.#options.onChecked?.(result.status === "located" ? result.missing : []);
    this.#options.onChange();
  }

  /**
   * Gives up the asking again that is under way. What is in dispute stays so.
   *
   * @param next - How far the asking has come from here on.
   * @returns The controllers of what was asked: requests for pages, and a lookup. None of
   * them is delivered any more. The caller aborts them once everything else is in place,
   * as whoever listens can call back in.
   */
  #endCheck(next: "none" | "due" | "owed" = "none"): AbortController[] {
    const given: AbortController[] = [];
    for (const offset of this.#checkPages) {
      const request = this.#loader.detach(offset);
      if (request) given.push(request);
    }
    this.#checkPages.clear();
    if (this.#checkLookup) given.push(this.#checkLookup);
    this.#checkLookup = null;
    this.#check = next;
    this.#checkId++;
    return given;
  }

  /**
   * Ends the asking again for an answer that does not fit the order and is not the one
   * asked again: whatever that one says, the source has shown once more that the list is
   * not as it is held. Only another refresh helps: also where the asking was held back, or
   * had failed, so that it is not made after all, by `retry()` either.
   *
   * @returns Whether anything was still to be asked.
   */
  #refute(): boolean {
    if (!this.#isStale) return false;
    for (const holder of this.#holders) this.#overtaken.add(holder);
    if (this.#check === "none") return false;
    abortAll(this.#endCheck());
    return true;
  }

  /** What is in dispute when `origin` has stated what cannot be. */
  #disputeOf(origin: OrderOrigin, offset: number, positions: readonly RowLocation[]): Dispute {
    return origin === "host"
      ? { kind: "host", known: this.#contradictedBy(positions) }
      : this.#pageDispute(offset, positions);
  }

  #pageDispute(offset: number, positions: readonly RowLocation[]): Dispute {
    return { kind: "page", offset, limit: this.#pageSize, known: this.#contradictedBy(positions) };
  }

  /** The positions that are held and that `positions` cannot be true together with. */
  #contradictedBy(positions: readonly RowLocation[]): KnownPosition[] {
    const known = new Map<string, number>();
    for (const { key, index } of positions) {
      const held = this.#order.indexOf(key);
      // Elsewhere, or said to be gone.
      if (held !== undefined && held !== index) known.set(key, held);
      const holder = index === undefined ? undefined : this.#order.at(index);
      if (holder !== undefined && holder !== key) known.set(holder, index!);
    }
    return [...known].map(([key, index]) => ({ key, index }));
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
    // What an answer has to agree with before the list counts as up to date again.
    if (this.#dispute) for (const { key } of knownOf(this.#dispute)) keep.add(key);
    this.#order.retain(keep);
  }

  /** Call when rows leave the DOM. */
  evicted(keys: Iterable<string>): void {
    for (const key of keys) this.#cache.evicted(key);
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

  /**
   * Takes a lookup for evidence that the list is out of date.
   *
   * @param positions - What it answered, where that was well formed.
   */
  #contradicted(
    reason: StaleDetail["reason"],
    keys: readonly string[],
    positions: readonly RowLocation[] = [],
  ): LookupResult {
    // Also the lookup that is itself the asking again, which then has no more to say.
    this.#contradict(reason, () => ({
      kind: "lookup",
      keys,
      known: this.#contradictedBy(positions),
    }));
    return { status: "inconsistent", reason };
  }

  /**
   * Takes the list to be out of date by something that cannot be true of it as it is
   * held, and ends whatever was to be asked again: that has no more to say. Not an asking
   * that whoever was told of this has begun since, of another source.
   */
  #contradict(reason: StaleDetail["reason"], dispute: () => Dispute): void {
    const check = this.#checkId;
    this.#reportStale(reason, dispute);
    if (this.#checkId !== check || !this.#refute()) return;
    this.#options.onChecked?.();
    this.#options.onChange();
  }

  /**
   * Call when pages come from elsewhere: all are requested again, and tell anew whether
   * the order fits. The order itself stays, as the source is one of the same list.
   */
  sourceChanged(): void {
    const isDisputed = this.#isStale && this.#dispute !== null && this.#dispute.kind !== "host";
    // All that was under way is taken off first and given up last. Whoever hears of that
    // can bring yet another source: what is asked of it is then not among what is given
    // up here.
    const given = this.#endCheck(isDisputed ? "due" : "none");
    const lookups = this.#lookups;
    this.#lookups = new AbortController();
    this.#cache.markAllStale();
    given.push(...this.#loader.detachAll());
    this.#refused.clear();
    // What a page or a lookup had wrong is for the new source to answer. Not what the
    // host stated: that is as wrong as it was.
    if (isDisputed) this.startChecks();
    lookups.abort();
    abortAll(given);
  }

  /**
   * Requests failed pages again when they are wanted. What showed the list to be stale is
   * asked again as well, when asking has failed before.
   */
  retry(): void {
    this.#loader.retry();
    if (!this.#isStale || this.#check !== "owed") return;
    this.#check = "due";
    this.startChecks();
  }

  /**
   * Forgets the HTML of a row, and gives up a request that may bring it as it was. Where
   * the row is stays known. Of a row nobody knows, no request is given up: whichever of
   * those under way brings it has its other rows taken, and this one asked for again.
   */
  invalidate(key: string): void {
    this.#cache.drop(key);
    const index = this.#order.indexOf(key);
    if (index === undefined) {
      this.#loader.exclude(key);
      return;
    }
    const offset = this.pageOf(index);
    this.#loader.supersede(offset);
    if (this.#checkPages.has(offset)) this.#askChecksAgain();
  }

  /** {@link RowPages.invalidate} for every row. */
  invalidateAll(): void {
    this.#cache.clear();
    this.#forgetRequests();
    this.#askChecksAgain();
  }

  /**
   * Has the pages that are asked again requested once more, after their requests were
   * given up for content that has changed. Not left to the next render: a hidden list
   * has none, and the asking again goes on wherever the reader is.
   */
  #askChecksAgain(): void {
    if (this.#checkPages.size > 0 && !this.#paused) this.want(this.#wanted);
  }

  /** Aborts all requests, for pages and for positions, and forgets what earlier answers lacked. */
  reset(): void {
    abortAll(this.#endCheck());
    this.#forgetRequests();
    this.#retireLookups();
  }

  #isHeld(key: string): boolean {
    return this.#cache.get(key) !== undefined;
  }

  #reportStale(reason: StaleDetail["reason"], dispute: () => Dispute): void {
    // The first of an episode is what is asked again: what follows can be its consequence.
    if (!this.#isStale) {
      this.#dispute = dispute();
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
    return {
      reason: this.#staleReason,
      dispute: this.#dispute ?? { kind: "host", known: [] },
      isOwed: this.#check !== "none",
    };
  }

  /** The list is up to date as far as anyone knows: nothing is in dispute. */
  #settleDispute(): void {
    const given = this.#endCheck();
    this.#dispute = null;
    this.#isStale = false;
    this.#isReported = false;
    abortAll(given);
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

/** Aborts what was given up, once its owner has everything else in place. */
function abortAll(controllers: readonly AbortController[]): void {
  for (const controller of controllers) controller.abort();
}

function knownOf(dispute: Dispute): readonly KnownPosition[] {
  return dispute.known;
}

function positionsOf({ rows, offset }: Page): RowLocation[] {
  return rows.map(({ key }, at) => ({ key, index: offset + at }));
}

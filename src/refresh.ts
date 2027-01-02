import { fitsLayout } from "./layout-limit.ts";
import type { Page, PageRow } from "./page-loader.ts";
import type { PendingFocus, PinnedRows } from "./pinned-rows.ts";
import {
  type Candidates,
  type Neighbor,
  type PlacedNeighbor,
  type Preservation,
  preserve,
  type ProposedOrder,
} from "./preservation.ts";
import type { ReaderPosition } from "./reader-position.ts";
import { keyOf } from "./renderer.ts";
import { OrderConflict, type RowLocation, type SparseOrder } from "./row-order.ts";
import type { RowPages } from "./row-pages.ts";
import type { RowWindow } from "./row-window.ts";
import type { Scroller } from "./scroller.ts";
import type { StaleList } from "./stale-list.ts";

/** Detail of `turbo-virtual:refreshed`: the list as it is from now on. */
export interface RefreshDetail {
  /** Number of all rows. */
  count: number;
  /** The version of their order. */
  version: string;
}

/** How a call of `refresh()` ended. */
export type RefreshResult =
  /** The list is as the source has it now: its order, and the rows that came. */
  | { status: "committed" }
  /** A later refresh, another source, another `src` or another list came first. */
  | { status: "superseded" }
  /** The element was not in the document, or left it before the refresh was done. */
  | { status: "disconnected" }
  /** The page could not be read, did not fit, or rows that must not be lost were not found. */
  | { status: "failed" };

/** What the host states after a morph, or after a script has changed it. */
export interface HostProposal {
  count: number;
  version: string;
  /** The rows that came with it, from `offset` on; none when a script made the change. */
  rows: readonly PageRow[];
  /** Index of the first of `rows`; null when no rows came. */
  offset: number | null;
  /** The list element that came with it, whose attributes count once this does. */
  list: Element | null;
}

/** The parts of the element that a refresh changes. */
export interface RefreshOptions {
  window: RowWindow;
  pages: RowPages;
  pins: PinnedRows;
  position: ReaderPosition;
  staleList: StaleList;
  scroller: Scroller;
  list: HTMLElement;
  /** Rows on either side of the reader, and of focus, that can stand in for a row that is gone. */
  pageSize: number;
  isPlaceholder: (row: Element) => boolean;
  /** Gives the list the attributes of the one that came with a refresh. */
  adopt: (list: Element) => void;
  /** Has the host state the count and the version that the list has, and not a proposal. */
  reflect: () => void;
  /**
   * Called when the new order counts, before the list takes its new height.
   *
   * @param released - Pinned rows that are not in it.
   */
  onTakenOver: (released: readonly string[]) => void;
  /** Called once a refresh has been taken over and rendered. */
  onRefreshed: (detail: RefreshDetail) => void;
  /** Whether the reader follows the end of a list that opens there. */
  followsEnd: () => boolean;
  /** Tells of the page that a refresh could not read. */
  onError: (offset: number, error: unknown) => void;
  /**
   * Called as a refresh begins and ends to wait for a row to be let go of, which nothing
   * tells of by itself: {@link Refresh.reconsider} is to be called when Pins change.
   */
  onDeferral: (waits: boolean) => void;
  /**
   * Called when the refresh that was under way has been taken over, has ended otherwise,
   * or waits with nothing being done for it: as {@link Refresh.whenEnded} settles.
   */
  onEnded: () => void;
  /** Aborted when the element stops. */
  signal: AbortSignal;
}

/** How the reader had it before anything changed. */
interface Before {
  place: Candidates["place"];
  neighbors: PlacedNeighbor[];
  focus: PendingFocus | null;
  focusNeighbors: Neighbor[];
  /** Who had the scroller then. */
  claim: number;
}

/** One call of `refresh()`. */
interface DirectCall {
  /** The page that it reads, and keeps others from asking for; null before it has one. */
  offset: number | null;
  isSettled: boolean;
  resolve: (result: RefreshResult) => void;
  /** Ends its read. */
  abort: AbortController;
}

/** An order that is to take the place of the one the list has, and what is known of it. */
interface Proposal extends HostProposal {
  /** The call that asked for it, when it is `direct`. */
  call: DirectCall | null;
  /** Where the order comes from: the `host`'s markup, or a page asked for `direct`ly. */
  origin: "host" | "direct";
  /** Counts the proposals of a list. */
  generation: number;
  /** The positions known in the proposed order; the list's own order when it stays. */
  order: SparseOrder;
  /** Rows that a lookup has shown not to be in it. */
  missing: Set<string>;
  /** Rows that were asked for, whatever came of it. */
  asked: Set<string>;
  /** Whether a lookup for it has failed, so that none is made again. */
  hasFailed: boolean;
  /** Why it waits, when nothing is under way for it. */
  blocked: "deferred" | "failed" | null;
  /**
   * Whether it has stopped short because the host was stating an order again: what the
   * host states then decides whether it goes on.
   */
  isSuspended: boolean;
  /**
   * Whether the host has stated this order again while a lookup for it was on its way.
   * One that turns out to have failed is then of the refresh before, and is made anew.
   */
  isRestated: boolean;
  /** Ends what is under way for it. */
  abort: AbortController;
}

/**
 * Takes the list from the server's old rows to its new ones, with the reader left in
 * place. What the server proposes is staged first: the list stays as it is until it is
 * known where the rows that must not be lost are in the new order, and then changes at once.
 */
export class Refresh {
  readonly #options: RefreshOptions;
  /** Null when no refresh is under way. */
  #before: Before | null = null;
  /** The list element that a morph brought, not yet taken over. */
  #staged: Element | null = null;
  #proposal: Proposal | null = null;
  #generation = 0;
  /** The call of `refresh()` that nothing has come of yet. The last refresh to start wins. */
  #direct: DirectCall | null = null;
  /** The call that has a page reserved for its read. */
  #reader: DirectCall | null = null;
  /** Whether the host is being changed, and the element has not acted on it yet. */
  #isBatchOpen = false;
  /** Whether `refresh()` was called since, so that these changes count for nothing. */
  #ignoresBatch = false;
  /** Rows invalidated since the refresh that is under way began; `all` for every row. */
  #invalidated: Set<string> | "all" = new Set();
  #isDeferred = false;
  /** Whether the element stops: nothing is asked of the source any more. */
  #isStopping = false;
  /** Called once the refresh that is under way has ended, or waits for who knows how long. */
  #waiters: Array<() => void> = [];

  constructor(options: RefreshOptions) {
    this.#options = options;
    options.signal.addEventListener("abort", () => this.#proposal?.abort.abort());
  }

  /**
   * Notes where the reader is, as the host begins to change. Only the first call in a
   * refresh counts. A call of `refresh()` from before gives way to it.
   */
  begin(): void {
    this.#isBatchOpen = true;
    // Called for in the middle of these changes: it is the later one.
    if (this.#ignoresBatch) return;
    const direct = this.#direct;
    if (direct) {
      this.#drop();
      this.#finish(direct, "superseded");
    }
    // An order that waits is looked at again once the host is done, and does not count
    // as waiting until then. Only one that waits: nothing else is being done for it.
    if (this.#proposal?.blocked) this.#proposal.isSuspended = true;
    this.#before ??= this.#capture();
  }

  /**
   * Call when the host has changed, before acting on it. When `refresh()` was called
   * meanwhile, the host states again what the list has.
   */
  endBatch(): void {
    this.#isBatchOpen = false;
    if (!this.#ignoresBatch) return;
    this.#ignoresBatch = false;
    this.#staged = null;
    this.#options.reflect();
  }

  /**
   * Whether a refresh of either kind has begun, and something is still being done for it.
   * Not one that waits for a row to be let go of, or for `retry()`: that can be for ever.
   */
  get isUnderWay(): boolean {
    // One that is looked at again once the host has stated its order is not waiting.
    if (this.#proposal) return this.#proposal.blocked === null || this.#proposal.isSuspended;
    return this.#before !== null || this.#direct !== null;
  }

  /**
   * Whether an order waits to take over, and nothing is being done for it: until a row is
   * let go of, or until `retry()`. No page comes for the list as it is meanwhile.
   */
  get isBlocked(): boolean {
    return this.#proposal !== null && !this.isUnderWay;
  }

  /**
   * Whether that order waits for `retry()`: the rows that must not be lost could not be
   * looked up in it, so that nothing the list has can be gone by until they are.
   */
  get hasFailed(): boolean {
    return this.#proposal?.blocked === "failed" && !this.#proposal.isSuspended;
  }

  /**
   * Settles once the refresh that is under way has been taken over, has ended otherwise,
   * or waits with nothing being done for it. At once when none is under way.
   */
  whenEnded(): Promise<void> {
    if (!this.isUnderWay) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  /** Tells those who wait for the refresh that there is nothing more to wait for. */
  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
    this.#options.onEnded();
  }

  /**
   * Ends what waits on an order that does not come for now: a reveal whose row nobody
   * knows, or whose content no page will bring meanwhile. `retry()` does not bring it back.
   */
  #block(): void {
    const { position } = this.#options;
    if (position.awaitingKey !== null) position.release();
    else position.settleHopeless();
    this.#wake();
  }

  /** Whether the host has begun to change, and nothing has come of it yet. */
  get hasBegun(): boolean {
    return this.#before !== null && this.#direct === null;
  }

  /**
   * Asks the source for the list as it is now: the page where the reader is, which can be
   * of another order. The list changes as for a morph, and the host then states its count
   * and version.
   */
  direct(): Promise<RefreshResult> {
    const { reflect, window, signal } = this.#options;
    let resolve!: (result: RefreshResult) => void;
    const result = new Promise<RefreshResult>((settle) => {
      resolve = settle;
    });
    const call: DirectCall = {
      offset: null,
      isSettled: false,
      resolve,
      abort: new AbortController(),
    };
    const previous = this.#direct;
    const isInBatch = this.#isBatchOpen;
    const hadHost = this.#before !== null && previous === null;
    this.#generation++;
    // Before anyone is told, as the call itself is: whoever listens can change the host
    // once more, which is then part of what this call leaves behind.
    if (isInBatch) this.#ignoresBatch = true;
    // In place before anyone is told: whoever listens finds this call the one that counts,
    // and one that they make then is the later of the two.
    this.#drop(call);
    if (previous) this.#finish(previous, "superseded");
    // What a morph or a script had stated counts for nothing now, whichever call it is
    // that goes on. Not what whoever was just told has stated since: that is a change of
    // its own, later than this call, and the host is left to say it.
    if (hadHost && !isInBatch && !this.#isBatchOpen && !signal.aborted) reflect();
    // Whoever was told of any of that can have called `refresh()` in turn.
    if (!this.#isLive(call)) return result;
    if (isInBatch) {
      // Not before the host is done changing.
      queueMicrotask(() => void this.#read(call));
    } else {
      void this.#read(call);
    }
    if (!signal.aborted && !isInBatch) window.render();
    return result;
  }

  /**
   * Call when the HTML of a row has changed, or of every row without `key`. What a refresh
   * that is under way has asked for, or was given, shows the row as it was: its place in
   * the order counts, and its HTML does not.
   */
  invalidate(key?: string): void {
    if (!this.#before && !this.#direct) return;
    if (key === undefined) this.#invalidated = "all";
    else if (this.#invalidated !== "all") this.#invalidated.add(key);
  }

  /**
   * Call when focus or the Pins have changed, or rows can be looked up now: an order that
   * waits for a row to be let go of, or found, is tried again as things are.
   */
  reconsider(): void {
    const proposal = this.#proposal;
    if (proposal?.blocked === "deferred") void this.#advance(proposal);
  }

  /**
   * Call for `retry()`: an order that waits because its rows could not be looked up has
   * them asked for again, as things are now.
   */
  retry(): void {
    const proposal = this.#proposal;
    if (proposal?.blocked !== "failed") return;
    proposal.hasFailed = false;
    proposal.asked.clear();
    void this.#advance(proposal);
  }

  /**
   * Call when the element stops, before anything is aborted: the call of `refresh()` that
   * is under way ends for that reason, whatever those who listen do next.
   *
   * @param brought - The list element that a morph brought together with what stops it.
   */
  stop(status: "disconnected" | "superseded", brought: Element | null = null): void {
    const direct = this.#direct;
    this.#isStopping = true;
    // First: resuming the pages, as dropping an order does, would have the source asked.
    this.#options.pages.close();
    this.#drop();
    // Only what came with the very change that ends this run stays: a list that starts
    // anew for another `src` opens with it. Rows from before are of the source that is gone.
    this.#staged = brought;
    if (direct) this.#finish(direct, status);
  }

  /** The call of `refresh()` that is under way, for {@link Refresh.sourceChanged}. */
  get call(): object | null {
    return this.#direct;
  }

  /**
   * Call when pages come from another source. A call of `refresh()` ends, as what it read
   * is from the source that is gone. What the host has stated stays, and is asked for anew.
   *
   * @param before - The call that was under way before anything was asked of the new
   * source. One that the new source has made as it was asked is of that source, and stays.
   */
  sourceChanged(before: object | null): void {
    const direct = this.#direct;
    if (direct) {
      if (direct !== before) return;
      this.#drop();
      this.#finish(direct, "superseded");
      return;
    }
    const proposal = this.#proposal;
    if (!proposal) return;
    proposal.hasFailed = false;
    // What the source that is gone was asked, this one has yet to be.
    proposal.asked.clear();
    if (proposal.blocked) void this.#advance(proposal);
  }

  /** The list element received and not yet taken over. */
  get staged(): Element | null {
    return this.#staged;
  }

  /** The HTML of the rows received and not yet taken over. */
  get rows(): readonly string[] {
    return [...(this.#staged?.children ?? [])].map((row) => row.outerHTML);
  }

  /** Takes the list element the server sent along. Nothing of it counts yet. */
  receive(list: Element): void {
    this.#staged = list;
  }

  /** Lets go of the list element that was received: it was sent for another list. */
  forget(): void {
    this.#staged = null;
  }

  /**
   * The rows whose positions in the order that is held are needed for as long as a
   * proposal waits: of the reader's place and of focus, and of the rows around them.
   */
  *keys(): Iterable<string> {
    const before = this.#before;
    if (!before || !this.#proposal) return;
    if (before.place?.key !== undefined) yield before.place.key;
    if (before.focus) yield before.focus.key;
    for (const { key } of before.neighbors) yield key;
    for (const { key } of before.focusNeighbors) yield key;
  }

  /**
   * Ends the refresh without taking it over: what the host stated was not a list. The
   * host states again what the list has.
   */
  reject(): void {
    // The host is being changed again: what it states now is for that change to tell, and
    // is not taken back here.
    const wasChanging = this.#isBatchOpen && !this.#ignoresBatch;
    const before = this.#before;
    const ended = this.#proposal;
    const staged = this.#staged;
    this.#end(ended);
    // Asked only now: ending the order gives its lookups up, and whoever hears of that
    // can have the host state another, which is then the later of the two.
    const isChanging = this.#isBatchOpen && !this.#ignoresBatch;
    if (!isChanging) this.#options.reflect();
    // What was noted for a change that had begun before. One that has begun since has
    // noted its own.
    else if (wasChanging && !this.#direct) {
      this.#before ??= before;
      // The list element that has come with that change is not of the order that ends.
      if (staged !== ended?.list) this.#staged ??= staged;
    }
  }

  /** Ends the refresh without taking it over, and leaves the host as it is. */
  abandon(): void {
    this.#end(this.#proposal);
  }

  /**
   * Takes what the host states now for the order to change to. The list changes once the
   * rows that must not be lost are found in it, which can take a lookup. Does nothing when
   * no refresh has begun.
   *
   * @throws TypeError when the rows are not well formed among themselves.
   */
  propose(host: HostProposal): void {
    if (!this.#before) return;
    const { pages } = this.#options;
    const previous = this.#proposal;
    // Whoever hears that the list is stale can call `refresh()`, which is then the one
    // that counts: nothing of it is ended here.
    const generation = this.#generation;
    // Nor of a run that has ended: whoever hears that what was asked again is given up
    // can take the element out and put it back, and the host is then the next run's.
    const isCurrent = () => this.#generation === generation && !this.#options.signal.aborted;
    const reject = () => {
      if (isCurrent()) this.reject();
    };
    const order = pages.stage(host.count, host.version, host.rows, host.offset ?? 0);
    if (!order) {
      // Contradicts what is held under this version: the list is stale, and stays.
      reject();
      return;
    }
    if (!isCurrent()) return;
    const repeats =
      previous?.origin === "host" &&
      previous.count === host.count &&
      previous.version === host.version &&
      previous.order !== pages.order;
    if (repeats) {
      // The same order again: what was learned of it counts on, if the new rows fit it.
      try {
        // A row that a lookup has shown to be gone from this order cannot come with it.
        if (host.rows.some(({ key }) => previous.missing.has(key))) throw new RangeError();
        previous.order.learn(host.rows.map(({ key }, at) => ({ key, index: host.offset! + at })));
      } catch {
        pages.dispute("rows");
        reject();
        return;
      }
      // A script that states the same again brings no rows, and takes none away.
      if (host.offset !== null) Object.assign(previous, host);
      // Whatever is under way for it goes on; one that waits may have what it lacked, and
      // one whose lookup failed asks again, as it is a refresh anew.
      // So too where the host began to state this before the failure was on record.
      if (previous.hasFailed) {
        previous.hasFailed = false;
        previous.asked.clear();
      }
      // So does one that stopped short while the host was stating this: it is still the
      // order to change to.
      if (previous.blocked || previous.isSuspended) void this.#advance(previous);
      // A lookup that is on its way can have failed already, with nobody here told yet.
      else previous.isRestated = true;
      return;
    }
    previous?.abort.abort();
    // Whoever was told of that can have called `refresh()` as well, which has had the host
    // say again what the list has.
    if (this.#generation !== generation) return;
    // Or can have had the host state yet another order, which is acted on once the host
    // is done: that one is the later, and this one is not to take over before it.
    if (this.#isBatchOpen) {
      if (this.#proposal === previous) this.#proposal = null;
      return;
    }
    const proposal: Proposal = {
      ...host,
      call: null,
      origin: "host",
      generation: ++this.#generation,
      order,
      missing: new Set(),
      asked: new Set(),
      hasFailed: false,
      blocked: null,
      isSuspended: false,
      isRestated: false,
      abort: new AbortController(),
    };
    this.#proposal = proposal;
    void this.#advance(proposal);
  }

  /** Whether `proposal` is still the one to take over. */
  #isCurrent(proposal: Proposal): boolean {
    return this.#proposal === proposal && !this.#options.signal.aborted;
  }

  /**
   * Whether `proposal` has to stop short: the host is stating an order again, which is
   * acted on once the host is done. Until then the order before it takes nothing over,
   * has the host state nothing, and ends nothing that has come with the change. When the
   * host has stated the same order, {@link Refresh.propose} has it go on; any other ends it.
   */
  #yields(proposal: Proposal): boolean {
    if (!this.#isBatchOpen || this.#ignoresBatch) return false;
    proposal.isSuspended = true;
    return true;
  }

  /** Whether `call` is still the refresh that counts. */
  #isLive(call: DirectCall): boolean {
    return this.#direct === call && !call.isSettled && !this.#options.signal.aborted;
  }

  /**
   * Ends `proposal`, if it is still the one, and all that was noted for it. The call that
   * asked for it has failed.
   */
  #end(proposal: Proposal | null): void {
    if (proposal !== this.#proposal) return;
    const { window, signal } = this.#options;
    const call = proposal?.call ?? null;
    const wasPaused = this.#drop();
    if (call) this.#finish(call, "failed");
    this.#options.staleList.abandoned();
    if ((wasPaused || call) && !signal.aborted) window.render();
  }

  /**
   * Forgets the refresh that is under way, of either kind, and has the source asked again
   * for the list as it is. Settles nothing.
   *
   * @param next - The call of `refresh()` that counts from here on, in place before
   *   anyone hears that the one before has ended.
   * @returns Whether the source was not asked meanwhile. The caller renders.
   */
  #drop(next: DirectCall | null = null): boolean {
    const { pages } = this.#options;
    const proposal = this.#proposal;
    this.#proposal = null;
    this.#before = null;
    this.#staged = null;
    this.#direct = next;
    this.#invalidated = new Set();
    this.#defer(false);
    // What is asked again of the list as it is waits for what the call brings, from
    // before anyone is told and before the pages are asked once more: nothing is asked
    // between two refreshes. The call lets go as it ends, whoever ends it, and so holds
    // nothing once it has ended.
    if (next) pages.holdChecks(next);
    proposal?.abort.abort();
    const wasPaused = pages.isPaused;
    if (wasPaused) pages.resume();
    // What a host refresh had left to ask is asked of the list as it is, unless a call
    // takes over, which holds it back, or the element stops. What a call had held back
    // is asked as the call ends.
    else if (!next && !this.#isStopping) pages.startChecks();
    // Not while another refresh takes over from this one: whoever waits then waits for it.
    // Which one does is known only once the caller is done.
    queueMicrotask(() => {
      if (!this.isUnderWay) this.#wake();
    });
    return wasPaused;
  }

  /**
   * Settles `call`, once. The outcome is on record before anyone is told that its read
   * has ended: whatever they do then cannot change it.
   */
  #finish(call: DirectCall, status: RefreshResult["status"]): void {
    if (call.isSettled) return;
    call.isSettled = true;
    if (this.#direct === call) this.#direct = null;
    call.resolve({ status });
    // Only its own: a later call can have reserved the same page meanwhile.
    const { pages } = this.#options;
    if (call.offset !== null && this.#reader === call) {
      this.#reader = null;
      pages.release(call.offset);
    }
    // Only now that its page is anyone's again: what the call held back is asked of the
    // list as it is. Not where the call has taken over, which asks once the order is on
    // record; nor where another call goes on, or the element stops.
    pages.releaseChecks(call);
    if (status !== "committed" && this.#direct === null && !this.#isStopping) pages.startChecks();
    if (status !== "committed") call.abort.abort();
  }

  /** Notes whether a refresh waits for a row to be let go of, and tells of a change. */
  #defer(waits: boolean): void {
    if (this.#isDeferred === waits) return;
    this.#isDeferred = waits;
    this.#options.onDeferral(waits);
  }

  /** The page that a refresh reads first: where the reader is. */
  #offsetToRead(before: Before): number {
    const { pages, position, followsEnd } = this.#options;
    const { order } = pages;
    if (order.size === 0) return 0;
    if (followsEnd()) return pages.pageOf(order.size - 1);
    const last = position.last;
    const index = before.place?.index ?? (last ? order.indexOf(last.key) : undefined) ?? 0;
    return pages.pageOf(Math.min(Math.max(0, index), order.size - 1));
  }

  /** Reads the page for `call`, and proposes the order that it is of. */
  async #read(call: DirectCall): Promise<void> {
    if (!this.#isLive(call)) return;
    const { pages, followsEnd, onError, window, signal } = this.#options;
    const before = (this.#before = this.#capture());
    const followed = followsEnd();
    let offset = this.#offsetToRead(before);
    let page: Page;
    /** Pages read on the way to the end, which say where their rows are all the same. */
    const passed: Page[] = [];
    for (let reads = 1; ; reads++) {
      call.offset = offset;
      // Its own from before it is made: giving up the request for the page tells whoever
      // listens, who can call `refresh()`, and that call then reads and lets go in turn.
      this.#reader = call;
      // First, so that no render asks for it in between; then its request is given up.
      pages.reserve(offset);
      // Whoever was told of that can have called `refresh()` again.
      if (!this.#isLive(call)) return;
      try {
        // oxlint-disable-next-line no-await-in-loop -- the end of the list is known only from the first
        page = await pages.read(offset, call.abort.signal);
        if (!fitsLayout(page.count)) {
          throw new RangeError(`A list of ${page.count} rows is too long to lay out`);
        }
      } catch (error) {
        if (!this.#isLive(call)) return;
        this.#drop();
        this.#finish(call, "failed");
        onError(offset, error);
        // The page is anyone's again, if it is still wanted.
        if (!signal.aborted) window.render();
        return;
      }
      if (!this.#isLive(call)) return;
      // The end has moved: its last page is where a reader who follows it is.
      const last = pages.pageOf(Math.max(0, page.count - 1));
      if (!followed || !followsEnd() || last === offset || reads > 2) break;
      // Not past a page that cannot be of the list as it is held, under the version that
      // is held: whatever comes after it, this call has been told what cannot be.
      if (page.version === pages.version && !this.#stage(page)) {
        if (!this.#isLive(call)) return;
        this.#drop();
        this.#finish(call, "failed");
        if (!signal.aborted) window.render();
        return;
      }
      if (!this.#isLive(call)) return;
      passed.push(page);
      pages.release(offset);
      offset = last;
    }
    let order: SparseOrder | null;
    try {
      // One version names one list: pages that state it with different counts cannot all
      // be right, and the last of them is no better than those before it.
      // Any two of them: what one call was told is of one source at one time, and a
      // version that comes after does not make up for two that could not both be.
      const read = [...passed, page];
      const differs = read.some((one, at) =>
        read
          .slice(at + 1)
          .some(({ version, count }) => version === one.version && count !== one.count),
      );
      if (differs) pages.dispute("rows", "direct", page.offset, positionsOf(page));
      order = differs ? null : this.#stage(page);
      // Of the same list as the page at the end: a row that they hold is not gone.
      for (const earlier of passed) {
        if (earlier.version !== page.version) continue;
        order?.learn(earlier.rows.map(({ key }, at) => ({ key, index: earlier.offset + at })));
      }
    } catch (error) {
      order = null;
      // A row in two places under one version is as little one list as two counts are.
      if (error instanceof OrderConflict) {
        pages.dispute("rows", "direct", page.offset, positionsOf(page));
      } else onError(offset, error);
    }
    if (!this.#isLive(call)) return;
    if (!order) {
      // Cannot be under the version that it names: the list is stale, and stays.
      this.#drop();
      this.#finish(call, "failed");
      if (!signal.aborted) window.render();
      return;
    }
    const proposal: Proposal = {
      count: page.count,
      version: page.version,
      rows: page.rows,
      offset: page.offset,
      list: null,
      call,
      origin: "direct",
      generation: this.#generation,
      order,
      missing: new Set(),
      asked: new Set(),
      hasFailed: false,
      blocked: null,
      isSuspended: false,
      isRestated: false,
      abort: new AbortController(),
    };
    this.#proposal = proposal;
    void this.#advance(proposal);
  }

  /**
   * Holds a page that `refresh()` has read against the list as it is held, and answers
   * the order to gather its positions in. Null when it cannot be under the version that
   * it names: the list is then stale. So too for a key that the page has twice under the
   * version that is held, which a page that is scrolled to is refused for as well.
   *
   * @throws TypeError when a page of another version is not well formed in itself.
   */
  #stage(page: Page): SparseOrder | null {
    const { pages } = this.#options;
    try {
      return pages.stage(page.count, page.version, page.rows, page.offset, "direct");
    } catch (error) {
      if (error instanceof OrderConflict || page.version !== pages.version) throw error;
      // With where the page says its rows are: what was known there is kept, as for a
      // page that the list reads itself.
      pages.dispute("rows", "direct", page.offset, positionsOf(page));
      return null;
    }
  }

  /**
   * Brings `proposal` as far as it goes: takes it over when all that must not be lost is
   * accounted for, and looks rows up for that as often as it takes.
   */
  async #advance(proposal: Proposal): Promise<void> {
    const { pages, reflect } = this.#options;
    // As it is: whatever it waited for, it waits on.
    if (this.#yields(proposal)) return;
    proposal.isSuspended = false;
    proposal.blocked = null;
    this.#defer(false);
    while (this.#isCurrent(proposal)) {
      // The host has begun to state an order since, while a row was looked up.
      if (this.#yields(proposal)) return;
      const candidates = this.#candidates();
      const result = this.#preserve(proposal, candidates);
      if (result.status === "ready") {
        if (this.#commit(proposal, candidates, result)) return;
        // The reader has done something meanwhile: once more, as it is now.
        continue;
      }
      // It has to wait: pages and lookups of the order that is left would tell of another
      // version meanwhile. One that is taken over at once gives them up as it does.
      if (proposal.order !== pages.order) pages.pause();
      // That gives requests up, and whoever hears of it can start a refresh that counts
      // instead: what waits on that one is not this order's to end.
      if (!this.#isCurrent(proposal)) return;
      // Or can have the host state an order again: this one gives up nothing that waits
      // on it, which that order may bring.
      if (this.#yields(proposal)) return;
      if (result.status === "deferred") {
        proposal.blocked = proposal.hasFailed ? "failed" : "deferred";
        if (!proposal.hasFailed) {
          this.#defer(true);
          // Whoever waits for this refresh may wait for ever.
          this.#options.staleList.abandoned();
          this.#block();
          return;
        }
        // What could not be found out leaves the list as it is, and the host says so. The
        // order is kept, for `retry()` to ask again.
        const { call } = proposal;
        proposal.call = null;
        // The call has an answer to give: it could not find what must not be lost.
        if (call) this.#finish(call, "failed");
        if (!this.#isCurrent(proposal)) return;
        // Whoever heard that the read of the call has ended can have the host state an
        // order, which is not taken back.
        if (this.#yields(proposal)) return;
        reflect();
        // Whoever waits for this refresh has nothing to wait for.
        this.#options.staleList.abandoned();
        if (this.#isCurrent(proposal)) this.#block();
        return;
      }
      for (const key of result.keys) proposal.asked.add(key);
      proposal.isRestated = false;
      const target = { order: proposal.order, version: proposal.version };
      // oxlint-disable-next-line no-await-in-loop -- one batch at a time, each for what the last left open
      const answer = await pages.locate(result.keys, proposal.abort.signal, {
        target,
        // Once more before it has failed: what hangs on it is worth a second try.
        retries: 1,
      });
      if (!this.#isCurrent(proposal)) return;
      if (answer.status === "inconsistent" && this.#yields(proposal)) {
        // Not of the order that the host stated, and the host is stating one again: this
        // one ends without a word, and what is stated now is taken for an order anew.
        // The list is stale by the answer all the same.
        this.#proposal = null;
        proposal.abort.abort();
        return;
      }
      if (answer.status === "located") {
        for (const key of answer.missing) proposal.missing.add(key);
      } else if (answer.status === "failed" && proposal.isRestated) {
        // Stated again since it was asked: a refresh anew, which asks again.
        for (const key of result.keys) proposal.asked.delete(key);
      } else if (answer.status === "failed") {
        proposal.hasFailed = true;
      } else if (answer.status === "inconsistent") {
        // Not of the order that the host states: the list is stale, and stays.
        this.reject();
        return;
      } else {
        // Nobody to ask, or another source by now: whoever is there next is asked anew.
        for (const key of result.keys) proposal.asked.delete(key);
      }
    }
  }

  #preserve(proposal: Proposal, candidates: Candidates): Preservation {
    const { pages } = this.#options;
    const { order, missing, rows, offset, count, asked, hasFailed } = proposal;
    if (order === pages.order) {
      // Nothing moves, so nothing can be lost; a reveal goes on by itself.
      const { place, focus } = candidates;
      let kept = null;
      if (place) kept = place.key === undefined ? place : { key: place.key, offset: place.offset };
      return {
        status: "ready",
        place: kept,
        focus: focus?.key ?? null,
        released: [],
        reveal: null,
      };
    }
    const isWhole = offset === 0 && rows.length === count;
    const proposed: ProposedOrder = {
      size: order.size,
      indexOf: (key) => order.indexOf(key),
      isMissing: (key) => missing.has(key) || (isWhole && order.indexOf(key) === undefined),
    };
    return preserve(proposed, candidates, { canLocate: pages.canLocate && !hasFailed, asked });
  }

  /**
   * Takes `proposal` over, unless the reader has changed what there is to bring along
   * since `candidates` were read.
   *
   * @returns False when it has to be worked out anew.
   */
  #commit(
    proposal: Proposal,
    candidates: Candidates,
    result: Extract<Preservation, { status: "ready" }>,
  ): boolean {
    const options = this.#options;
    const { window, pages, pins, position, staleList, scroller, list, signal } = options;
    const isSame = proposal.order === pages.order;
    let isSettled = true;
    let isCommitted = false;
    let detached: AbortController[] = [];
    /** Where the list ended on the screen, when the reader is past it. */
    let endBefore: number | null = null;
    window.changeKeys(
      () => {
        // Catching up has the application's listeners run, which can do anything.
        if (!this.#isCurrent(proposal)) return null;
        // Such as have the host state an order again.
        if (this.#yields(proposal)) return null;
        if (signatureOf(this.#candidates()) !== signatureOf(candidates)) {
          isSettled = false;
          return null;
        }
        const { rows, offset, version } = proposal;
        if (isSame) {
          try {
            proposal.order.learn(rows.map(({ key }, at) => ({ key, index: (offset ?? 0) + at })));
          } catch {
            // A page has shown otherwise since the rows were checked.
            pages.dispute("rows", proposal.origin, offset ?? 0);
            if (this.#isCurrent(proposal)) this.reject();
            return null;
          }
        }
        const focus = this.#before?.focus ?? null;
        if (window.isOpen && !window.isHidden) {
          const end = (list.getBoundingClientRect().bottom - scroller.top) / scroller.zoom;
          if (end <= 0) endBefore = end;
        }
        // A row that was invalidated meanwhile is as it was then: asked for again.
        const invalidated = this.#invalidated;
        const fresh = invalidated === "all" ? [] : rows.filter(({ key }) => !invalidated.has(key));
        this.#invalidated = new Set();
        detached = pages.commitOrder(proposal.order, version, fresh, proposal.origin);
        if (proposal.list) options.adopt(proposal.list);
        this.#proposal = null;
        this.#before = null;
        this.#staged = null;
        isCommitted = true;
        // The host states what the list has from now on: what a call of `refresh()`
        // brought, or what a morph had stated before a failure had the host take it back.
        // Before anyone is told of anything: what they state then is theirs to state.
        options.reflect();
        // On record from here on: nothing that anyone does next can undo it.
        if (proposal.call) this.#finish(proposal.call, "committed");

        pins.release(result.released);
        // Nothing is carried in a hidden list, which has lost focus to being hidden.
        const live = position.isHidden ? null : pins.capture();
        const carried = focus && candidates.focus?.key === focus.key ? focus : live;
        pins.carry(
          result.focus !== null && carried ? { key: result.focus, record: carried.record } : null,
        );
        // Not in a list that is still out of date: where its row is said to be is for
        // what is asked again to confirm, and nobody is moved there until then.
        if (result.reveal === "found" && !pages.isStale) {
          position.resumeReveal();
        } else if (isSame && position.awaitingKey !== null) {
          // Nothing was found for it, as nothing has moved: it asks again for itself.
          position.lookUpAgain();
        } else if (!isSame || position.revealKey === null) {
          // A reveal whose row is gone ends; the reader is where they were, not on the way there.
          position.restore(result.place);
        }
        staleList.refreshed();
        options.onTakenOver(result.released);
        return !isSame;
      },
      () => {
        if (endBefore !== null) {
          // The reader is below the list, where another one is: that stays where it was.
          const end = (list.getBoundingClientRect().bottom - scroller.top) / scroller.zoom;
          if (Math.abs(end - endBefore) > 0.5) {
            scroller.moveBy(end - endBefore);
            window.syncOffset();
          }
        }
        // Only now: whoever listens finds the new list, and can do with it as they like.
        for (const controller of detached) controller.abort();
        if (!signal.aborted) position.approach();
      },
    );
    if (isCommitted) {
      // Unless a listener has begun the next refresh: whoever waits then waits for that.
      if (!this.isUnderWay) this.#wake();
      // Only now that the order is on record, for the call that brought it as well: the
      // source is asked again for what showed the list to be out of date, and whoever
      // answers can begin the next refresh.
      if (!signal.aborted) pages.startChecks();
      // The rows in view are asked for again, whether or not anything has moved.
      if (!signal.aborted) window.render();
      // One for every order that is taken over, also when a listener has taken the list
      // out meanwhile: it is on record, and the call that brought it has said so.
      options.onRefreshed({ count: proposal.count, version: proposal.version });
    }
    return isSettled;
  }

  /** What there is to bring along now, with the reader's place as it was when the refresh began. */
  #candidates(): Candidates {
    const { pins, position, scroller, list } = this.#options;
    let before = this.#before ?? this.#capture();
    if (scroller.claim !== before.claim) {
      if (scroller.isTakenFrom(position)) {
        // Another list has the scroller: where it is now is not this list's to change.
        before = { ...before, place: null, neighbors: [] };
      } else {
        // The reader has scrolled, or asked for a row: the list still shows what they see.
        before = this.#before = this.#capture();
      }
    }
    // Focus that the reader has moved meanwhile is where it is now.
    // Not in a hidden list, which has lost it to being hidden.
    const now = position.isHidden ? null : pins.capture();
    let { focus, focusNeighbors } = before;
    if (now && now.record.element !== focus?.record.element) {
      focus = now;
      focusNeighbors = this.#around(now.key);
      if (this.#before) Object.assign(this.#before, { focus, focusNeighbors });
    } else if (!now && focus && !position.isHidden && list.contains(focus.record.element)) {
      // Left by the reader, with the row still there to have it: nothing is brought back.
      // A row that a morph has moved to another list is gone from this one.
      focus = null;
      focusNeighbors = [];
      if (this.#before) Object.assign(this.#before, { focus, focusNeighbors });
    }
    const index = focus ? this.#options.pages.order.indexOf(focus.key) : undefined;
    return {
      place: before.place,
      neighbors: before.neighbors,
      focus: focus ? { key: focus.key, index: index ?? -1 } : null,
      focusNeighbors,
      pins: [...pins.current],
      reveal: position.revealKey,
    };
  }

  #capture(): Before {
    const { pins, position, scroller, pageSize } = this.#options;
    const mounted = this.#mounted();
    const seen = position.isHidden && !position.isSeeking ? null : position.currentSeen;
    let place: Before["place"] = null;
    let neighbors: PlacedNeighbor[] = [];
    if (seen) {
      const index =
        seen.key === undefined
          ? seen.index
          : (this.#options.pages.order.indexOf(seen.key) ??
            mounted.find((row) => row.key === seen.key)?.index);
      if (index !== undefined) {
        place = { ...seen, index };
        neighbors = mounted.filter(
          (row) => row.key !== seen.key && Math.abs(row.index - index) <= pageSize,
        );
      }
    }
    // Hiding the list takes focus away in any case.
    const focus = position.isHidden ? null : pins.capture();
    return {
      place,
      neighbors: position.isHidden ? [] : neighbors,
      focus,
      focusNeighbors: focus ? this.#around(focus.key) : [],
      claim: scroller.claim,
    };
  }

  /**
   * The rows mounted with content around the row `key`, that row left out. Only those: a
   * row that is not on the screen is not brought in to take focus.
   */
  #around(key: string): Neighbor[] {
    const { pages, pageSize } = this.#options;
    const index = pages.order.indexOf(key);
    if (index === undefined) return [];
    return this.#mounted()
      .filter((row) => row.key !== key && Math.abs(row.index - index) <= pageSize)
      .map((row) => ({ key: row.key, index: row.index }))
      .toSorted((a, b) => a.index - b.index);
  }

  /** The rows mounted with content, where they are in the order and on the screen. */
  #mounted(): PlacedNeighbor[] {
    const { list, scroller, isPlaceholder, pages } = this.#options;
    const { top, zoom } = scroller;
    const rows: PlacedNeighbor[] = [];
    for (const row of list.children) {
      if (isPlaceholder(row)) continue;
      const key = keyOf(row);
      const index = key === undefined ? undefined : pages.order.indexOf(key);
      if (key === undefined || index === undefined) continue;
      rows.push({ key, index, offset: (top - row.getBoundingClientRect().top) / zoom });
    }
    return rows;
  }
}

/** Where a page says its rows are. */
function positionsOf({ rows, offset }: Page): RowLocation[] {
  return rows.map(({ key }, at) => ({ key, index: offset + at }));
}

/** Tells two readings of what there is to bring along apart. */
function signatureOf({ place, focus, pins, reveal }: Candidates): string {
  return JSON.stringify([
    place && [place.key ?? place.index, Math.round(place.offset)],
    focus?.key,
    pins.toSorted(),
    reveal,
  ]);
}

import type { PageRow } from "./page-loader.ts";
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
import type { SparseOrder } from "./row-order.ts";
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
  /** Called when the new order counts, before the list takes its new height. */
  onTakenOver: () => void;
  /** Called once a refresh has been taken over and rendered. */
  onRefreshed: (detail: RefreshDetail) => void;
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

/** An order that is to take the place of the one the list has, and what is known of it. */
interface Proposal extends HostProposal {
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

  constructor(options: RefreshOptions) {
    this.#options = options;
    options.signal.addEventListener("abort", () => this.#proposal?.abort.abort());
  }

  /** Notes where the reader is. Only the first call in a refresh counts. */
  begin(): void {
    this.#before ??= this.#capture();
  }

  /** Whether a refresh has begun, and nothing has come of it yet. */
  get hasBegun(): boolean {
    return this.#before !== null;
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
    this.#end(this.#proposal);
    this.#options.reflect();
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
    const order = pages.stage(host.count, host.version, host.rows, host.offset ?? 0);
    if (!order) {
      // Contradicts what is held under this version: the list is stale, and stays.
      this.reject();
      return;
    }
    const repeats =
      previous?.origin === "host" &&
      previous.count === host.count &&
      previous.version === host.version &&
      previous.order !== pages.order;
    if (repeats) {
      // The same order again: what was learned of it counts on, if the new rows fit it.
      try {
        previous.order.learn(host.rows.map(({ key }, at) => ({ key, index: host.offset! + at })));
      } catch {
        pages.dispute("rows", host.version);
        this.reject();
        return;
      }
      Object.assign(previous, host);
      // Whatever is under way for it goes on; one that waits may have what it lacked.
      if (previous.blocked) void this.#advance(previous);
      return;
    }
    previous?.abort.abort();
    const proposal: Proposal = {
      ...host,
      origin: "host",
      generation: ++this.#generation,
      order,
      missing: new Set(),
      asked: new Set(),
      hasFailed: false,
      blocked: null,
      abort: new AbortController(),
    };
    this.#proposal = proposal;
    void this.#advance(proposal);
  }

  /** Whether `proposal` is still the one to take over. */
  #isCurrent(proposal: Proposal): boolean {
    return this.#proposal === proposal && !this.#options.signal.aborted;
  }

  /** Ends `proposal`, if it is still the one, and all that was noted for it. */
  #end(proposal: Proposal | null): void {
    if (proposal !== this.#proposal) return;
    this.#proposal = null;
    this.#before = null;
    this.#staged = null;
    proposal?.abort.abort();
    const { pages, window, signal } = this.#options;
    if (!pages.isPaused) return;
    pages.resume();
    if (!signal.aborted) window.render();
  }

  /**
   * Brings `proposal` as far as it goes: takes it over when all that must not be lost is
   * accounted for, and looks rows up for that as often as it takes.
   */
  async #advance(proposal: Proposal): Promise<void> {
    const { pages, reflect } = this.#options;
    proposal.blocked = null;
    while (this.#isCurrent(proposal)) {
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
      if (result.status === "deferred") {
        proposal.blocked = proposal.hasFailed ? "failed" : "deferred";
        // What could not be found out leaves the list as it is, and the host says so.
        if (proposal.hasFailed) reflect();
        return;
      }
      for (const key of result.keys) proposal.asked.add(key);
      const target = { order: proposal.order, version: proposal.version };
      // oxlint-disable-next-line no-await-in-loop -- one batch at a time, each for what the last left open
      const answer = await pages.locate(result.keys, proposal.abort.signal, { target });
      if (!this.#isCurrent(proposal)) return;
      if (answer.status === "located") {
        for (const key of answer.missing) proposal.missing.add(key);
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
            pages.dispute("rows", version);
            this.reject();
            return null;
          }
        }
        const focus = this.#before?.focus ?? null;
        if (window.isOpen && !window.isHidden) {
          const end = (list.getBoundingClientRect().bottom - scroller.top) / scroller.zoom;
          if (end <= 0) endBefore = end;
        }
        detached = pages.commitOrder(proposal.order, version, rows);
        if (proposal.list) options.adopt(proposal.list);
        this.#proposal = null;
        this.#before = null;
        this.#staged = null;
        isCommitted = true;

        pins.release(result.released);
        // Nothing is carried in a hidden list, which has lost focus to being hidden.
        const live = position.isHidden ? null : pins.capture();
        const carried = focus && candidates.focus?.key === focus.key ? focus : live;
        pins.carry(
          result.focus !== null && carried ? { key: result.focus, record: carried.record } : null,
        );
        if (result.reveal === "found") {
          position.resumeReveal();
        } else if (!isSame || position.revealKey === null) {
          // A reveal whose row is gone ends; the reader is where they were, not on the way there.
          position.restore(result.place);
        }
        staleList.refreshed();
        options.onTakenOver();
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
      // The rows in view are asked for again, whether or not anything has moved.
      if (!signal.aborted) window.render();
      options.onRefreshed({ count: proposal.count, version: proposal.version });
    }
    return isSettled;
  }

  /** What there is to bring along now, with the reader's place as it was when the refresh began. */
  #candidates(): Candidates {
    const { pins, position, scroller } = this.#options;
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
   * The rows that the order knows around the row `key`, that row left out. Mounted or not:
   * focus goes to a row that is brought in for it.
   */
  #around(key: string): Neighbor[] {
    const { pages, pageSize } = this.#options;
    const { order } = pages;
    const index = order.indexOf(key);
    if (index === undefined) return [];
    const rows: Neighbor[] = [];
    const last = Math.min(order.size - 1, index + pageSize);
    for (let at = Math.max(0, index - pageSize); at <= last; at++) {
      const neighbor = at === index ? undefined : order.at(at);
      if (neighbor !== undefined) rows.push({ key: neighbor, index: at });
    }
    return rows;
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

/** Tells two readings of what there is to bring along apart. */
function signatureOf({ place, focus, pins, reveal }: Candidates): string {
  return JSON.stringify([
    place && [place.key ?? place.index, Math.round(place.offset)],
    focus?.key,
    pins.toSorted(),
    reveal,
  ]);
}

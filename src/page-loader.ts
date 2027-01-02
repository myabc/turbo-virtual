import { validatePageShape } from "./page-shape.ts";
import type { LocateRequest, Locations } from "./locations.ts";

/** One row as the server rendered it. */
export interface PageRow {
  /** The row's `id`. A page where it is not the `id` in `html` counts as a failure. */
  key: string;
  /** The whole row element, with its own tag and `id`. */
  html: string;
}

/** A slice of rows, and the order they were rendered from. */
export interface Page {
  /** In list order: as many as were asked for, or as the list has left from `offset`. */
  rows: PageRow[];
  /** The number of all rows in the list. */
  count: number;
  /** Index of the first row: the offset that was asked for, also when no row is left there. */
  offset: number;
  /**
   * Names the order: for one `src`, pages with equal versions have the same count and the
   * same row at every index. Only ever compared for being equal. Never empty.
   */
  version: string;
}

/** What a {@link PageSource} is asked for. */
export interface PageRequest {
  /** Index of the first row; a multiple of `limit`. */
  readonly offset: number;
  /** Rows per page: the list's `page-size`. */
  readonly limit: number;
  /** Aborted when the page is no longer wanted. */
  readonly signal: AbortSignal;
  /** The `id` of the list that asks, when it has one: to pick its answer out of a document. */
  readonly hostId?: string;
}

/** Where pages of rows come from. */
export interface PageSource {
  /**
   * Fetches the rows from `offset` on: `limit` of them, or fewer where the list ends, or
   * none beyond its end. Scrolling and a refresh ask alike. The list checks the form of
   * every page, and each row's HTML.
   *
   * @returns The page. A rejection counts as a failure, and is reported as
   * `turbo-virtual:error` unless the page is no longer wanted.
   */
  load(request: PageRequest): Promise<Page>;
  /**
   * Finds out where rows are, by their ids, without loading them: for a reveal of a row
   * that the list has not seen, and to keep hold of rows through a refresh. Optional: a
   * source without it serves a list that is only scrolled.
   *
   * @returns One answer for all the keys, of one order. A rejection counts as a failure of
   * the lookup, and is reported as `turbo-virtual:locate-error`.
   */
  locate?(request: LocateRequest): Promise<Locations>;
}

/**
 * Has every page of `source` checked before anyone takes it: its form, and then its rows
 * by `validateRows`, which needs a document. A page that fails either rejects the load.
 */
export function checkedSource(
  source: () => PageSource,
  validateRows: (rows: readonly PageRow[]) => void,
): PageSource {
  return {
    async load(request) {
      const page: unknown = await source().load(request);
      validatePageShape(page, request);
      validateRows(page.rows);
      return page;
    },
  };
}

/** Configuration of a {@link PageLoader}. */
export interface PageLoaderOptions {
  source: PageSource;
  /** Rows per page. */
  pageSize: number;
  /**
   * Receives each page that is still current when it arrives, and the keys that were
   * {@link PageLoader.exclude}d while it was on its way.
   */
  onPage(offset: number, page: Page, excluded: ReadonlySet<string>): void;
  /** Receives the failure of a request that is still current. */
  onError(offset: number, error: unknown): void;
}

/** A request that is under way. */
interface InFlight {
  controller: AbortController;
  /** Rows whose HTML has changed since it was made. */
  excluded: Set<string>;
}

/** Fetches pages of rows and never delivers a response to a request it has given up. */
export class PageLoader {
  readonly #options: PageLoaderOptions;
  // A request is current only while it is the one held for its offset.
  readonly #inFlight = new Map<number, InFlight>();
  readonly #failed = new Set<number>();
  #resets = 0;

  constructor(options: PageLoaderOptions) {
    this.#options = options;
  }

  /** Number of requests in flight that are still wanted and current. */
  get pending(): number {
    return this.#inFlight.size;
  }

  /**
   * States the offsets wanted now. Starts missing ones, aborts in-flight ones not
   * listed, and leaves failed ones alone. Ends when the source or an `abort` listener has
   * the loader {@link PageLoader.reset}, as the offsets are then no longer wanted.
   */
  want(offsets: Iterable<number>): void {
    const resets = this.#resets;
    const wanted = new Set(offsets);
    for (const offset of this.#inFlight.keys()) {
      if (this.#resets !== resets) return;
      if (!wanted.has(offset)) this.supersede(offset);
    }
    for (const offset of wanted) {
      if (this.#resets !== resets) return;
      if (!this.#inFlight.has(offset) && !this.#failed.has(offset)) void this.#load(offset);
    }
  }

  /**
   * Aborts the requests in flight when the list changes and forgets failures.
   * An abort listener can immediately request the same offsets again.
   */
  reset(): void {
    for (const controller of this.detachAll()) controller.abort();
  }

  /**
   * Gives up the requests in flight and forgets failures, as {@link PageLoader.reset}
   * does, but leaves aborting them to the caller: whoever listens for that can call back
   * in, and is to find the new state in place by then.
   *
   * @returns The controllers of the requests given up. None of them is delivered.
   */
  detachAll(): AbortController[] {
    this.#resets++;
    const previous = [...this.#inFlight.values()].map(({ controller }) => controller);
    this.#inFlight.clear();
    this.#failed.clear();
    return previous;
  }

  /** Forgets failures so that the next {@link PageLoader.want} requests them again. */
  retry(): void {
    this.#failed.clear();
  }

  /** Forgets a failure of `offset` alone, as {@link PageLoader.retry} does for all. */
  forget(offset: number): void {
    this.#failed.delete(offset);
  }

  /**
   * Call when the rows of a page change. Aborts its request, if one is in flight, and
   * never delivers it; the next {@link PageLoader.want} requests it again. A page that
   * has failed stays failed until {@link PageLoader.retry} or {@link PageLoader.forget}.
   */
  supersede(offset: number): void {
    this.detach(offset)?.abort();
  }

  /**
   * Gives up the request for `offset` as {@link PageLoader.supersede} does, but leaves
   * aborting it to the caller: whoever listens for that can call back in, and is to find
   * the new state in place by then.
   *
   * @returns The controller of the request given up, which is not delivered; null when
   * none was in flight.
   */
  detach(offset: number): AbortController | null {
    const request = this.#inFlight.get(offset);
    this.#inFlight.delete(offset);
    return request?.controller ?? null;
  }

  /**
   * Notes that the HTML of the row `key` has changed, for the requests that are in flight
   * now: whichever of them brings the row brings it as it was. None is given up for it,
   * as nobody knows which one that is, if any. A request made afterwards is not told.
   */
  exclude(key: string): void {
    for (const { excluded } of this.#inFlight.values()) excluded.add(key);
  }

  /** Whether the last request for `offset` failed and has not been forgotten. */
  failedAt(offset: number): boolean {
    return this.#failed.has(offset);
  }

  async #load(offset: number): Promise<void> {
    const { source, pageSize } = this.#options;
    const controller = new AbortController();
    const request: InFlight = { controller, excluded: new Set() };
    this.#inFlight.set(offset, request);
    let page: Page;
    try {
      page = await source.load({ offset, limit: pageSize, signal: controller.signal });
    } catch (error) {
      if (this.#inFlight.get(offset) !== request) return;
      this.#inFlight.delete(offset);
      this.#failed.add(offset);
      this.#options.onError(offset, error);
      return;
    }
    if (this.#inFlight.get(offset) !== request) return;
    this.#inFlight.delete(offset);
    this.#options.onPage(offset, page, request.excluded);
  }
}

/** One row as the server rendered it. */
export interface PageRow {
  /** The row's `id`. A page where it is not the `id` in `html` counts as a failure. */
  key: string;
  /** The whole row element, with its own tag and `id`. */
  html: string;
}

/** A slice of rows and the list version they were rendered from. */
export interface Page {
  /** In list order. */
  rows: PageRow[];
  /**
   * What the list's `version` attribute is for the same rows; null when unknown. A page with
   * anything but a string or null counts as a failure.
   */
  version: string | null;
}

/** What a {@link PageSource} is asked for. */
export interface PageRequest {
  /** Index of the first row; a multiple of `limit`. */
  readonly offset: number;
  /** Rows per page: the list's `page-size`. */
  readonly limit: number;
  /** Aborted when the page is no longer wanted. */
  readonly signal: AbortSignal;
}

/** Where pages of rows come from. */
export interface PageSource {
  /**
   * Fetches the rows from `offset` on. A page with fewer rows than `limit` counts as out
   * of date, unless the list ends there.
   *
   * @returns The page. A rejection counts as a failure, and is reported as
   * `turbo-virtual:error` unless the page is no longer wanted.
   */
  load(request: PageRequest): Promise<Page>;
}

/** Configuration of a {@link PageLoader}. */
export interface PageLoaderOptions {
  source: PageSource;
  /** Rows per page. */
  pageSize: number;
  /** Receives each page that is still current when it arrives. */
  onPage(offset: number, page: Page): void;
  /** Receives the failure of a request that is still current. */
  onError(offset: number, error: unknown): void;
}

/** Fetches pages of rows and never delivers a response to a request it has given up. */
export class PageLoader {
  readonly #options: PageLoaderOptions;
  // A request is current only while its controller is the one held for its offset.
  readonly #inFlight = new Map<number, AbortController>();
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
    this.#resets++;
    const previous = [...this.#inFlight.values()];
    this.#inFlight.clear();
    this.#failed.clear();
    for (const controller of previous) controller.abort();
  }

  /** Forgets failures so that the next {@link PageLoader.want} requests them again. */
  retry(): void {
    this.#failed.clear();
  }

  /**
   * Call when the rows of a page change. Aborts its request, if one is in flight, and
   * never delivers it; the next {@link PageLoader.want} requests it again. A page that
   * has failed stays failed until {@link PageLoader.retry}.
   */
  supersede(offset: number): void {
    const controller = this.#inFlight.get(offset);
    this.#inFlight.delete(offset);
    controller?.abort();
  }

  /** Whether the last request for `offset` failed and has not been forgotten. */
  failedAt(offset: number): boolean {
    return this.#failed.has(offset);
  }

  async #load(offset: number): Promise<void> {
    const { source, pageSize } = this.#options;
    const controller = new AbortController();
    this.#inFlight.set(offset, controller);
    let page: Page;
    try {
      page = await source.load({ offset, limit: pageSize, signal: controller.signal });
    } catch (error) {
      if (this.#inFlight.get(offset) !== controller) return;
      this.#inFlight.delete(offset);
      this.#failed.add(offset);
      this.#options.onError(offset, error);
      return;
    }
    if (this.#inFlight.get(offset) !== controller) return;
    this.#inFlight.delete(offset);
    this.#options.onPage(offset, page);
  }
}

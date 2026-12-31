interface Entry {
  html: string;
  stale: boolean;
  /** For the stream support planned next; nothing sets it yet. */
  dirty: boolean;
}

/** Server HTML by row key, bounded to the most recently used rows. */
export class RowCache {
  /** Most rows to hold; applies from the next {@link RowCache.set}. */
  limit: number;
  // Insertion order is use order: the first entry is the least recently used.
  readonly #entries = new Map<string, Entry>();

  /** @param limit - Most rows to hold; least recently used rows go first. */
  constructor(limit = 320) {
    this.limit = limit;
  }

  /** The HTML of a row, fresh or stale. Counts as use. */
  get(key: string): string | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.html;
  }

  /** Number of rows held. */
  get size(): number {
    return this.#entries.size;
  }

  /** The keys of the rows held. Does not count as use. */
  keys(): IterableIterator<string> {
    return this.#entries.keys();
  }

  /** Stores a row's HTML as not dirty, and as fresh unless it is said to be `stale`. */
  set(key: string, html: string, stale = false): void {
    this.#entries.delete(key);
    this.#entries.set(key, { html, stale, dirty: false });
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.limit) break;
      this.#entries.delete(oldest);
    }
  }

  /** False when the row is absent or stale. */
  isFresh(key: string): boolean {
    return this.#entries.get(key)?.stale === false;
  }

  /** Keeps all HTML for display, but everything needs refetching. */
  markAllStale(): void {
    for (const entry of this.#entries.values()) entry.stale = true;
  }

  /** Records that the DOM of a mounted row no longer matches its HTML. */
  // For the stream support planned next; no caller yet.
  markDirty(key: string): void {
    const entry = this.#entries.get(key);
    if (entry) entry.dirty = true;
  }

  /** Call when a row leaves the DOM. Drops its HTML if it was dirty. */
  // For the stream support planned next; does nothing until `markDirty` has a caller.
  evicted(key: string): void {
    if (this.#entries.get(key)?.dirty) this.#entries.delete(key);
  }

  /** Forgets a row. */
  drop(key: string): void {
    this.#entries.delete(key);
  }

  /** Forgets every row that `keep` rejects. */
  dropAllExcept(keep: (key: string) => boolean): void {
    for (const key of this.#entries.keys()) {
      if (!keep(key)) this.#entries.delete(key);
    }
  }

  /** Forgets every row. */
  clear(): void {
    this.#entries.clear();
  }
}

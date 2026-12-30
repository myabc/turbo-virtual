import type { KeyList } from "./key-list.ts";
import type { PendingFocus, PinnedRows } from "./pinned-rows.ts";
import type { Place } from "./place.ts";
import type { ReaderPosition } from "./reader-position.ts";
import { parseRow } from "./renderer.ts";
import type { RowPages } from "./row-pages.ts";

/** The parts of the element that a refresh changes. */
export interface RefreshOptions {
  pages: RowPages;
  pins: PinnedRows;
  position: ReaderPosition;
  /** Aborted when the element stops. */
  signal: AbortSignal;
}

/** Takes the list from the server's old rows to its new ones, with the reader left in place. */
export class Refresh {
  readonly #options: RefreshOptions;
  /** How the reader had it before anything changed. Null when no refresh is under way. */
  #before: { place: Place | null; focus: PendingFocus | null } | null = null;
  #rows: readonly string[] = [];

  constructor(options: RefreshOptions) {
    this.#options = options;
  }

  /** Whether one has begun and not been applied. */
  get isUnderWay(): boolean {
    return this.#before !== null;
  }

  /** Notes where the reader is. Only the first call in a refresh counts. */
  begin(): void {
    if (this.#before) return;
    const { pins, position } = this.#options;
    this.#before = {
      place: position.current,
      // Hiding the list takes focus away in any case.
      focus: position.isHidden ? null : pins.capture(),
    };
  }

  /** The rows received and not yet applied. */
  get rows(): readonly string[] {
    return this.#rows;
  }

  /** Takes the HTML of the rows the server sent along. */
  receive(rows: readonly string[]): void {
    this.#rows = rows;
  }

  /** Ends the refresh without applying it. */
  abandon(): void {
    this.#before = null;
    this.#rows = [];
  }

  /** Takes over the new keys, their version and the rows. The caller renders afterwards. */
  apply(keys: KeyList, previous: KeyList, version: string): void {
    const { pages, pins, position, signal } = this.#options;
    const { place = null, focus = null } = this.#before ?? {};
    const rows = this.#rows.map((html) => ({ key: parseRow(html)?.id ?? "", html }));
    pages.refreshed(keys, version, rows);
    this.abandon();
    // This gives up requests, and the application's source can then take the list out.
    if (signal.aborted) return;

    const placeKey = place && keys.survivor(place.key, previous);
    position.restore(place && placeKey !== null ? { key: placeKey, offset: place.offset } : null);

    const focusKey = focus && keys.survivor(focus.key, previous);
    pins.carry(focus && focusKey !== null ? { key: focusKey, record: focus.record } : null);
  }
}

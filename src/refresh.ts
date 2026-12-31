import type { KeyList } from "./key-list.ts";
import type { PendingFocus, PinnedRows } from "./pinned-rows.ts";
import type { Place } from "./place.ts";
import type { ReaderPosition } from "./reader-position.ts";
import { parseRow } from "./renderer.ts";
import type { RowPages } from "./row-pages.ts";
import type { RowWindow } from "./row-window.ts";
import type { StaleList } from "./stale-list.ts";

/** The parts of the element that a refresh changes. */
export interface RefreshOptions {
  window: RowWindow;
  pages: RowPages;
  pins: PinnedRows;
  position: ReaderPosition;
  staleList: StaleList;
  /** Called when the new keys count, before the list takes its new height. */
  onTakenOver: () => void;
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

  /**
   * Takes over the new keys, their version and the rows, and scrolls to about where the
   * reader was. Does nothing when no refresh has begun. The caller renders afterwards.
   */
  apply(keys: KeyList, version: string): void {
    if (!this.#before) return;
    const { place, focus } = this.#before;
    const { window, pages, pins, position, staleList, onTakenOver, signal } = this.#options;
    window.changeKeys(
      () => {
        // Catching up loads rows, and the application's source can then take the list out.
        if (signal.aborted) {
          this.abandon();
          return false;
        }
        const previous = pages.keys;
        const reordered =
          previous.size !== keys.size || previous.keys.some((key, index) => key !== keys.at(index));
        const rows = this.#rows.map((html) => ({ key: parseRow(html)?.id ?? "", html }));
        pages.refreshed(keys, version, rows);
        this.abandon();
        // So it can when this gives up requests for them.
        if (signal.aborted) return reordered;

        const placeKey = place && keys.survivor(place.key, previous);
        position.restore(
          place && placeKey !== null ? { key: placeKey, offset: place.offset } : null,
        );

        const focusKey = focus && keys.survivor(focus.key, previous);
        pins.carry(focus && focusKey !== null ? { key: focusKey, record: focus.record } : null);

        staleList.refreshed();
        onTakenOver();
        return reordered;
      },
      () => position.approach(),
    );
  }
}

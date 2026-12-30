import type { StaleDetail } from "./events.ts";
import type { RefreshRequest } from "./turbo-adapter.ts";

/** Ms after which nobody should wait for a refresh any longer. */
const PATIENCE = 10_000;

/** What {@link StaleList} needs to know, and whom it tells. */
export interface StaleListOptions {
  /** Whether the list is still out of date. */
  isStale(): boolean;
  /** Called when a refresh is no longer to be waited for. */
  onGivenUp(): void;
  /**
   * Tells the application. False when nothing is to follow: it cancels that, or takes the
   * list away.
   */
  report(detail: StaleDetail): boolean;
  /**
   * Whether the list is to refresh itself. Asked each time, as it can change. Call
   * {@link StaleList.recoverChanged} when it does.
   */
  recovers(): boolean;
  /**
   * Calls `idle` from now on whenever a refresh would no longer get in Turbo's way. So not
   * while one that was asked for here is under way.
   */
  onIdle(idle: () => void): void;
  /** Asks for a refresh. */
  requestRefresh(): RefreshRequest;
}

/**
 * Says that a list is out of date, and has it refreshed if it is to refresh itself: once,
 * and not before Turbo is idle. A refresh that something cancels does not count, unlike
 * one that fails or does not help.
 */
export class StaleList {
  readonly #options: StaleListOptions;
  /**
   * `undecided` while listeners can cancel it, `owed` while Turbo is too busy for it, and
   * the signal of its request from then until it is over.
   */
  #refresh: "none" | "undecided" | "owed" | AbortSignal = "none";

  /** Whether the refresh takes so long that it may never come. */
  #isOverdue = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #isFollowingTurbo = false;

  constructor(options: StaleListOptions) {
    this.#options = options;
    this.recoverChanged();
  }

  /** Whether a refresh is to come soon for the list being out of date. */
  get isBeingRefreshed(): boolean {
    return this.#refresh !== "none" && !this.#isOverdue;
  }

  /**
   * Call when `recover` changes. What Turbo is doing can only be told by following it from
   * before, so that starts here and not when the list goes stale.
   */
  recoverChanged(): void {
    if (!this.#options.recovers() || this.#isFollowingTurbo) return;
    this.#isFollowingTurbo = true;
    this.#options.onIdle(() => this.#turboIdle());
  }

  /** Call when the list is found out of date. */
  found(detail: StaleDetail): void {
    this.#refresh = "undecided";
    this.#isOverdue = false;
    clearTimeout(this.#timer);
    if (!this.#options.report(detail) || !this.#options.recovers()) {
      this.#refresh = "none";
      return;
    }
    this.#timer = setTimeout(() => {
      this.#isOverdue = true;
      this.#options.onGivenUp();
    }, PATIENCE);
    this.#request();
  }

  /** Call when a refresh has been applied, whoever asked for it. */
  refreshed(): void {
    if (this.#isRequested && !(this.#options.isStale() && this.#isCanceled)) this.#refresh = "none";
  }

  get #isRequested(): boolean {
    return this.#refresh instanceof AbortSignal;
  }

  get #isCanceled(): boolean {
    return this.#refresh instanceof AbortSignal && this.#refresh.aborted;
  }

  #turboIdle(): void {
    if (this.#refresh === "none") return;
    const isWanted = this.#options.recovers() && this.#options.isStale();
    if (isWanted && (this.#refresh === "owed" || this.#isCanceled)) this.#request();
    else this.#refresh = "none";
    // A reveal may be waiting for a refresh that has not helped.
    if (this.#refresh === "none") this.#options.onGivenUp();
  }

  #request(): void {
    const outcome = this.#options.requestRefresh();
    if (outcome === "impossible") this.#refresh = "none";
    else this.#refresh = outcome === "busy" ? "owed" : outcome;
  }
}

import type { StaleDetail } from "./events.ts";
import type { RefreshRequest } from "./turbo-adapter.ts";

/** Ms after which nobody should wait for a refresh any longer. */
const PATIENCE = 10_000;

/** What {@link StaleList} needs to know, and whom it tells. */
export interface StaleListOptions {
  /** Whether the list is still out of date. */
  isStale(): boolean;
  /**
   * Whether a refresh has arrived and is not yet taken over or given up: rows are still
   * being found in what it brought.
   */
  isReconciling(): boolean;
  /**
   * Called when a refresh is no longer to be waited for.
   *
   * @param isOverdue - Whether for the time that it has taken, and not for having come
   * to nothing: whatever else is under way for the list then takes too long as well.
   */
  onGivenUp(isOverdue: boolean): void;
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
  /** Aborts when the run ends that the list is of. Nothing is given up after that. */
  signal: AbortSignal;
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
  /** Whether Turbo was idle while the refresh that was asked for was not yet taken over. */
  #isIdle = false;

  constructor(options: StaleListOptions) {
    this.#options = options;
    options.signal.addEventListener("abort", () => clearTimeout(this.#timer));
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
    this.#isIdle = false;
    clearTimeout(this.#timer);
    if (!this.#options.report(detail) || !this.#options.recovers()) {
      this.#refresh = "none";
      return;
    }
    this.#timer = setTimeout(() => {
      this.#isOverdue = true;
      this.#options.onGivenUp(true);
    }, PATIENCE);
    this.#request();
  }

  /**
   * Call when a refresh has been applied, whoever asked for it. Its time goes on: the list
   * can still be stale, with what showed that asked again, which has no other deadline.
   */
  refreshed(): void {
    if (this.#isRequested && !(this.#options.isStale() && this.#isCanceled)) this.#refresh = "none";
  }

  get #isRequested(): boolean {
    return this.#refresh instanceof AbortSignal;
  }

  get #isCanceled(): boolean {
    return this.#refresh instanceof AbortSignal && this.#refresh.aborted;
  }

  /**
   * Call when a refresh that had arrived has come to nothing: it could not be, or what it
   * needed could not be found. Whoever waits for it is told, once Turbo is idle.
   */
  abandoned(): void {
    if (!this.#isIdle) return;
    this.#isIdle = false;
    this.#turboIdle();
  }

  #turboIdle(): void {
    if (this.#refresh === "none") return;
    // What Turbo brought is still being worked out: that is waited for as well.
    if (this.#isRequested && !this.#isCanceled && this.#options.isReconciling()) {
      this.#isIdle = true;
      return;
    }
    const isWanted = this.#options.recovers() && this.#options.isStale();
    if (isWanted && (this.#refresh === "owed" || this.#isCanceled)) this.#request();
    else this.#refresh = "none";
    if (this.#refresh !== "none") return;
    // Nothing is waited for any longer, so nothing is given up later either.
    clearTimeout(this.#timer);
    // A reveal may be waiting for a refresh that has not helped.
    this.#options.onGivenUp(false);
  }

  #request(): void {
    const outcome = this.#options.requestRefresh();
    if (outcome !== "impossible") {
      this.#refresh = outcome === "busy" ? "owed" : outcome;
      return;
    }
    this.#refresh = "none";
    // None is waited for, so none is given up later either.
    clearTimeout(this.#timer);
  }
}

import type {
  FetchResponse,
  FrameElement,
  TurboBeforeFetchResponseEvent,
  TurboGlobalEventHandlersEventMap,
} from "@hotwired/turbo";
import { pageTurbo } from "./page-turbo.ts";

/**
 * Ms that something may take when no event is sure to follow. Too short a time can cut a
 * slow visit off; without any, a stale list would wait for the reader's next visit.
 */
const PATIENCE = 10_000;

/**
 * The same for a page that the browser loads in place of Turbo. A refresh before it is
 * there can fail in WebKit, and Turbo would then load the old page again.
 */
const LOAD_PATIENCE = 60_000;

/**
 * What Turbo is busy with, as its public events tell. A request that is canceled ends
 * without an event, but its signal says so.
 */
class TurboActivity {
  /**
   * The page visit under way, with the signal of its request if it makes one, and whether
   * Turbo has left it to the browser.
   */
  #visit: { signal: AbortSignal | null; isReload?: boolean } | null = null;
  /** Of the request that the next `turbo:visit` is about. */
  #visitSignal: AbortSignal | null = null;
  /**
   * The requests yet to be answered, with what they are for. Turbo dispatches the events of
   * an element that has left the page on `<html>`, like those of a page visit.
   */
  readonly #requests = new Map<AbortSignal, EventTarget | null>();
  /** The requests of the form submissions under way. */
  readonly #submissions = new Set<AbortSignal>();
  /** HTML that forms have been answered with and that is yet to be rendered. */
  readonly #answers = new Set<Response>();
  /** The submission that the reader has been asked to confirm. */
  #unconfirmed: SubmitEvent | null = null;
  /** The request under way for each frame that is loading. */
  readonly #frames = new Map<EventTarget, AbortSignal>();
  readonly #responses = new WeakMap<FetchResponse, TurboBeforeFetchResponseEvent>();
  readonly #listeners = new Set<() => void>();

  constructor() {
    on("turbo:before-fetch-request", ({ target, detail }) => {
      const signal = signalOf(detail);
      this.#requested(signal, target, detail);
      if (target instanceof HTMLFormElement) this.#submitting(target, signal);
      else if (isFrame(target)) this.#frameLoading(target, signal);
      else if (target === document.documentElement) {
        this.#visitSignal = signal;
        // The `turbo:visit` of a visit comes before any microtask, so this is of an element.
        afterDispatch(() => {
          if (this.#visitSignal === signal) this.#visitSignal = null;
        });
      }
    });
    on("turbo:before-fetch-response", (event) => {
      const { target, detail } = event;
      this.#responses.set(detail.fetchResponse, event);
      const isOnRoot = target === document.documentElement;
      const own = isOnRoot ? this.#requestOfVisit() : null;
      if (isOnRoot && !own) {
        // It may be all that is heard of the visit, but a refresh now could cancel it.
        if (this.#visit?.signal) endLater(this.#visitEnd(), LOAD_PATIENCE);
        return;
      }
      this.#answeredFor(isOnRoot ? own : this.#requestFor(target));
      const end = isOnRoot ? this.#visitEnd() : this.#frameEnd(target);
      // Turbo stops without an event when the body breaks off, or rendering it fails.
      // oxlint-disable-next-line promise/always-return -- nothing waits for this promise
      detail.fetchResponse.responseHTML.then(() => {
        // Turbo leaves anything else to the browser; see `turbo:reload`.
        if (detail.fetchResponse.isHTML) endLater(end);
      }, end);
      // Such as a stream, which Turbo renders without ending the visit.
      afterDispatch(() => event.defaultPrevented && end());
    });
    on("turbo:fetch-request-error", (event) => {
      const signal = signalOf(event.detail.request);
      this.#answeredFor(signal);
      this.#frameEnd(event.target)();
      if (signal !== this.#visit?.signal) return;
      const end = this.#visitEnd();
      // Or else Turbo has the browser load the page.
      afterDispatch(() => event.defaultPrevented && end());
    });
    // The page is about to go, unless what the browser loads is a download.
    on("turbo:reload", () => {
      this.#visit = { signal: null, isReload: true };
      endLater(this.#visitEnd(), LOAD_PATIENCE);
    });
    on("turbo:frame-missing", ({ target, detail }) => {
      this.#frameEnd(target)();
      this.#answerRendered(detail.response);
    });
    on("turbo:frame-render", ({ detail }) => this.#answerRendered(detail.fetchResponse.response));
    on("turbo:render", () => this.#answersDropped());

    on("turbo:before-visit", (event) => {
      afterDispatch(() => event.defaultPrevented && this.#answersDropped());
    });
    on("turbo:visit", () => {
      const signal = this.#visitSignal;
      this.#visit = { signal };
      this.#visitSignal = null;
      // It takes the place of whatever the page was doing.
      this.#answers.clear();
      this.#unconfirmed = null;
      if (signal) signal.addEventListener("abort", this.#visitEnd());
      // It has its response, and nothing tells when it is canceled.
      else endLater(this.#visitEnd());
    });
    on("turbo:load", () => {
      // Turbo says so too of a page with other assets, which the browser has yet to load.
      if (!this.#visit?.isReload) this.#visitEnd()();
    });

    // For a form that was gone before its request, as after a confirmation.
    on("turbo:submit-start", ({ detail: { formSubmission } }) => {
      const signal = signalOf(formSubmission.fetchRequest);
      if (!signal.aborted) this.#submitting(formSubmission.formElement, signal);
    });
    on("turbo:submit-end", ({ detail }) => {
      const { success, fetchResponse, formSubmission } = detail;
      const signal = signalOf(formSubmission.fetchRequest);
      this.#answeredFor(signal);
      // Not one that was canceled, which has ended already.
      if (!this.#submissions.delete(signal)) return;
      // Turbo gives no `success` for a response that it rejects.
      const isRendered =
        success !== undefined &&
        fetchResponse?.isHTML &&
        !this.#responses.get(fetchResponse)?.defaultPrevented;
      if (isRendered) this.#answered(fetchResponse);
      this.#changed();
    });

    // Turbo has no event for a form that waits for a confirmation, which a visit would
    // cancel. It keeps those it takes from the window.
    window.addEventListener("submit", (event) => this.#submitted(event), { capture: true });
    window.addEventListener("submit", (event) => this.#confirmed(event));

    // Turbo may have been stopped halfway when the browser put the page away.
    window.addEventListener("pageshow", ({ persisted }) => {
      if (!persisted) return;
      this.#visit = null;
      this.#submissions.clear();
      this.#answers.clear();
      this.#unconfirmed = null;
      this.#frames.clear();
      this.#requests.clear();
      this.#changed();
    });
  }

  /** Whether a new visit would cancel something, or take the page from under it. */
  get isPageBusy(): boolean {
    return this.#visit !== null || this.#unconfirmed !== null || this.#isSubmitting;
  }

  /** Whether `frame` is loading, or a form is being submitted whose answer may be for it. */
  isFrameBusy(frame: Element): boolean {
    return this.#frames.has(frame) || this.#isSubmitting;
  }

  /** Aborted when the page visit under way is canceled. Null without a visit that has a request. */
  get visitSignal(): AbortSignal | null {
    return this.#visit?.signal ?? null;
  }

  /** Aborted when what `frame` is loading is canceled. Null when it is not loading. */
  frameSignal(frame: Element): AbortSignal | null {
    return this.#frames.get(frame) ?? null;
  }

  /** Calls `listener` whenever something has ended, though something else may be under way. */
  onChange(listener: () => void, signal: AbortSignal): void {
    this.#listeners.add(listener);
    signal.addEventListener("abort", () => this.#listeners.delete(listener));
  }

  get #isSubmitting(): boolean {
    return this.#submissions.size > 0 || this.#answers.size > 0;
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Answers a function that ends the visit under way now, and no later one. */
  #visitEnd(): () => void {
    const visit = this.#visit;
    return () => {
      if (!visit || this.#visit !== visit) return;
      this.#visit = null;
      this.#changed();
    };
  }

  #requested(signal: AbortSignal, target: EventTarget | null, detail: object): void {
    this.#requests.set(signal, target);
    const end = () => this.#answeredFor(signal);
    // Nothing tells of the answer to a link that is gone. A form has `turbo:submit-end`.
    if (!(target instanceof HTMLFormElement)) endLater(end, LOAD_PATIENCE);
    afterDispatch(() => {
      // Turbo passes on an answer that it has prefetched even when the request is canceled.
      if (!("fetchRequest" in detail)) signal.addEventListener("abort", end);
    });
  }

  #answeredFor(signal: AbortSignal | null | undefined): void {
    if (signal) this.#requests.delete(signal);
  }

  #requestFor(target: EventTarget | null): AbortSignal | undefined {
    for (const [signal, other] of this.#requests) if (other === target) return signal;
    return undefined;
  }

  /**
   * The visit's request, when a response on `<html>` can only be the visit's, as Turbo does
   * not say whose it is. Else null.
   */
  #requestOfVisit(): AbortSignal | null {
    const own = this.#visit?.signal;
    if (!own || !this.#requests.has(own)) return null;
    for (const [signal, target] of this.#requests) {
      const isOnRoot =
        target === document.documentElement || !(target instanceof Node && target.isConnected);
      if (signal !== own && isOnRoot) return null;
    }
    return own;
  }

  #submitted(event: SubmitEvent): void {
    const { submitter, target } = event;
    const asks = [submitter, target as Element].some((element) =>
      element?.hasAttribute("data-turbo-confirm"),
    );
    this.#unconfirmed = asks ? event : null;
    this.#changed();
    // The browser's own dialog has been answered by then. Of another one, nothing tells
    // that the reader has declined; that is only known once something else happens.
    if (asks) {
      setTimeout(() => {
        if (typeof confirmMethod() !== "function") this.#confirmed(event);
      });
    }
  }

  /** Call when a submission no longer waits for the reader. */
  #confirmed(event: SubmitEvent): void {
    if (this.#unconfirmed !== event) return;
    this.#unconfirmed = null;
    this.#changed();
  }

  #submitting(form: HTMLFormElement, signal: AbortSignal): void {
    this.#submissions.add(signal);
    if (this.#unconfirmed?.target === form) this.#unconfirmed = null;
    signal.addEventListener("abort", () => {
      if (this.#submissions.delete(signal)) this.#changed();
    });
  }

  #answered(response: FetchResponse): void {
    this.#answers.add(response.response);
    const rendered = () => this.#answerRendered(response.response);
    // Turbo ignores an empty answer, and gives up on one that breaks off.
    response.responseHTML.then((html) => (html ? endLater(rendered) : rendered()), rendered);
  }

  #answerRendered(answer: Response): void {
    if (this.#answers.delete(answer)) this.#changed();
  }

  /** The page itself has been rendered, or will not be; that does not say for which answer. */
  #answersDropped(): void {
    this.#answers.clear();
    this.#changed();
  }

  #frameLoading(frame: FrameElement, signal: AbortSignal): void {
    this.#frames.set(frame, signal);
    const end = this.#frameEnd(frame);
    signal.addEventListener("abort", end);
    // Turbo sets this promise once the request is under way, and resolves it when the
    // response has been rendered, but never when that lacks the frame.
    afterDispatch(() => void frame.loaded.then(end));
  }

  /** Answers a function that ends what `frame` is loading now, and nothing later. */
  #frameEnd(frame: EventTarget | null): () => void {
    const signal = frame && this.#frames.get(frame);
    return () => {
      if (!frame || !signal || this.#frames.get(frame) !== signal) return;
      this.#frames.delete(frame);
      this.#changed();
    };
  }
}

/** Of each request by its options, which stay the same object. */
const signals = new WeakMap<object, AbortSignal>();

/**
 * The signal that Turbo gave a request, which also identifies it. The application can put
 * another in its place while `turbo:before-fetch-request` is dispatched, so the first is
 * remembered. Turbo gives every request one, though its types leave that open.
 */
/**
 * Listens on the way down, before the application can stop an event. Typed by name, as
 * the DOM's own type takes any string, and so a misspelled event.
 */
function on<Type extends keyof TurboGlobalEventHandlersEventMap>(
  type: Type,
  listener: (event: TurboGlobalEventHandlersEventMap[Type]) => void,
): void {
  document.addEventListener(type, listener, { capture: true });
}

function signalOf({ fetchOptions }: { fetchOptions: Pick<RequestInit, "signal"> }): AbortSignal {
  const signal = signals.get(fetchOptions) ?? fetchOptions.signal!;
  signals.set(fetchOptions, signal);
  return signal;
}

/** Runs `action` when all listeners have seen the event that is being dispatched. */
function afterDispatch(action: () => void): void {
  // Turbo dispatches from a script, which microtasks wait for.
  queueMicrotask(action);
}

/** Runs `end` in case nothing else does. */
function endLater(end: () => void, patience = PATIENCE): void {
  setTimeout(end, patience);
}

function isFrame(target: EventTarget | null): target is FrameElement {
  return target instanceof Element && target.localName === "turbo-frame";
}

/** The application's own way of asking for confirmation, when it has set one. */
function confirmMethod(): unknown {
  return pageTurbo()?.config.forms.confirm;
}

let activity: TurboActivity | undefined;

/**
 * What Turbo is busy with. Follows Turbo from the first call on, and until the page goes:
 * a visit or a submission that is under way by then is not known.
 */
export const turboActivity = (): TurboActivity => (activity ??= new TurboActivity());

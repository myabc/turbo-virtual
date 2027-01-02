import { describe, expect, test, vi } from "vitest";
import { PageLoader, type Page, type PageRequest } from "./page-loader.ts";

interface Request extends PageRequest {
  resolve(page: Page): void;
  reject(error: unknown): void;
}

function setup() {
  const requests: Request[] = [];
  const onPage = vi.fn();
  const onError = vi.fn();
  const loader = new PageLoader({
    source: {
      load: (asked) =>
        new Promise<Page>((resolve, reject) => {
          requests.push({ ...asked, resolve, reject });
        }),
    },
    pageSize: 32,
    onPage,
    onError,
  });
  const request = (index: number): Request => {
    const found = requests[index];
    if (!found) throw new Error(`no request ${index}`);
    return found;
  };
  return { loader, requests, request, onPage, onError };
}

const page = (key: string): Page => ({
  rows: [{ key, html: `<li id="${key}"></li>` }],
  count: 4,
  offset: 0,
  version: "1",
});

// Lets the loader's continuations run after a request settles.
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("PageLoader", () => {
  test("requests each wanted page once", () => {
    const { loader, requests } = setup();
    loader.want([0, 32]);
    loader.want([0, 32]);
    expect(requests.map((r) => [r.offset, r.limit])).toEqual([
      [0, 32],
      [32, 32],
    ]);
    expect(loader.pending).toBe(2);
  });

  test("aborts pages no longer wanted", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0]);
    loader.want([32]);
    expect(request(0).signal.aborted).toBe(true);
    expect(request(1).signal.aborted).toBe(false);
    expect(loader.pending).toBe(1);
    request(0).resolve(page("a"));
    await settled();
    expect(onPage).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  test("an aborted request's rejection is not an error", async () => {
    const { loader, request, onError } = setup();
    loader.want([0]);
    loader.want([]);
    request(0).reject(new DOMException("Aborted", "AbortError"));
    await settled();
    expect(onError).not.toHaveBeenCalled();
    expect(loader.failedAt(0)).toBe(false);
  });

  test("delivers a page to onPage", async () => {
    const { loader, request, onPage } = setup();
    loader.want([0]);
    const delivered = page("a");
    request(0).resolve(delivered);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, delivered, new Set());
    expect(loader.pending).toBe(0);
  });

  test("a reset() from within a request ends the round", () => {
    const requests: PageRequest[] = [];
    const loader = new PageLoader({
      source: {
        load: (asked) => {
          requests.push(asked);
          if (requests.length === 1) loader.reset();
          return new Promise<Page>(() => {});
        },
      },
      pageSize: 32,
      onPage: vi.fn(),
      onError: vi.fn(),
    });
    loader.want([0, 32]);
    expect(requests.map((r) => [r.offset, r.signal.aborted])).toEqual([[0, true]]);
    expect(loader.pending).toBe(0);
    loader.want([0, 32]);
    expect(requests.map((r) => r.offset)).toEqual([0, 0, 32]);
  });

  test("reset() keeps requests started by an abort listener", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0, 32]);
    request(0).signal.addEventListener("abort", () => loader.want([32]));

    loader.reset();

    expect(request(0).signal.aborted).toBe(true);
    expect(request(1).signal.aborted).toBe(true);
    expect(loader.pending).toBe(1);
    expect(request(2).signal.aborted).toBe(false);
    const current = page("new");
    request(1).reject(new Error("late"));
    request(2).resolve(current);
    await settled();
    expect(onError).not.toHaveBeenCalled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(32, current, new Set());
  });

  test("a reset() in an abort listener ends the old round of cancellations", () => {
    const { loader, request } = setup();
    loader.want([0, 32]);
    request(0).signal.addEventListener("abort", () => {
      loader.reset();
      loader.want([64]);
    });

    loader.want([96]);

    expect(request(1).signal.aborted).toBe(true);
    expect(request(2).offset).toBe(64);
    expect(request(2).signal.aborted).toBe(false);
    expect(loader.pending).toBe(1);
  });

  test("an abort listener can request a previously failed offset during reset()", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0, 32]);
    const error = new Error("boom");
    request(0).reject(error);
    await settled();
    expect(loader.failedAt(0)).toBe(true);
    request(1).signal.addEventListener("abort", () => loader.want([0]));

    loader.reset();

    expect(loader.failedAt(0)).toBe(false);
    expect(loader.pending).toBe(1);
    const current = page("retried");
    request(2).resolve(current);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, current, new Set());
    expect(onError).toHaveBeenCalledExactlyOnceWith(0, error);
  });

  test("a nested reset() aborts requests started by an earlier abort listener", async () => {
    const { loader, requests, request, onPage } = setup();
    loader.want([0, 32]);
    request(0).signal.addEventListener("abort", () => loader.want([0]));
    request(1).signal.addEventListener("abort", () => {
      loader.reset();
      loader.want([32]);
    });

    loader.reset();

    expect(requests.map(({ offset, signal }) => [offset, signal.aborted])).toEqual([
      [0, true],
      [32, true],
      [0, true],
      [32, false],
    ]);
    expect(loader.pending).toBe(1);
    const current = page("current");
    request(2).resolve(page("stale"));
    request(3).resolve(current);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(32, current, new Set());
    expect(loader.pending).toBe(0);
  });

  test("a response from before reset() is discarded", async () => {
    const { loader, request, onPage } = setup();
    loader.want([0]);
    loader.reset();
    expect(request(0).signal.aborted).toBe(true);
    loader.want([0]);
    request(0).resolve(page("old"));
    await settled();
    expect(onPage).not.toHaveBeenCalled();
    expect(loader.pending).toBe(1);
    const current = page("new");
    request(1).resolve(current);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, current, new Set());
  });

  test("a superseded request is discarded and requested again", async () => {
    const { loader, requests, request, onPage, onError } = setup();
    loader.want([0]);
    loader.supersede(0);
    expect(request(0).signal.aborted).toBe(true);
    loader.want([0]);
    expect(requests).toHaveLength(2);
    request(0).resolve(page("old"));
    await settled();
    expect(onPage).not.toHaveBeenCalled();
    expect(loader.pending).toBe(1);
    const current = page("new");
    request(1).resolve(current);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, current, new Set());

    loader.want([32]);
    loader.supersede(32);
    request(2).reject(new Error("late"));
    await settled();
    expect(onError).not.toHaveBeenCalled();
    expect(loader.failedAt(32)).toBe(false);
  });

  test("a detached request is given up without being aborted, and is not delivered", async () => {
    const { loader, requests, request, onPage } = setup();
    loader.want([0]);
    const controller = loader.detach(0);
    // For the caller to abort, once whoever listens can be let back in.
    expect(request(0).signal.aborted).toBe(false);
    expect(loader.pending).toBe(0);
    controller!.abort();
    expect(request(0).signal.aborted).toBe(true);
    request(0).resolve(page("old"));
    await settled();
    expect(onPage).not.toHaveBeenCalled();
    loader.want([0]);
    expect(requests).toHaveLength(2);
    expect(loader.detach(32)).toBeNull();
  });

  test("a failure that is forgotten for one offset is requested again, and no other", async () => {
    const { loader, requests, request } = setup();
    loader.want([0, 32]);
    request(0).reject(new Error("no page"));
    request(1).reject(new Error("no page"));
    await settled();
    loader.forget(32);
    expect(loader.failedAt(32)).toBe(false);
    expect(loader.failedAt(0)).toBe(true);
    loader.want([0, 32]);
    expect(requests).toHaveLength(3);
    expect(request(2).offset).toBe(32);
  });

  test("an old rejection does not disturb its replacement in flight", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0]);
    loader.supersede(0);
    loader.want([0]);
    request(0).reject(new Error("late"));
    await settled();
    expect(onError).not.toHaveBeenCalled();
    expect(loader.failedAt(0)).toBe(false);
    expect(loader.pending).toBe(1);
    const current = page("new");
    request(1).resolve(current);
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, current, new Set());
  });

  test("an old response settling after its replacement is discarded", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0]);
    loader.supersede(0);
    loader.want([0]);
    const current = page("new");
    request(1).resolve(current);
    await settled();
    request(0).resolve(page("old"));
    await settled();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(0, current, new Set());
    expect(onError).not.toHaveBeenCalled();
    expect(loader.pending).toBe(0);
  });

  test("superseding an offset that is not in flight does nothing", () => {
    const { loader, request } = setup();
    loader.want([0]);
    loader.supersede(32);
    expect(loader.pending).toBe(1);
    expect(request(0).signal.aborted).toBe(false);
  });

  test("a failure is reported once and not retried until retry()", async () => {
    const { loader, requests, request, onPage, onError } = setup();
    loader.want([0]);
    const error = new Error("boom");
    request(0).reject(error);
    await settled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(0, error);
    expect(onPage).not.toHaveBeenCalled();
    expect(loader.failedAt(0)).toBe(true);
    expect(loader.pending).toBe(0);
    loader.want([0]);
    expect(requests).toHaveLength(1);
    loader.retry();
    expect(loader.failedAt(0)).toBe(false);
    loader.want([0]);
    expect(requests).toHaveLength(2);
  });

  test("reset() forgets failures", async () => {
    const { loader, requests, request } = setup();
    loader.want([0]);
    request(0).reject(new Error("boom"));
    await settled();
    loader.reset();
    expect(loader.failedAt(0)).toBe(false);
    loader.want([0]);
    expect(requests).toHaveLength(2);
  });
});

describe("PageLoader.detachAll", () => {
  test("hands over the requests in flight without aborting them, and delivers none", async () => {
    const { loader, request, onPage, onError } = setup();
    loader.want([0, 32]);
    const detached = loader.detachAll();
    expect(detached).toHaveLength(2);
    expect(loader.pending).toBe(0);
    expect(request(0).signal.aborted).toBe(false);
    expect(request(1).signal.aborted).toBe(false);

    request(0).resolve(page("a"));
    request(1).reject(new Error("late"));
    await settled();
    expect(onPage).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    for (const controller of detached) controller.abort();
    expect(request(0).signal.aborted).toBe(true);
    expect(request(1).signal.aborted).toBe(true);
  });

  test("forgets failures, and leaves requests made afterwards alone", async () => {
    const { loader, requests, request, onPage } = setup();
    loader.want([0]);
    request(0).reject(new Error("down"));
    await settled();
    expect(loader.failedAt(0)).toBe(true);
    loader.want([32]);

    const detached = loader.detachAll();
    expect(loader.failedAt(0)).toBe(false);
    loader.want([0]);
    for (const controller of detached) controller.abort();
    expect(requests).toHaveLength(3);
    expect(request(2).signal.aborted).toBe(false);
    request(2).resolve(page("a"));
    await settled();
    expect(onPage).toHaveBeenCalledTimes(1);
  });

  test("ends a want that is under way, as reset does", () => {
    const { loader, requests } = setup();
    const source = { calls: 0 };
    loader.want([0]);
    requests[0]!.signal.addEventListener("abort", () => {
      source.calls++;
      loader.detachAll();
    });
    loader.want([32, 64]);
    expect(source.calls).toBe(1);
    // The offsets were stated before the loader was emptied, and are wanted no longer.
    expect(requests.map((r) => r.offset)).toEqual([0]);
  });
});

describe("PageLoader.exclude", () => {
  test("tells of the keys excluded while a request was in flight, with its page", async () => {
    const { loader, request, onPage } = setup();
    loader.want([0, 32]);
    loader.exclude("b");
    request(0).resolve(page("a"));
    await settled();
    loader.exclude("c");
    request(1).resolve({ ...page("d"), offset: 32 });
    await settled();
    expect(request(0).signal.aborted).toBe(false);
    expect(onPage.mock.calls.map(([offset, , excluded]) => [offset, [...excluded]])).toEqual([
      [0, ["b"]],
      [32, ["b", "c"]],
    ]);
  });

  test("says nothing of them to a request that is made afterwards, also for the same offset", async () => {
    const { loader, request, onPage } = setup();
    loader.want([0]);
    loader.exclude("a");
    loader.supersede(0);
    loader.want([0]);
    request(0).resolve(page("a"));
    request(1).resolve(page("a"));
    await settled();
    expect(onPage).toHaveBeenCalledTimes(1);
    expect([...onPage.mock.calls[0]![2]]).toEqual([]);
  });
});

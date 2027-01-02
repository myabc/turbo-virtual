import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { StaleDetail } from "./events.ts";
import { StaleList } from "./stale-list.ts";
import type { RefreshRequest } from "./turbo-adapter.ts";

/** Ms for which a refresh is waited for. */
const PATIENCE = 10_000;

/** A list that is stale, and a Turbo that is busy until told otherwise. */
function setup({ recovers = true } = {}) {
  const is = { stale: true, recovering: recovers, reconciling: false };
  let tellIdle = () => {};
  const report = vi.fn<(detail: StaleDetail) => boolean>(() => true);
  const onIdle = vi.fn((idle: () => void) => {
    tellIdle = idle;
  });
  const requestRefresh = vi.fn<() => RefreshRequest>(() => "busy");
  /** For each call of `onGivenUp`, whether the list still counted as being refreshed. */
  const givenUp: boolean[] = [];
  /** For each of those calls, whether it was for the time that the refresh has taken. */
  const overdue: boolean[] = [];
  const run = new AbortController();
  const list = new StaleList({
    isStale: () => is.stale,
    isReconciling: () => is.reconciling,
    onGivenUp: (isOverdue) => {
      givenUp.push(list.isBeingRefreshed);
      overdue.push(isOverdue);
    },
    report,
    recovers: () => is.recovering,
    onIdle,
    requestRefresh,
    signal: run.signal,
  });
  return {
    list,
    /** Ends the run of the element that the list belongs to. */
    end: () => run.abort(),
    is,
    report,
    onIdle,
    requestRefresh,
    givenUp,
    overdue,
    find: () => list.found({ reason: "version" }),
    idle: () => tellIdle(),
    /** Sets or removes `recover`, and says so, as the element does. */
    recover: (on: boolean) => {
      is.recovering = on;
      list.recoverChanged();
    },
    /** Has Turbo start the next refresh it is asked for. */
    start: () => {
      const request = new AbortController();
      requestRefresh.mockReturnValueOnce(request.signal);
      return request;
    },
  };
}

describe("StaleList", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("when Turbo is idle and the refresh is not yet taken over", () => {
    test("idle Turbo still has an outstanding lookup", () => {
      const { list, is, find, idle, start, givenUp, requestRefresh } = setup();
      start();
      find();
      // What Turbo brought waits for rows to be found in it.
      is.reconciling = true;
      idle();
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
      // It comes to nothing: nobody is to wait any longer, and no refresh is asked for again.
      is.reconciling = false;
      list.abandoned();
      expect(givenUp).toEqual([false]);
      expect(list.isBeingRefreshed).toBe(false);
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      idle();
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([false]);
    });

    test("a refresh that is taken over after Turbo is idle ends the wait without giving up", () => {
      const { list, is, find, idle, start, givenUp } = setup();
      start();
      find();
      is.reconciling = true;
      idle();
      is.reconciling = false;
      is.stale = false;
      list.refreshed();
      expect(list.isBeingRefreshed).toBe(false);
      expect(givenUp).toEqual([]);
    });

    test("a refresh that comes to nothing while Turbo is busy is given up when Turbo is idle", () => {
      const { list, is, find, idle, start, givenUp } = setup();
      start();
      find();
      is.reconciling = true;
      is.reconciling = false;
      list.abandoned();
      expect(givenUp).toEqual([]);
      expect(list.isBeingRefreshed).toBe(true);
      idle();
      expect(givenUp).toEqual([false]);
    });

    test("the wait still ends after its time, however long the lookup takes", () => {
      const { list, is, find, idle, start, givenUp } = setup();
      start();
      find();
      is.reconciling = true;
      idle();
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([false]);
      expect(list.isBeingRefreshed).toBe(false);
    });
  });

  describe("when the list is found stale", () => {
    test("only says so without recover", () => {
      const { list, report, requestRefresh, givenUp } = setup({ recovers: false });
      list.found({ reason: "rows" });
      expect(report.mock.calls).toEqual([[{ reason: "rows" }]]);
      expect(requestRefresh).not.toHaveBeenCalled();
      expect(list.isBeingRefreshed).toBe(false);
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([]);
    });

    test("does nothing further when that is canceled", () => {
      const { list, report, requestRefresh, find } = setup();
      report.mockReturnValue(false);
      find();
      expect(requestRefresh).not.toHaveBeenCalled();
      expect(list.isBeingRefreshed).toBe(false);
    });

    test("does nothing further when a listener removes recover", () => {
      const { list, report, requestRefresh, find, recover } = setup();
      report.mockImplementation(() => {
        recover(false);
        return true;
      });
      find();
      expect(requestRefresh).not.toHaveBeenCalled();
      expect(list.isBeingRefreshed).toBe(false);
    });

    test.each([
      ["the first time", false],
      ["after a refresh that took too long", true],
    ])("counts as being refreshed while listeners can cancel it, %s", (_name, isLate) => {
      const { list, report, find } = setup();
      if (isLate) {
        find();
        vi.advanceTimersByTime(PATIENCE);
        // oxlint-disable-next-line vitest/no-conditional-expect -- checks the setup of the late case
        expect(list.isBeingRefreshed).toBe(false);
      }
      report.mockImplementation(() => {
        expect(list.isBeingRefreshed).toBe(true);
        return true;
      });
      find();
      expect(report).toHaveBeenCalledTimes(isLate ? 2 : 1);
      expect(list.isBeingRefreshed).toBe(true);
    });
  });

  describe("follows Turbo", () => {
    test("from the start with recover, and once", () => {
      const { onIdle, recover } = setup();
      expect(onIdle).toHaveBeenCalledTimes(1);
      recover(true);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    test("not before recover is set", () => {
      const { onIdle, recover } = setup({ recovers: false });
      recover(false);
      expect(onIdle).not.toHaveBeenCalled();
      recover(true);
      recover(true);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    test("before a listener that sets recover goes on", () => {
      const { report, onIdle, requestRefresh, find, recover } = setup({ recovers: false });
      report.mockImplementation(() => {
        recover(true);
        expect(onIdle).toHaveBeenCalledTimes(1);
        return true;
      });
      find();
      expect(report).toHaveBeenCalledTimes(1);
      expect(requestRefresh).toHaveBeenCalledTimes(1);
    });

    test("without doing anything while nothing has been found", () => {
      const { requestRefresh, givenUp, idle } = setup();
      idle();
      expect(requestRefresh).not.toHaveBeenCalled();
      expect(givenUp).toEqual([]);
    });
  });

  describe("a refresh", () => {
    test("that is impossible is not waited for", () => {
      const { list, requestRefresh, givenUp, find } = setup();
      requestRefresh.mockReturnValue("impossible");
      find();
      expect(list.isBeingRefreshed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([]);
    });

    test("is over once it has been applied", () => {
      const { list, requestRefresh, givenUp, find, idle, start } = setup();
      start();
      find();
      expect(list.isBeingRefreshed).toBe(true);
      list.refreshed();
      expect(list.isBeingRefreshed).toBe(false);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      expect(givenUp).toEqual([]);
      // The list is still stale: what showed that is asked again, for which there is no
      // other deadline.
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([false]);
    });

    test("that fails is given up, and not asked for again", () => {
      const { list, requestRefresh, givenUp, find, idle, start } = setup();
      start();
      find();
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      expect(list.isBeingRefreshed).toBe(false);
      expect(givenUp).toEqual([false]);
      // Told once: nothing is waited for any longer.
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([false]);
    });
  });

  describe("a refresh that Turbo is too busy for", () => {
    test("is asked for each time Turbo is idle, until it starts", () => {
      const { list, requestRefresh, givenUp, find, idle, start } = setup();
      find();
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(2);
      start();
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(3);
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(3);
      expect(givenUp).toEqual([false]);
    });

    test.each<[string, (list: ReturnType<typeof setup>) => void]>([
      ["recover is gone", ({ recover }) => recover(false)],
      ["the list is no longer stale", ({ is }) => (is.stale = false)],
    ])("is given up when Turbo is idle and %s", (_name, change) => {
      const all = setup();
      const { list, requestRefresh, givenUp, find, idle } = all;
      find();
      change(all);
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      expect(list.isBeingRefreshed).toBe(false);
      expect(givenUp).toEqual([false]);
    });

    test("is given up when it turns out to be impossible", () => {
      const { list, requestRefresh, givenUp, find, idle } = setup();
      find();
      requestRefresh.mockReturnValue("impossible");
      idle();
      expect(list.isBeingRefreshed).toBe(false);
      expect(givenUp).toEqual([false]);
    });

    test.each([
      ["helps", false, 1],
      ["does not help", true, 2],
    ])("is still to come after another that %s", (_name, isStale, requests) => {
      const { list, is, requestRefresh, find, idle } = setup();
      find();
      is.stale = isStale;
      list.refreshed();
      expect(list.isBeingRefreshed).toBe(true);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(requests);
      expect(list.isBeingRefreshed).toBe(isStale);
    });
  });

  describe("a refresh that is canceled", () => {
    test("is asked for again", () => {
      const { list, requestRefresh, givenUp, find, idle, start } = setup();
      const request = start();
      find();
      request.abort();
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(2);
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
    });

    test.each([
      ["not asked for again after another that helps", false, 1],
      ["asked for again after another that does not help", true, 2],
    ])("is %s", (_name, isStale, requests) => {
      const { list, is, requestRefresh, givenUp, find, idle, start } = setup();
      const request = start();
      find();
      request.abort();
      is.stale = isStale;
      list.refreshed();
      expect(list.isBeingRefreshed).toBe(isStale);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(requests);
      expect(givenUp).toEqual([]);
    });
  });

  describe("the 10 seconds", () => {
    test("begin before the refresh is asked for", () => {
      const { requestRefresh, find } = setup();
      requestRefresh.mockImplementation(() => {
        expect(vi.getTimerCount()).toBe(1);
        return "busy";
      });
      find();
      expect(requestRefresh).toHaveBeenCalledTimes(1);
    });

    test("of an earlier refresh are off before listeners hear that the list is stale again", () => {
      const { report, find } = setup();
      find();
      expect(vi.getTimerCount()).toBe(1);
      report.mockImplementation(() => {
        expect(vi.getTimerCount()).toBe(0);
        return true;
      });
      find();
      expect(report).toHaveBeenCalledTimes(2);
    });

    test.each<[string, (list: ReturnType<typeof setup>) => void]>([
      ["is still to be asked for", ({ find }) => find()],
      [
        "is under way",
        ({ start, find }) => {
          start();
          find();
        },
      ],
      [
        "has been applied",
        ({ start, find, list }) => {
          start();
          find();
          list.refreshed();
        },
      ],
    ])("are off once the run has ended, while the refresh %s", (_name, until) => {
      const all = setup();
      until(all);
      expect(vi.getTimerCount()).toBe(1);
      all.end();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(PATIENCE);
      expect(all.givenUp).toEqual([]);
    });

    test("are off when asking for the refresh ends the run", () => {
      const { requestRefresh, givenUp, find, end } = setup();
      requestRefresh.mockImplementation(() => {
        expect(vi.getTimerCount()).toBe(1);
        end();
        return "busy";
      });
      find();
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([]);
    });
  });

  describe("after 10 seconds", () => {
    test("says that the refresh is given up for the time it has taken, and not otherwise", () => {
      const { overdue, find, idle, is } = setup();
      find();
      vi.advanceTimersByTime(PATIENCE);
      expect(overdue).toEqual([true]);
      // One that comes to nothing before that is given up at once, for that.
      find();
      is.stale = false;
      idle();
      expect(overdue).toEqual([true, false]);
    });

    test.each(["owed", "canceled"])("a refresh that is %s is given up, but still made", (state) => {
      const { list, requestRefresh, givenUp, find, idle, start } = setup();
      const request = state === "canceled" ? start() : null;
      find();
      request?.abort();
      vi.advanceTimersByTime(PATIENCE - 1);
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(givenUp).toEqual([false]);
      idle();
      expect(requestRefresh).toHaveBeenCalledTimes(2);
      expect(list.isBeingRefreshed).toBe(false);
      expect(givenUp).toEqual([false]);
    });

    test("a refresh is given up that was asked for again meanwhile", () => {
      const { givenUp, find, idle, start } = setup();
      find();
      vi.advanceTimersByTime(PATIENCE - 1);
      start();
      idle();
      expect(givenUp).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(givenUp).toEqual([false]);
    });

    test("nothing is given up when the list was found stale again meanwhile", () => {
      const { list, givenUp, find } = setup();
      find();
      vi.advanceTimersByTime(PATIENCE - 1);
      find();
      vi.advanceTimersByTime(PATIENCE - 1);
      expect(list.isBeingRefreshed).toBe(true);
      expect(givenUp).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(givenUp).toEqual([false]);
    });

    test("nothing is given up when that was canceled", () => {
      const { report, givenUp, find } = setup();
      find();
      report.mockReturnValue(false);
      find();
      vi.advanceTimersByTime(PATIENCE);
      expect(givenUp).toEqual([]);
    });
  });
});

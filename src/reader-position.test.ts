import { describe, expect, test, vi } from "vitest";
import { ReaderPosition, type ReaderPositionOptions } from "./reader-position.ts";

/** What `readPlace` reads of a row: where it is, and what it is. */
const rowAt = (top: number, height: number, is: { id: string } | { index: number }) => ({
  id: "id" in is ? is.id : "",
  hasAttribute: (name: string) => "index" in is && name === "data-turbo-virtual-placeholder",
  getAttribute: (name: string) =>
    "index" in is && name === "data-index" ? String(is.index) : null,
  getBoundingClientRect: () => ({ top, bottom: top + height }),
});

function setup() {
  const keys = ["a", "b"];
  const children: unknown[] = [];
  const rowWindow = {
    isOpen: true,
    isHidden: false,
    scrollMargin: 0,
    scrollToPlace: vi.fn(() => true),
    scrollToIndex: vi.fn(),
    syncOffset: vi.fn(),
    catchUp: vi.fn(),
    cancelScroll: vi.fn(),
    finishScroll: vi.fn(),
    render: vi.fn(),
  };
  const onRevealEnd = vi.fn();
  /** What the list says of a reveal that cannot come to anything. */
  const hopes = { isHopeless: false, isInDoubt: false };
  const scroller = {
    target: Object.assign(new EventTarget(), { performance }),
    offset: 0,
    top: 0,
    zoom: 1,
    startSeeking: vi.fn(),
    stopSeeking: vi.fn(),
    claim: 0,
    isTakenFrom: vi.fn(() => false),
    isWhereListPutIt: false,
    noteReaderScroll: vi.fn(),
  };
  const stop = new AbortController();
  const reader = new ReaderPosition({
    window: rowWindow as unknown as ReaderPositionOptions["window"],
    scroller: scroller as unknown as ReaderPositionOptions["scroller"],
    list: { children, addEventListener: () => {} } as unknown as HTMLElement,
    opensAtEnd: () => false,
    indexOf: (key) => {
      const index = keys.indexOf(key);
      return index === -1 ? undefined : index;
    },
    isPlaceholder: () => false,
    isLoading: () => true,
    isConfirmed: () => false,
    isUnavailable: () => false,
    isHopeless: () => hopes.isHopeless,
    isInDoubt: () => hopes.isInDoubt,
    focusRow: vi.fn(),
    onRevealEnd,
    signal: stop.signal,
  });
  return { reader, rowWindow, keys, scroller, children, onRevealEnd, hopes, stop };
}

describe("ReaderPosition", () => {
  test("gives up a place whose row was removed without scrolling to it", () => {
    const { reader, rowWindow, keys } = setup();
    reader.restore({ key: "b", offset: 15 });
    keys.pop();

    reader.approach();
    expect(rowWindow.scrollToPlace).not.toHaveBeenCalled();
    expect(rowWindow.syncOffset).not.toHaveBeenCalled();

    reader.afterRender(new Map());
    expect(rowWindow.scrollToPlace).not.toHaveBeenCalled();
    expect(reader.isSeeking).toBe(false);
  });

  test("still approaches and seeks a place whose row is now first", () => {
    const { reader, rowWindow, keys } = setup();
    reader.restore({ key: "b", offset: 15 });
    keys.shift();

    reader.approach();
    expect(rowWindow.scrollToPlace).toHaveBeenCalledWith(0, 15);
    expect(rowWindow.syncOffset).toHaveBeenCalledOnce();
    rowWindow.scrollToPlace.mockClear();

    reader.afterRender(new Map());
    expect(rowWindow.scrollToPlace).toHaveBeenCalledWith(0, 15);
    expect(reader.isSeeking).toBe(true);
  });

  test("settles a reveal when its row is removed before it mounts", async () => {
    const { reader, rowWindow, keys } = setup();
    const revealed = reader.reveal("b", { align: "center" });

    reader.afterRender(new Map());
    expect(rowWindow.scrollToIndex).toHaveBeenCalledWith(1, "center");
    rowWindow.scrollToIndex.mockClear();

    keys.pop();
    reader.afterRender(new Map());
    expect(rowWindow.scrollToIndex).not.toHaveBeenCalled();
    expect(reader.isSeeking).toBe(false);
    await expect(revealed).resolves.toBeNull();
  });

  test("pending position becomes an ID at the same pixel", () => {
    const { reader, scroller, children } = setup();
    // Well into the list: at its start the reader is held to the edge, not to a row.
    scroller.offset = 40_000;
    children.push(rowAt(-12, 88, { index: 451 }));
    reader.afterRender(new Map());
    expect(reader.last).toBeNull();
    expect(reader.lastSeen).toEqual({ index: 451, offset: 12 });
    expect(reader.keepsOffsetIn(451)).toBe(true);
    expect(reader.keepsOffsetIn(450)).toBe(false);

    // Its page has come: the row is taller, and the reader as far into it as before.
    children.splice(0, 1, rowAt(-12, 320, { id: "row-452" }));
    reader.afterRender(new Map());
    expect(reader.last).toEqual({ key: "row-452", offset: 12 });
    expect(reader.keepsOffsetIn(451)).toBe(false);
  });

  test("the offset in a placeholder is not kept for a reader who has been overtaken", () => {
    const { reader, scroller, children } = setup();
    scroller.offset = 40_000;
    children.push(rowAt(-12, 88, { index: 451 }));
    reader.afterRender(new Map());
    // Another list in the scroller has sought and arrived, or the reader has scrolled.
    scroller.claim++;
    expect(reader.keepsOffsetIn(451)).toBe(false);
  });

  test("the offset in a placeholder is not kept once another list has had the scroller", () => {
    const { reader, scroller, children } = setup();
    scroller.offset = 40_000;
    scroller.isTakenFrom.mockReturnValue(true);
    children.push(rowAt(-12, 88, { index: 451 }));
    // Rendered where the other list has led: recorded anew, and still not the reader's place.
    reader.afterRender(new Map());
    expect(reader.keepsOffsetIn(451)).toBe(false);
    scroller.isTakenFrom.mockReturnValue(false);
    expect(reader.keepsOffsetIn(451)).toBe(true);
  });

  test("a reader who is found to have scrolled on in a placeholder is recorded there", () => {
    const { reader, scroller, children } = setup();
    scroller.offset = 40_000;
    children.push(rowAt(-12, 88, { index: 451 }));
    reader.afterRender(new Map());
    // Their scroll event is still to come when a page has the list catch up.
    scroller.offset = 40_040;
    children.splice(0, 1, rowAt(-52, 88, { index: 451 }));
    scroller.claim++;
    reader.onScroll({ moved: true, source: "catchUp" });
    expect(reader.lastSeen).toEqual({ index: 451, offset: 52 });
    expect(reader.keepsOffsetIn(451)).toBe(true);
  });

  test("the offset in a placeholder is not kept under a reveal, nor at the edge", () => {
    const atEdge = setup();
    atEdge.children.push(rowAt(-1, 88, { index: 0 }));
    atEdge.reader.afterRender(new Map());
    expect(atEdge.reader.keepsOffsetIn(0)).toBe(false);

    const { reader, scroller, children } = setup();
    scroller.offset = 40_000;
    children.push(rowAt(-12, 88, { index: 451 }));
    reader.afterRender(new Map());
    void reader.reveal("b", {});
    expect(reader.keepsOffsetIn(451)).toBe(false);
  });
});

/** A lookup that the test settles, and what it was given. */
function lookup() {
  const signals: AbortSignal[] = [];
  const settle: Array<(outcome: "found" | "missing" | "failed" | "obsolete" | "stale") => void> =
    [];
  const look = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<"found" | "missing" | "failed" | "obsolete" | "stale">((resolve) =>
      settle.push(resolve),
    );
  });
  return { look, signals, settle };
}

/** Lets what follows a settled lookup run. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

describe("a reveal of a row that the list has not seen", () => {
  test("unknown target survives intermediate renders", async () => {
    const { reader, rowWindow, keys, scroller, onRevealEnd } = setup();
    const { look, settle } = lookup();
    let settled: HTMLElement | null | undefined;
    void reader.reveal("z", { align: "center" }, look).then((row) => (settled = row));

    // The intent is there before anything is known of the row, and takes the scroller.
    expect(look).toHaveBeenCalledOnce();
    expect(reader.awaitingKey).toBe("z");
    expect(reader.revealKey).toBe("z");
    expect(scroller.startSeeking).toHaveBeenCalledWith(reader);
    expect(reader.isSeeking).toBe(false);

    reader.afterRender(new Map());
    reader.afterRender(new Map());
    await turn();
    expect(settled).toBeUndefined();
    expect(rowWindow.scrollToIndex).not.toHaveBeenCalled();
    expect(rowWindow.scrollToPlace).not.toHaveBeenCalled();
    expect(reader.awaitingKey).toBe("z");

    // Found: from here on it is a reveal like any other.
    keys.push("z");
    settle[0]!("found");
    await turn();
    expect(reader.awaitingKey).toBeNull();
    expect(reader.revealKey).toBe("z");
    expect(reader.isSeeking).toBe(true);
    expect(rowWindow.render).toHaveBeenCalledOnce();
    reader.afterRender(new Map());
    expect(rowWindow.scrollToIndex).toHaveBeenCalledWith(2, "center");
    expect(settled).toBeUndefined();
    expect(onRevealEnd).not.toHaveBeenCalled();
  });

  test("is not given up as hopeless while its row is looked up", async () => {
    const { reader, hopes } = setup();
    const { look } = lookup();
    let settled: HTMLElement | null | undefined;
    void reader.reveal("z", {}, look).then((row) => (settled = row));
    // As the list says of every row whose position it does not know.
    hopes.isHopeless = true;
    reader.settleHopeless();
    reader.afterRender(new Map());
    await turn();
    expect(settled).toBeUndefined();
    expect(reader.awaitingKey).toBe("z");
  });

  test("that waits for a stale list to be put right ends when that has taken too long, whatever is still to come", async () => {
    const { reader, keys, rowWindow } = setup();
    const { look, settle } = lookup();
    const revealed = reader.reveal("z", {}, look);
    settle[0]!("stale");
    await turn();
    expect(reader.awaitingKey).toBe("z");
    // Asked again, as a refresh has left the order as it was: that answer is not in yet.
    reader.lookUpAgain();
    await turn();
    reader.endWait();
    expect(await revealed).toBeNull();
    // A late answer revives nothing, and moves nobody.
    keys.push("z");
    settle[1]!("found");
    await turn();
    reader.lookUpAgain();
    reader.resumeReveal();
    await turn();
    expect(rowWindow.scrollToIndex).not.toHaveBeenCalled();
    expect(rowWindow.render).not.toHaveBeenCalled();
  });

  test("that waits for a stale list ends when that has taken too long, also once it was told again to wait", async () => {
    const { reader } = setup();
    const { look, settle } = lookup();
    const revealed = reader.reveal("z", {}, look);
    settle[0]!("stale");
    await turn();
    reader.lookUpAgain();
    settle[1]!("stale");
    await turn();
    reader.endWait();
    expect(await revealed).toBeNull();
  });

  test("gives way to a list that took the scroller as the reveal before it ended", async () => {
    const { reader, scroller, onRevealEnd } = setup();
    const first = lookup();
    const second = lookup();
    const before = reader.reveal("y", {}, first.look);
    // Whoever hears that it has ended has another list of the scroller reveal a row.
    onRevealEnd.mockImplementationOnce(() => {
      scroller.claim++;
    });
    scroller.startSeeking.mockClear();
    const revealed = reader.reveal("z", {}, second.look);
    expect(await before).toBeNull();
    expect(await revealed).toBeNull();
    expect(second.look).not.toHaveBeenCalled();
    expect(scroller.startSeeking).not.toHaveBeenCalled();
    expect(reader.revealKey).toBeNull();
  });

  test("does not begin in a list that was taken out as the reveal before it ended", async () => {
    const { reader, scroller, onRevealEnd, stop } = setup();
    const first = lookup();
    const second = lookup();
    const before = reader.reveal("y", {}, first.look);
    onRevealEnd.mockImplementationOnce(() => stop.abort());
    scroller.startSeeking.mockClear();
    const revealed = reader.reveal("z", {}, second.look);
    expect(await before).toBeNull();
    expect(await revealed).toBeNull();
    expect(second.look).not.toHaveBeenCalled();
    expect(scroller.startSeeking).not.toHaveBeenCalled();
    expect(reader.revealKey).toBeNull();
  });

  test("whose row is still looked up for the first time is not ended for the time that a refresh has taken", async () => {
    const { reader } = setup();
    const { look } = lookup();
    let settled: HTMLElement | null | undefined;
    void reader.reveal("z", {}, look).then((row) => (settled = row));
    reader.endWait();
    await turn();
    expect(settled).toBeUndefined();
    expect(reader.awaitingKey).toBe("z");
  });

  for (const outcome of ["missing", "failed"] as const) {
    test(`resolves null without scrolling when its row is ${outcome}`, async () => {
      const { reader, rowWindow, scroller, onRevealEnd } = setup();
      const { look, settle } = lookup();
      const revealed = reader.reveal("z", {}, look);
      settle[0]!(outcome);
      expect(await revealed).toBeNull();
      expect(reader.awaitingKey).toBeNull();
      expect(reader.revealKey).toBeNull();
      expect(rowWindow.scrollToIndex).not.toHaveBeenCalled();
      expect(rowWindow.render).not.toHaveBeenCalled();
      expect(scroller.stopSeeking).toHaveBeenCalledWith(reader);
      expect(onRevealEnd).toHaveBeenCalledOnce();
    });
  }

  test("looks again when the answer was of an order or a source that is gone", async () => {
    const { reader, keys } = setup();
    const { look, settle } = lookup();
    void reader.reveal("z", {}, look);
    settle[0]!("obsolete");
    await turn();
    expect(look).toHaveBeenCalledTimes(2);
    expect(reader.awaitingKey).toBe("z");
    keys.push("z");
    settle[1]!("found");
    await turn();
    expect(reader.isSeeking).toBe(true);
  });

  test("a later reveal ends it, and its late answer moves nothing", async () => {
    const { reader, rowWindow, keys, onRevealEnd } = setup();
    const { look, settle, signals } = lookup();
    const first = reader.reveal("z", {}, look);
    const second = reader.reveal("y", {}, look);
    expect(await first).toBeNull();
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(reader.awaitingKey).toBe("y");
    expect(onRevealEnd).toHaveBeenCalledOnce();

    // A source that did not heed the signal.
    keys.push("z");
    settle[0]!("found");
    await turn();
    expect(reader.awaitingKey).toBe("y");
    expect(reader.isSeeking).toBe(false);
    expect(rowWindow.render).not.toHaveBeenCalled();
    reader.release();
    expect(await second).toBeNull();
  });

  test("a reveal made as the one before is given up is the later of the two", async () => {
    const { reader } = setup();
    const { look, signals } = lookup();
    const first = reader.reveal("z", {}, look);
    let third: Promise<HTMLElement | null> | undefined;
    signals[0]!.addEventListener("abort", () => {
      third = reader.reveal("x", {}, look);
    });
    const second = reader.reveal("y", {}, look);
    expect(await first).toBeNull();
    // Called for before the listener's, which is therefore the one that goes on.
    expect(await second).toBeNull();
    expect(reader.awaitingKey).toBe("x");
    expect(look).toHaveBeenCalledTimes(2);
    expect(signals[1]!.aborted).toBe(false);
    reader.release();
    expect(await third).toBeNull();
  });

  test("a reveal made as a restore gives the one before up keeps its place", async () => {
    const { reader, scroller } = setup();
    const { look, signals } = lookup();
    const first = reader.reveal("z", {}, look);
    let second: Promise<HTMLElement | null> | undefined;
    signals[0]!.addEventListener("abort", () => {
      second = reader.reveal("x", {}, look);
    });
    scroller.startSeeking.mockClear();
    // A refresh has taken the row of the first out, and brings the reader back to theirs.
    reader.restore({ key: "a", offset: 0 });
    expect(await first).toBeNull();
    // Called for after the restore began: the reveal is the later of the two.
    expect(reader.awaitingKey).toBe("x");
    expect(reader.isSeeking).toBe(false);
    expect(scroller.startSeeking).toHaveBeenCalledTimes(1);
    expect(signals[1]!.aborted).toBe(false);
    reader.release();
    expect(await second).toBeNull();
  });

  test("that is on its way waits once the list is out of date, and asks again then", async () => {
    const { reader, keys, rowWindow } = setup();
    const { look, settle } = lookup();
    keys.push("z");
    const revealed = reader.reveal("z", {});
    expect(reader.isSeeking).toBe(true);
    // Where the row is said to be is in doubt: nobody is moved to it meanwhile.
    reader.holdReveal(look);
    expect(reader.isSeeking).toBe(false);
    expect(reader.awaitingKey).toBe("z");
    expect(rowWindow.cancelScroll).toHaveBeenCalledOnce();
    // The list is found to be up to date: the row is asked for, and the reveal goes on.
    reader.lookUpAgain();
    expect(look).toHaveBeenCalledOnce();
    settle[0]!("found");
    await turn();
    expect(reader.isSeeking).toBe(true);
    expect(reader.awaitingKey).toBeNull();
    reader.release();
    expect(await revealed).toBeNull();
  });

  test("whose row is found as the list turns out of date waits, and asks again then", async () => {
    const { reader, keys, hopes, rowWindow } = setup();
    const { look, settle } = lookup();
    keys.push("z");
    const revealed = reader.reveal("z", {}, look);
    // The answer is on its way to the reveal when something else shows the list stale.
    settle[0]!("found");
    hopes.isInDoubt = true;
    await turn();
    expect(reader.isSeeking).toBe(false);
    expect(reader.awaitingKey).toBe("z");
    expect(rowWindow.render).not.toHaveBeenCalled();
    // Found to be up to date: the row is asked for once more.
    hopes.isInDoubt = false;
    reader.lookUpAgain();
    expect(look).toHaveBeenCalledTimes(2);
    settle[1]!("found");
    await turn();
    expect(reader.isSeeking).toBe(true);
    reader.release();
    expect(await revealed).toBeNull();
  });

  test("is not taken up by a restore once the run has stopped", async () => {
    const { reader, scroller, stop } = setup();
    const { look, signals } = lookup();
    const revealed = reader.reveal("z", {}, look);
    // Whoever hears that the reveal has ended takes the element out.
    signals[0]!.addEventListener("abort", () => stop.abort());
    scroller.startSeeking.mockClear();
    reader.restore({ key: "a", offset: 0 });
    expect(await revealed).toBeNull();
    expect(reader.isSeeking).toBe(false);
    expect(scroller.startSeeking).not.toHaveBeenCalled();
  });

  test("that is on its way and waits for a stale list ends when that has taken too long", async () => {
    const { reader, keys } = setup();
    const { look } = lookup();
    keys.push("z");
    const revealed = reader.reveal("z", {});
    reader.holdReveal(look);
    reader.endWait();
    expect(await revealed).toBeNull();
  });

  test("a reveal that waits is not held once more, and one that has ended is not held", async () => {
    const { reader, rowWindow } = setup();
    const { look, settle } = lookup();
    const other = lookup();
    void reader.reveal("z", {}, look);
    reader.holdReveal(other.look);
    settle[0]!("stale");
    await turn();
    reader.lookUpAgain();
    // By what it was called with: it had not come to seek anything.
    expect(look).toHaveBeenCalledTimes(2);
    expect(other.look).not.toHaveBeenCalled();
    reader.release();
    reader.holdReveal(other.look);
    expect(reader.awaitingKey).toBeNull();
    expect(rowWindow.cancelScroll).not.toHaveBeenCalled();
  });

  test("ends for a row that the source says is gone, and leaves a restore alone", async () => {
    const { reader, scroller } = setup();
    const { look, settle } = lookup();
    const revealed = reader.reveal("z", {}, look);
    settle[0]!("stale");
    await turn();
    reader.endReveal(["y"]);
    expect(reader.awaitingKey).toBe("z");
    reader.endReveal(["y", "z"]);
    expect(await revealed).toBeNull();
    // Nothing of a place that the reader is brought back to.
    reader.restore({ key: "a", offset: 0 });
    scroller.stopSeeking.mockClear();
    reader.endReveal();
    reader.endReveal(["a"]);
    expect(reader.isSeeking).toBe(true);
    expect(scroller.stopSeeking).not.toHaveBeenCalled();
  });

  test("a reader who scrolls ends it", async () => {
    const { reader, scroller } = setup();
    const { look, signals, settle } = lookup();
    const revealed = reader.reveal("z", {}, look);
    reader.onScroll({ moved: true, source: "event" });
    expect(await revealed).toBeNull();
    expect(signals[0]!.aborted).toBe(true);
    expect(scroller.noteReaderScroll).toHaveBeenCalledOnce();
    settle[0]!("found");
    await turn();
    expect(reader.isSeeking).toBe(false);
  });

  test("another list that takes the scroller ends it", async () => {
    const { reader } = setup();
    const { look, signals } = lookup();
    const revealed = reader.reveal("z", {}, look);
    // As the scroller does to whoever was seeking.
    reader.release();
    expect(await revealed).toBeNull();
    expect(signals[0]!.aborted).toBe(true);
    expect(reader.revealKey).toBeNull();
  });

  test("a row that is known is not looked up", () => {
    const { reader } = setup();
    const { look } = lookup();
    void reader.reveal("b", {});
    expect(look).not.toHaveBeenCalled();
    expect(reader.awaitingKey).toBeNull();
    expect(reader.revealKey).toBe("b");
    expect(reader.isSeeking).toBe(true);
  });

  test("the reader's offset in a placeholder is kept while it waits", () => {
    const { reader, scroller, children } = setup();
    const { look } = lookup();
    scroller.offset = 40_000;
    children.push(rowAt(-12, 88, { index: 451 }));
    reader.afterRender(new Map());
    // As the scroller counts whoever takes it.
    scroller.startSeeking.mockImplementation(() => {
      scroller.claim++;
    });
    void reader.reveal("z", {}, look);
    expect(reader.keepsOffsetIn(451)).toBe(true);
  });
});

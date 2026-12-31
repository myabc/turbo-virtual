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
  };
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
  const reader = new ReaderPosition({
    window: rowWindow as unknown as ReaderPositionOptions["window"],
    scroller: scroller as unknown as ReaderPositionOptions["scroller"],
    list: { children } as unknown as HTMLElement,
    opensAtEnd: () => false,
    indexOf: (key) => {
      const index = keys.indexOf(key);
      return index === -1 ? undefined : index;
    },
    isPlaceholder: () => false,
    isLoading: () => true,
    isConfirmed: () => false,
    isUnavailable: () => false,
    isHopeless: () => false,
    focusRow: vi.fn(),
    signal: new AbortController().signal,
  });
  return { reader, rowWindow, keys, scroller, children };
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

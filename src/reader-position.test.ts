import { describe, expect, test, vi } from "vitest";
import { ReaderPosition, type ReaderPositionOptions } from "./reader-position.ts";

function setup() {
  const keys = ["a", "b"];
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
  };
  const reader = new ReaderPosition({
    window: rowWindow as unknown as ReaderPositionOptions["window"],
    scroller: scroller as unknown as ReaderPositionOptions["scroller"],
    list: { children: [] } as unknown as HTMLElement,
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
  return { reader, rowWindow, keys };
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
});

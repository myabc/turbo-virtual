import { describe, expect, test, vi } from "vitest";
import { Scroller } from "./scroller.ts";

/** Two lists in one scroller, as far as a scroller is asked without a document. */
function shared(): [Scroller, Scroller] {
  vi.stubGlobal("document", { documentElement: {}, body: {} });
  const element = { scrollTop: 0 };
  const host = () =>
    ({ getAttribute: () => "#scroller", closest: () => element }) as unknown as HTMLElement;
  return [Scroller.of(host()), Scroller.of(host())];
}

const seeker = () => ({ release: vi.fn() });

describe("Scroller.claim", () => {
  test("a second list that seeks and arrives leaves the first claim obsolete", () => {
    const [first, second] = shared();
    const mine = seeker();
    const theirs = seeker();
    first.startSeeking(mine);
    const claim = first.claim;

    second.startSeeking(theirs);
    expect(mine.release).toHaveBeenCalledOnce();
    second.stopSeeking(theirs);

    expect(first.claim).toBeGreaterThan(claim);
    expect(second.claim).toBe(first.claim);
  });

  test("is not taken anew by the one who seeks already", () => {
    const [first] = shared();
    const mine = seeker();
    first.startSeeking(mine);
    const claim = first.claim;
    first.startSeeking(mine);
    expect(first.claim).toBe(claim);
    expect(mine.release).not.toHaveBeenCalled();
  });

  test("is taken by a seek that follows one given up", () => {
    const [first] = shared();
    const mine = seeker();
    first.startSeeking(mine);
    const claim = first.claim;
    first.stopSeeking(mine);
    expect(first.claim).toBe(claim);
    first.startSeeking(mine);
    expect(first.claim).toBeGreaterThan(claim);
  });

  test("is taken by the reader who scrolls", () => {
    const [first, second] = shared();
    const claim = first.claim;
    second.noteReaderScroll();
    expect(first.claim).toBeGreaterThan(claim);
  });
});

describe("Scroller.isTakenFrom", () => {
  test("a list that has sought keeps the scroller from the other, also once it has arrived", () => {
    const [first, second] = shared();
    const mine = seeker();
    const theirs = seeker();
    expect(first.isTakenFrom(mine)).toBe(false);
    second.startSeeking(theirs);
    expect(first.isTakenFrom(mine)).toBe(true);
    expect(second.isTakenFrom(theirs)).toBe(false);
    second.stopSeeking(theirs);
    expect(first.isTakenFrom(mine)).toBe(true);
  });

  test("the reader takes it back for every list", () => {
    const [first, second] = shared();
    const mine = seeker();
    second.startSeeking(seeker());
    first.noteReaderScroll();
    expect(first.isTakenFrom(mine)).toBe(false);
  });

  test("a list that seeks itself has it", () => {
    const [first, second] = shared();
    const mine = seeker();
    second.startSeeking(seeker());
    first.startSeeking(mine);
    first.stopSeeking(mine);
    expect(first.isTakenFrom(mine)).toBe(false);
  });
});

import { describe, expect, test } from "vitest";
import { fitsLayout, LAYOUT_LIMIT } from "./layout-limit.ts";

describe("fitsLayout", () => {
  test("takes an empty list", () => {
    expect(fitsLayout(0)).toBe(true);
  });

  test("takes the largest list that was shown to work before rows were counted", () => {
    // 100,000 rows opened in the browser, and 1,000,000 were laid out in the probe.
    expect(fitsLayout(100_000)).toBe(true);
    expect(fitsLayout(1_000_000)).toBe(true);
  });

  test("takes a count up to the limit, and none above", () => {
    expect(fitsLayout(LAYOUT_LIMIT - 1)).toBe(true);
    expect(fitsLayout(LAYOUT_LIMIT)).toBe(true);
    expect(fitsLayout(LAYOUT_LIMIT + 1)).toBe(false);
    expect(fitsLayout(Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  test("takes nothing that is no count", () => {
    for (const count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(fitsLayout(count)).toBe(false);
    }
  });
});

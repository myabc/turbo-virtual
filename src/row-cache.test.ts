import { describe, expect, test } from "vitest";
import { RowCache } from "./row-cache.ts";

describe("RowCache", () => {
  test("fresh until marked stale, HTML kept", () => {
    const c = new RowCache();
    c.set("a", "<li>a</li>");
    expect(c.isFresh("a")).toBe(true);
    c.markAllStale();
    expect(c.isFresh("a")).toBe(false);
    expect(c.get("a")).toBe("<li>a</li>");
    c.set("a", "<li>a2</li>");
    expect(c.isFresh("a")).toBe(true);
  });

  test("a dirty row loses its HTML when evicted", () => {
    const c = new RowCache();
    c.set("a", "A");
    c.set("b", "B");
    c.markDirty("a");
    c.evicted("a");
    c.evicted("b");
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe("B");
  });

  test("setting a row clears dirty", () => {
    const c = new RowCache();
    c.set("a", "A");
    c.markDirty("a");
    c.set("a", "A2");
    c.evicted("a");
    expect(c.get("a")).toBe("A2");
  });

  test("drop and clear forget HTML", () => {
    const c = new RowCache();
    c.set("a", "A");
    c.set("b", "B");
    c.drop("a");
    expect(c.get("a")).toBeUndefined();
    expect(c.isFresh("a")).toBe(false);
    c.clear();
    expect(c.get("b")).toBeUndefined();
  });

  test("dropAllExcept", () => {
    const c = new RowCache();
    c.set("a", "A");
    c.set("b", "B");
    c.dropAllExcept((k) => k === "a");
    expect(c.get("a")).toBe("A");
    expect(c.get("b")).toBeUndefined();
  });

  test("bounded, least recently used first", () => {
    const c = new RowCache(2);
    c.set("a", "A");
    c.set("b", "B");
    c.get("a");
    c.set("c", "C");
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("A");
    expect(c.get("c")).toBe("C");
  });

  test("the limit can change", () => {
    const c = new RowCache(1);
    c.set("a", "A");
    c.limit = 2;
    c.set("b", "B");
    expect(c.get("a")).toBe("A");
    c.limit = 1;
    c.set("c", "C");
    expect(c.get("a")).toBeUndefined();
    expect(c.get("c")).toBe("C");
  });

  test("lists its keys without counting that as use", () => {
    const cache = new RowCache(2);
    cache.set("a", "A");
    cache.set("b", "B");
    expect([...cache.keys()]).toEqual(["a", "b"]);
    expect(cache.size).toBe(2);
    cache.set("c", "C");
    // Had listing counted as use of a, b would have gone.
    expect([...cache.keys()]).toEqual(["b", "c"]);
  });

  test("stores a row as stale when told so", () => {
    const cache = new RowCache();
    cache.set("a", "A", true);
    expect(cache.get("a")).toBe("A");
    expect(cache.isFresh("a")).toBe(false);
    cache.set("a", "A2");
    expect(cache.isFresh("a")).toBe(true);
  });
});

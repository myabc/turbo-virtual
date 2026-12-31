import { describe, expect, test } from "vitest";
import { KeyList } from "./key-list.ts";

describe("KeyList", () => {
  const abc = new KeyList(["a", "b", "c", "d"]);

  test("lookups", () => {
    expect(abc.indexOf("c")).toBe(2);
    expect(abc.indexOf("x")).toBeUndefined();
    expect(abc.at(9)).toBeUndefined();
  });

  test("insert and remove return new lists", () => {
    expect(abc.insert("x", 1).keys).toEqual(["a", "x", "b", "c", "d"]);
    expect(abc.insert("x", 99).keys).toEqual(["a", "b", "c", "d", "x"]);
    expect(abc.remove("b").keys).toEqual(["a", "c", "d"]);
    expect(abc.remove("x")).toBe(abc);
    expect(abc.keys).toEqual(["a", "b", "c", "d"]);
  });

  test("survivor prefers the key, then the next, then the previous", () => {
    expect(new KeyList(["d", "b"]).survivor("b", abc)).toBe("b");
    expect(new KeyList(["a", "d"]).survivor("b", abc)).toBe("d");
    expect(new KeyList(["a"]).survivor("c", abc)).toBe("a");
    expect(new KeyList([]).survivor("c", abc)).toBeNull();
  });

  test("distinguishes the first key from a key that was never in the list", () => {
    const remaining = abc.remove("a");
    expect(abc.indexOf("a")).toBe(0);
    expect(remaining.keys).toEqual(["b", "c", "d"]);
    expect(remaining.survivor("a", abc)).toBe("b");
    expect(remaining.survivor("x", abc)).toBeNull();
  });

  test.each([
    ["keeps the order", "c a b", ["c", "a", "b"]],
    ["splits on any ASCII whitespace", " \n a\tb\n\fc\r\nd  e ", ["a", "b", "c", "d", "e"]],
    ["splits on nothing else", "a\u00a0b\vc d", ["a\u00a0b\vc", "d"]],
    ["takes ids as they are", 'a,b "c" x[0]', ["a,b", '"c"', "x[0]"]],
    ["reads an empty value as an empty list", "", []],
    ["reads only whitespace as an empty list", " \t\n\f\r", []],
  ])("parse %s", (_name, value, keys) => {
    expect(KeyList.parse(value).keys).toEqual(keys);
  });

  test("parse rejects a repeated key", () => {
    expect(() => KeyList.parse("a b a")).toThrow(new TypeError("Keys must be unique"));
  });

  test("parse rejects a missing attribute", () => {
    expect(() => KeyList.parse(null)).toThrow(new TypeError("The keys attribute is required"));
  });

  test("parse takes an id that starts with a bracket in any place", () => {
    expect(KeyList.parse("a [draft]").keys).toEqual(["a", "[draft]"]);
    expect(KeyList.parse("[draft] a").keys).toEqual(["[draft]", "a"]);
  });
});

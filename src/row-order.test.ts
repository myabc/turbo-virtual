import { describe, expect, test as it } from "vitest";
import { OrderConflict, parseUnsigned, SparseOrder, type RowLocation } from "./row-order.ts";

const hit = (key: string, index: number): RowLocation => ({ key, index });
const miss = (key: string): RowLocation => ({ key, missing: true });

describe("SparseOrder", () => {
  it("does not learn half a page", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 0), hit("b", 1)]);
    expect(() => order.learn([hit("c", 2), hit("a", 3)])).toThrow(OrderConflict);
    expect(order.at(2)).toBeUndefined();
    expect(order.indexOf("c")).toBeUndefined();
    expect(order.indexOf("a")).toBe(0);
  });

  it("answers both ways for what it has learned, and nothing for the rest", () => {
    const order = new SparseOrder(10003);
    order.learn([hit("row-451", 450), hit("row-9001", 9000)]);
    expect(order.size).toBe(10003);
    expect(order.at(450)).toBe("row-451");
    expect(order.indexOf("row-9001")).toBe(9000);
    expect(order.at(451)).toBeUndefined();
    expect(order.indexOf("row-452")).toBeUndefined();
    expect(order.known).toBe(2);
  });

  it("rejects two keys at one position", () => {
    const order = new SparseOrder(10);
    expect(() => order.check([hit("a", 4), hit("b", 4)])).toThrow(TypeError);
    order.learn([hit("a", 4)]);
    expect(() => order.check([hit("b", 4)])).toThrow(OrderConflict);
  });

  it("rejects a known key reported missing", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 4)]);
    expect(() => order.learn([hit("b", 5), miss("a")])).toThrow(OrderConflict);
    expect(order.at(5)).toBeUndefined();
    expect(order.indexOf("a")).toBe(4);
  });

  it("accepts a miss for a key it does not know, and learns nothing from it", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 4), miss("z")]);
    expect(order.indexOf("z")).toBeUndefined();
    expect(order.known).toBe(1);
  });

  it("rejects a key that comes twice, even with one position", () => {
    const order = new SparseOrder(10);
    expect(() => order.check([hit("a", 1), hit("a", 1)])).toThrow(TypeError);
    expect(() => order.check([hit("a", 1), miss("a")])).toThrow(TypeError);
  });

  it.each([-1, 10, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects the index %s",
    (index) => {
      expect(() => new SparseOrder(10).check([hit("a", index)])).toThrow(TypeError);
    },
  );

  it.each([
    ["an empty key", { key: "", index: 0 }],
    ["a key with a space", { key: "a b", index: 0 }],
    ["neither index nor miss", { key: "a" }],
    ["both index and miss", { key: "a", index: 0, missing: true }],
    ["a miss that is not true", { key: "a", missing: false }],
    ["a key that is no string", { key: 7, index: 0 }],
    ["no object", null],
  ])("rejects %s", (_, entry) => {
    expect(() => new SparseOrder(10).check([entry as unknown as RowLocation])).toThrow(TypeError);
  });

  it("rejects a size that is no safe count", () => {
    for (const size of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new SparseOrder(size)).toThrow(TypeError);
    }
  });

  it("takes the same evidence again", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 0), hit("b", 1)]);
    order.learn([hit("b", 1), hit("c", 2)]);
    expect([order.at(0), order.at(1), order.at(2)]).toEqual(["a", "b", "c"]);
    expect(order.known).toBe(3);
  });

  it("forgets both ways what it is not to retain", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 0), hit("b", 1), hit("c", 2)]);
    order.retain(new Set(["b"]));
    expect(order.at(0)).toBeUndefined();
    expect(order.indexOf("a")).toBeUndefined();
    expect(order.at(1)).toBe("b");
    expect(order.indexOf("c")).toBeUndefined();
    expect(order.known).toBe(1);
  });

  it("learns again a row it has forgotten", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 0)]);
    order.retain(new Set());
    order.learn([hit("a", 0)]);
    expect(order.at(0)).toBe("a");
  });

  it("does not take a miss for leave to forget a row it retains", () => {
    const order = new SparseOrder(10);
    order.learn([hit("a", 0)]);
    expect(() => order.learn([miss("a")])).toThrow(OrderConflict);
    expect(order.at(0)).toBe("a");
  });

  it("holds no more than it has learned, whatever its size", () => {
    const order = new SparseOrder(Number.MAX_SAFE_INTEGER);
    order.learn([hit("last", Number.MAX_SAFE_INTEGER - 1)]);
    expect(order.known).toBe(1);
    expect(order.at(0)).toBeUndefined();
  });

  it("of size zero knows nothing and takes no position", () => {
    const order = new SparseOrder(0);
    expect(order.at(0)).toBeUndefined();
    expect(() => order.check([hit("a", 0)])).toThrow(TypeError);
    order.check([miss("a")]);
  });
});

describe("parseUnsigned", () => {
  it.each([
    ["0", 0],
    ["10003", 10003],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ])("reads %s", (raw, value) => {
    expect(parseUnsigned(raw)).toBe(value);
  });

  it.each([null, "", " 1", "1 ", "+1", "-1", "1.0", "1e5", "0x10", "9007199254740992", "١"])(
    "rejects %j",
    (raw) => {
      expect(() => parseUnsigned(raw)).toThrow(TypeError);
    },
  );
});

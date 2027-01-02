import { describe, expect, test } from "vitest";
import type { PageRequest } from "./page-loader.ts";
import { validatePageShape } from "./page-shape.ts";

const request = (offset = 440): PageRequest => ({
  offset,
  limit: 20,
  signal: new AbortController().signal,
});

const page = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  rows: [{ key: "row-441", html: '<li id="row-441"></li>' }],
  count: 10003,
  offset: 440,
  version: "v7",
  ...changes,
});

const without = (name: string): Record<string, unknown> => {
  const { [name]: _, ...rest } = page();
  return rest;
};

describe("validatePageShape", () => {
  test("takes a page with rows, count, the offset asked for and a version", () => {
    expect(() => validatePageShape(page(), request())).not.toThrow();
  });

  test("takes an empty page beyond the end", () => {
    const beyond = page({ rows: [], count: 3, offset: 440 });
    expect(() => validatePageShape(beyond, request())).not.toThrow();
  });

  test("takes an empty list", () => {
    expect(() =>
      validatePageShape(page({ rows: [], count: 0, offset: 0 }), request(0)),
    ).not.toThrow();
  });

  test.each(["rows", "count", "offset", "version"])("rejects a page without %s", (name) => {
    expect(() => validatePageShape(without(name), request())).toThrow(TypeError);
  });

  test.each([
    ["no object", null],
    ["a string", "<li></li>"],
    ["a count that is a string", page({ count: "10003" })],
    ["a negative count", page({ count: -1 })],
    ["a count with a fraction", page({ count: 1.5 })],
    ["a count that is not safe", page({ count: Number.MAX_SAFE_INTEGER + 1 })],
    ["an offset that is a string", page({ offset: "440" })],
    ["a negative offset", page({ offset: -20 })],
    ["an offset that is not safe", page({ offset: Number.MAX_SAFE_INTEGER + 1 })],
    ["another offset than was asked for", page({ offset: 460 })],
    ["an empty version", page({ version: "" })],
    ["a null version", page({ version: null })],
    ["a version that is a number", page({ version: 7 })],
    ["rows that are no array", page({ rows: { length: 0 } })],
    ["a row that is no object", page({ rows: ["<li></li>"] })],
    ["a row with an empty key", page({ rows: [{ key: "", html: "<li></li>" }] })],
    ["a row with a space in its key", page({ rows: [{ key: "a b", html: "<li></li>" }] })],
    ["a row whose key is a number", page({ rows: [{ key: 1, html: "<li></li>" }] })],
    ["a row whose HTML is no string", page({ rows: [{ key: "a", html: null }] })],
    ["a row without HTML", page({ rows: [{ key: "a" }] })],
  ])("rejects %s", (_, value) => {
    expect(() => validatePageShape(value, request())).toThrow(TypeError);
  });

  test("leaves the number of rows and repeated keys to whoever knows the order", () => {
    const row = { key: "a", html: "<li></li>" };
    expect(() => validatePageShape(page({ rows: [row, row] }), request())).not.toThrow();
  });
});

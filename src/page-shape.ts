import type { Page, PageRequest } from "./page-loader.ts";
import { isRowKey } from "./row-order.ts";

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Checks that what a source answered has the form of a page, and is the page asked for.
 * Needs no document. Not whether it fits the order that the list holds: how many rows a
 * page has to bring, and whether one comes twice, is for whoever knows that order.
 *
 * @throws TypeError for anything but rows with a key and HTML, a count, the offset of
 * `request` and a version that is not empty.
 */
export function validatePageShape(value: unknown, request: PageRequest): asserts value is Page {
  if (typeof value !== "object" || value === null)
    throw new TypeError("A page has to be an object");
  const { rows, count, offset, version } = value as Record<string, unknown>;
  if (!isCount(count))
    throw new TypeError("The count of a page has to be a whole number, 0 or more");
  if (!isCount(offset)) {
    throw new TypeError("The offset of a page has to be a whole number, 0 or more");
  }
  if (offset !== request.offset) {
    throw new TypeError(`The page has the offset ${offset}, not ${request.offset} as asked`);
  }
  if (typeof version !== "string" || version === "") {
    throw new TypeError("The version of a page has to be a string that is not empty");
  }
  if (!Array.isArray(rows)) throw new TypeError("The rows of a page have to be an array");
  for (const row of rows as unknown[]) {
    if (typeof row !== "object" || row === null) throw new TypeError("A row has to be an object");
    const { key, html } = row as Record<string, unknown>;
    if (!isRowKey(key)) throw new TypeError(`${JSON.stringify(key)} is not the key of a row`);
    if (typeof html !== "string") throw new TypeError(`Row "${key}" has no HTML`);
  }
}

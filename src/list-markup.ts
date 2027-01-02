import { type LocateRequest, type Locations, validateLocations } from "./locations.ts";
import type { Page, PageRequest, PageRow } from "./page-loader.ts";
import { validatePageShape } from "./page-shape.ts";
import { isRowKey, parseUnsigned, type RowLocation } from "./row-order.ts";

const HOST = "turbo-virtual-list";
const LIST = "data-turbo-virtual-list";
const PLACEHOLDER = "data-turbo-virtual-placeholder";
const LOCATE = "data-turbo-virtual-locate";

// A form's controls stand in the place of its own properties, so nothing is read from a
// row by a property of the row.
const attribute = (element: Element, name: string): string | null =>
  Element.prototype.getAttribute.call(element, name);
const has = (element: Element, name: string): boolean =>
  Element.prototype.hasAttribute.call(element, name);
const find = (element: Element, selector: string): Element | null =>
  Element.prototype.querySelector.call(element, selector);
const tagOf = (element: Element): string =>
  element instanceof HTMLFormElement ? "form" : element.localName;

/** Parses a response without running or connecting anything in it. */
function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

/**
 * Finds the host that answers for the list with the id `hostId`, in a response that can
 * hold a whole document. A host inside another host's rows is that list's own, and never
 * chosen.
 *
 * @throws TypeError when there is none, when the only one has another id, or when there
 * are several and not exactly one has the id.
 */
export function selectHost(html: string, hostId?: string): Element {
  // Not into templates, whose content is not in the tree.
  const outermost = [...parse(html).querySelectorAll(HOST)].filter(
    (host) => !host.parentElement?.closest(HOST),
  );
  const [only] = outermost;
  if (!only) throw new TypeError("The response has no turbo-virtual-list");
  if (outermost.length === 1 && !attribute(only, "id")) return only;
  const named = outermost.filter((host) => hostId && attribute(host, "id") === hostId);
  if (named.length !== 1) {
    throw new TypeError(
      outermost.length === 1
        ? `The response is for the list "${attribute(only, "id")}", not for this one`
        : "The response has several lists, and not one with the id of this one",
    );
  }
  return named[0]!;
}

/** The one element with `marker` that belongs to `host`, and not to a list nested in it. */
function owned(host: Element, marker: string): Element {
  const found = [...host.querySelectorAll(`[${marker}]`)].filter(
    (element) => element.parentElement?.closest(HOST) === host,
  );
  if (found.length !== 1) {
    throw new TypeError(`The list needs exactly one element with ${marker}, not ${found.length}`);
  }
  return found[0]!;
}

/** The element children of `parent`, which may have only whitespace and comments between them. */
function elementsOf(parent: ParentNode): Element[] {
  for (const node of parent.childNodes) {
    const isBlank = node.nodeType === Node.TEXT_NODE && !/[^\t\n\f\r ]/.test(node.nodeValue ?? "");
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.COMMENT_NODE && !isBlank) {
      throw new TypeError("Only rows, whitespace and comments may be in a list of rows");
    }
  }
  return [...parent.children];
}

/**
 * Checks one row that the server rendered, and answers its key.
 *
 * @throws TypeError for a row without a usable id, one that is marked as a placeholder,
 * and one that is or holds a Turbo Stream, which would act when the row is mounted.
 */
function keyOfRow(row: Element): string {
  const key = attribute(row, "id");
  if (!isRowKey(key)) throw new TypeError("Every row needs an id without whitespace");
  if (has(row, PLACEHOLDER)) throw new TypeError(`Row "${key}" is marked as a placeholder`);
  if (tagOf(row) === "turbo-stream" || find(row, "turbo-stream")) {
    throw new TypeError(`Row "${key}" holds a turbo-stream`);
  }
  return key;
}

/** The marker that says what a template is for, which may be one only. */
function onlyMarker(element: Element, marker: string): void {
  for (const other of [LIST, PLACEHOLDER, LOCATE]) {
    if (other !== marker && has(element, other)) {
      throw new TypeError(`One element has both ${marker} and ${other}`);
    }
  }
}

/** Reads the count and the version that every answer of a source states. */
/**
 * An attribute of `host` that holds a count or an index.
 *
 * @throws TypeError that names the attribute, when it is missing or no unsigned whole number.
 */
export function readUnsigned(host: Element, name: string): number {
  const raw = attribute(host, name);
  if (raw === null) throw new TypeError(`The ${name} attribute is required`);
  try {
    return parseUnsigned(raw);
  } catch {
    throw new TypeError(`The ${name} attribute has to be an unsigned whole number, not "${raw}"`);
  }
}

function readOrder(host: Element): { count: number; version: string } {
  const count = readUnsigned(host, "count");
  const version = attribute(host, "version");
  if (!version) throw new TypeError("The version attribute is required");
  return { count, version };
}

/**
 * Reads a page of rows from the HTML that an endpoint answered: the list's own component
 * rendered again, alone or in a document, or a `turbo-virtual-list` with the rows in a
 * `template[data-turbo-virtual-list]`. The HTML is parsed, and nothing of it is connected.
 *
 * @throws TypeError when it is not such a page, or not the page that was asked for.
 */
export function readPage(html: string, request: PageRequest): Page {
  const host = selectHost(html, request.hostId);
  const list = owned(host, LIST);
  onlyMarker(list, LIST);
  const elements = elementsOf(list instanceof HTMLTemplateElement ? list.content : list);
  const rows = elements.map((row) => ({ key: keyOfRow(row), html: row.outerHTML }));
  const page = {
    rows,
    ...readOrder(host),
    offset: readUnsigned(host, "offset"),
  };
  validatePageShape(page, request);
  return page;
}

/**
 * Checks the HTML of rows that a source of the application answered: each has to be one
 * element with the row's key for its id, with only whitespace and comments around it.
 *
 * @throws TypeError otherwise, and for a row that {@link readPage} would not take either.
 */
export function validateRowMarkup(rows: readonly PageRow[]): void {
  const template = document.createElement("template");
  for (const { key, html } of rows) {
    template.innerHTML = html;
    const elements = elementsOf(template.content);
    if (elements.length !== 1) {
      throw new TypeError(`Row "${key}" has ${elements.length} elements, not one`);
    }
    const id = keyOfRow(elements[0]!);
    if (id !== key) throw new TypeError(`Row "${key}" has the id "${id}"`);
  }
}

/**
 * Whether the HTML of a row is a form: its one element, after whatever white space and
 * comments a source has before it. By the text, as it is asked of every row of every
 * page, and so that no stretch of it can be read in two ways.
 */
export function isFormRow(html: string): boolean {
  // By hand: an expression that repeats comments can end each of them at its own end or
  // at that of any after it, and tries them all for a row that is no form.
  let at = 0;
  for (;;) {
    while (at < html.length && isSpace(html.charCodeAt(at))) at++;
    if (!html.startsWith("<!--", at)) break;
    const end = html.indexOf("-->", at + 4);
    // Never closed: all that follows is comment.
    if (end === -1) return false;
    at = end + 3;
  }
  return /^<form[\s/>]/i.test(html.slice(at, at + 6));
}

/** Whether the character is white space as HTML has it between elements. */
function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/** What a host states of its list in its markup. */
export interface InlineOrder {
  count: number;
  version: string;
}

/**
 * Reads the count and the version of a live host.
 *
 * @throws TypeError when they are missing or malformed, or when the host still has the
 * `keys` attribute of earlier versions.
 */
export function readHostOrder(host: HTMLElement): InlineOrder {
  if (host.hasAttribute("keys")) {
    throw new TypeError(
      "The keys attribute is no longer read: give the list count, version and, for rows " +
        "that do not start the list, offset, and answer pages in a turbo-virtual-list " +
        "element (see the README on migrating)",
    );
  }
  return readOrder(host);
}

/**
 * Reads where rows are from the HTML that an endpoint answered a lookup with: a
 * `turbo-virtual-list` with `count` and `version`, and one
 * `template[data-turbo-virtual-locate]` of its own with a `data` element for each key,
 * whose `value` is the key and which has either `data-index` or `data-missing`. Nothing
 * else in the response tells where a row is, and nothing of it is connected.
 *
 * @throws TypeError when it is not such an answer, or not one for all of `request.keys`.
 */
export function readLocations(
  html: string,
  request: Pick<LocateRequest, "keys" | "hostId">,
): Locations {
  const host = selectHost(html, request.hostId);
  const template = owned(host, LOCATE);
  onlyMarker(template, LOCATE);
  if (!(template instanceof HTMLTemplateElement)) {
    throw new TypeError(`The element with ${LOCATE} has to be a template`);
  }
  const positions = elementsOf(template.content).map((entry): RowLocation => {
    if (entry.localName !== "data") {
      throw new TypeError("Only data elements may be in the template of a lookup");
    }
    const key = attribute(entry, "value");
    if (!isRowKey(key))
      throw new TypeError("An entry of a lookup needs the id of its row as value");
    const isMissing = has(entry, "data-missing");
    if (isMissing === has(entry, "data-index")) {
      throw new TypeError(`Row "${key}" has to have either data-index or data-missing`);
    }
    return isMissing ? { key, missing: true } : { key, index: readUnsigned(entry, "data-index") };
  });
  const locations = { ...readOrder(host), positions };
  validateLocations(locations, request.keys);
  return locations;
}

/**
 * Reads the slice of rows that the server rendered into a host: its count, version and
 * offset, and the rows of `list` in order. Only for markup that the element has not
 * rendered: what it leaves in a list is neither contiguous nor at the host's offset.
 *
 * @throws TypeError when the attributes are missing or malformed, a row has no usable id
 * or comes twice, or the rows do not fit between the offset and the count.
 */
export function readInline(
  host: HTMLElement,
  list: HTMLElement,
): InlineOrder & { offset: number; rows: PageRow[] } {
  const order = readHostOrder(host);
  if (list instanceof HTMLTemplateElement) {
    throw new TypeError("The list in the page has to be an element, not a template");
  }
  const offset = host.hasAttribute("offset") ? readUnsigned(host, "offset") : 0;
  const rows = [...list.children].map((row) => {
    const key = attribute(row, "id");
    if (!isRowKey(key)) throw new TypeError("Every row needs an id without whitespace");
    return { key, html: row.outerHTML };
  });
  if (new Set(rows.map((row) => row.key)).size !== rows.length) {
    throw new TypeError("The id of every row has to be unique");
  }
  if (offset > order.count || rows.length > order.count - offset) {
    throw new TypeError(
      `${rows.length} rows from the offset ${offset} do not fit in a list of ${order.count}`,
    );
  }
  return { ...order, offset, rows };
}

// In-memory fixture server with real Turbo, or none, for the browser tests.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const PORT = 4600;
const PAGE_SIZE = 32;

type Kind = "cards" | "thread" | "feed";

const KINDS: Record<Kind, { count: number; estimate: number; anchor: "start" | "end" }> = {
  cards: { count: 2000, estimate: 88, anchor: "start" },
  thread: { count: 500, estimate: 180, anchor: "end" },
  feed: { count: 500, estimate: 180, anchor: "start" },
};

interface Item {
  n: number;
  rev: number;
}

interface List {
  kind: Kind;
  /** Prepended to row ids; keeps the two lists of a twin page apart. */
  prefix: string;
  /** Highest row number handed out. */
  seq: number;
  items: Item[];
  /** Filter: only rows whose id contains it are kept. */
  q: string;
  delay: number;
  holding: boolean;
  held: Array<() => void>;
  failures: number;
  /** Lookups asked for, answered or not. */
  lookups: number;
  holdingLookups: boolean;
  heldLookups: Array<() => void>;
  lookupFailures: number;
  /** Height of a banner above the list, in px; 0 for none. */
  banner: number;
  /**
   * Whether pages may be kept by the browser for an hour, with a validator of their
   * content. Else nothing is kept, as a test expects that needs the server asked.
   */
  cacheable: boolean;
  /** Pages asked for with a validator, and of those the ones that still held. */
  conditional: number;
  unchanged: number;
  /** The same for each offset apart, with all that were asked for while pages may be kept. */
  kept: Record<string, { asked: number; conditional: number }>;
}

const lists = new Map<string, List>();

function createList(kind: Kind, count = KINDS[kind].count, prefix = ""): List {
  const items = Array.from({ length: count }, (_, i) => ({ n: i + 1, rev: 0 }));
  if (kind === "feed") items.reverse();
  return {
    kind,
    prefix,
    seq: count,
    items,
    q: "",
    delay: 0,
    holding: false,
    held: [],
    failures: 0,
    lookups: 0,
    holdingLookups: false,
    heldLookups: [],
    lookupFailures: 0,
    banner: 0,
    cacheable: false,
    conditional: 0,
    unchanged: 0,
    kept: {},
  };
}

function listFor(session: string, kind: Kind): List {
  const name = `${session}/${kind}`;
  let list = lists.get(name);
  if (!list) lists.set(name, (list = createList(kind)));
  return list;
}

const keyOf = (list: List, item: Item): string => `${list.prefix}row-${item.n}`;

const matching = (list: List, q = list.q): Item[] =>
  q ? list.items.filter((item) => keyOf(list, item).includes(q)) : list.items;

const keysOf = (list: List, q = list.q): string[] =>
  matching(list, q).map((item) => keyOf(list, item));

/** Changes with membership and order, not with row content. */
const versionOf = (keys: string[]): string =>
  createHash("sha1").update(keys.join("\n")).digest("hex").slice(0, 12);

const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Heights of rows that do not depend on the kind of list; for tests only. */
export type HeightProfile = "uniform" | "variable" | "mixed";

const PROFILES: readonly HeightProfile[] = ["uniform", "variable", "mixed"];

/** Border-box height in px of the row numbered `n`, which it keeps wherever it moves. */
function profileHeight(profile: HeightProfile, n: number): number {
  if (profile === "uniform") return 88;
  if (profile === "variable") return [48, 88, 320][n % 3]!;
  const digit = n % 10;
  return digit === 0 ? 48 : digit === 5 ? 320 : 88;
}

function rowStyle(list: List, item: Item, shape?: Shape): string {
  const fixed =
    (shape?.tall === item.n ? 320 : null) ??
    shape?.rowHeight ??
    (shape?.heightProfile && profileHeight(shape.heightProfile, item.n));
  if (fixed) return ` style="height:${fixed}px;overflow:hidden"`;
  const height = 40 + ((item.n * 7919) % 8) * 45;
  return list.kind === "cards" ? "" : ` style="min-height:${height}px"`;
}

function rowHtml(list: List, item: Item, shape?: Shape): string {
  const key = keyOf(list, item);
  const tag = shape?.tags?.[1] ?? "li";
  const style = rowStyle(list, item, shape);
  // The input has no value attribute on purpose: a Turbo morph clears it.
  return (
    `<${tag} id="${key}" tabindex="0"${style}><b>${key}</b> ` +
    `<span id="${key}-text" class="t">${list.kind} ${key} rev ${item.rev}</span> ` +
    `<input aria-label="note"> <button type="button">Menu</button></${tag}>`
  );
}

const rowsHtml = (list: List, offset: number, limit: number, shape: Shape, q = list.q): string =>
  matching(list, q)
    .slice(offset, offset + limit)
    .map((item) => rowHtml(list, item, shape))
    .join("\n");

/** What the list and `/rows` must agree on. */
interface Shape {
  pageSize: number;
  /** Tags of the list and its rows instead of `ul` and `li`; then there is no placeholder template. */
  tags: [list: string, row: string] | null;
  /** Heights of rows by their number, in place of those of the kind. */
  heightProfile: HeightProfile | null;
  /** One height in px for every row, which is also the list's estimate. */
  rowHeight: number | null;
  /** The number of one row that is 320 px high, whatever the others are. */
  tall: number | null;
}

function shapeOf(params: URLSearchParams): Shape {
  const [list, row] = params.get("tags")?.split(",") ?? [];
  return {
    pageSize: Number(params.get("pagesize")) || PAGE_SIZE,
    tags: list && row ? [list, row] : null,
    heightProfile: PROFILES.find((profile) => profile === params.get("hp")) ?? null,
    rowHeight: Number(params.get("rh")) || null,
    tall: Number(params.get("tall")) || null,
  };
}

function addShape(query: URLSearchParams, shape: Shape): void {
  const { pageSize, tags, heightProfile, rowHeight, tall } = shape;
  if (tall) query.set("tall", String(tall));
  if (pageSize !== PAGE_SIZE) query.set("pagesize", String(pageSize));
  if (tags) query.set("tags", tags.join(","));
  if (heightProfile) query.set("hp", heightProfile);
  if (rowHeight) query.set("rh", String(rowHeight));
}

interface PageOptions extends Shape {
  session: string;
  kind: Kind;
  mode: string;
  scroller: string;
  twin: boolean;
  footer: number;
  announce: boolean;
  /** Has the lists refresh themselves when they are stale. */
  recover: boolean;
  /** Rows that the page has inline, at the edge where the list opens; null for one page of them. */
  inline: number | null;
  /**
   * Whether the lists can look rows up, and where: null for not at all, "" for a bare
   * `locate`, "dedicated" for the fixture's `/locate`, or else a URL as it is given.
   */
  lookup: string | null;
}

function pageOptions(params: URLSearchParams): PageOptions {
  return {
    session: params.get("s") ?? "default",
    kind: kindOf(params),
    mode: params.get("mode") ?? "page",
    scroller: params.get("scroller") ?? "self",
    twin: params.get("twin") === "1",
    footer: Number(params.get("footer")) || 0,
    announce: params.get("announce") === "1",
    recover: params.get("recover") === "1",
    inline: params.has("inline") ? Number(params.get("inline")) : null,
    lookup: params.get("lookup"),
    ...shapeOf(params),
  };
}

function kindOf(params: URLSearchParams): Kind {
  const kind = params.get("kind");
  return kind === "thread" || kind === "feed" ? kind : "cards";
}

const footerHtml = (height: number, suffix: string): string =>
  height ? `<div id="footer${suffix}" class="footer" style="height:${height}px">footer</div>` : "";

/** One list, holding its footer when it is its own scroller; `n` is 1, or 2 for the twin page's thread. */
function hostHtml(options: PageOptions, n: 1 | 2): string {
  const { session, scroller, footer, twin } = options;
  const kind = twin ? (n === 1 ? "cards" : "thread") : options.kind;
  const list = listFor(session, kind);
  list.prefix = n === 2 ? "t-" : "";

  const suffix = n === 1 ? "" : `-${n}`;
  const { anchor } = KINDS[kind];
  const estimate = options.rowHeight ?? KINDS[kind].estimate;
  const keys = keysOf(list);
  const version = versionOf(keys);
  const inline = options.inline ?? options.pageSize;
  const offset = anchor === "end" ? Math.max(0, keys.length - inline) : 0;
  const query = new URLSearchParams({ s: session, kind });
  if (list.q) query.set("q", list.q);
  addShape(query, options);
  const listTag = options.tags?.[0] ?? "ul";

  const scrollerAttribute = {
    outer: ` scroller="#scroller${suffix}"`,
    shared: ` scroller="#scroller"`,
    html: ` scroller="html"`,
    body: ` scroller="body"`,
    window: ` scroller="window"`,
  }[scroller];

  const announce = options.announce ? " announce-position" : "";
  const recover = options.recover ? ` recover="auto"` : "";
  const where = options.lookup === "dedicated" ? `/locate?${query}` : options.lookup;
  const locate = where === null ? "" : where === "" ? " locate" : ` locate="${escapeHtml(where)}"`;

  return `<turbo-virtual-list id="list${suffix}" count="${keys.length}" offset="${offset}" version="${version}" src="${escapeHtml(`/rows?${query}`)}" page-size="${options.pageSize}" estimated-height="${estimate}" anchor="${anchor}"${scrollerAttribute ?? ""}${announce}${recover}${locate}>
<p class="summary">${keys.length} items · ${version}</p>
<${listTag} id="rows${suffix}" role="list" data-turbo-virtual-list>${rowsHtml(list, offset, inline, options)}</${listTag}>
${options.tags ? "" : `<template data-turbo-virtual-placeholder><li class="placeholder"></li></template>`}
${scroller === "self" ? footerHtml(footer, suffix) : ""}</turbo-virtual-list>`;
}

const frameId = (n: 1 | 2): string => (n === 1 ? "frame" : `frame-${n}`);

function frameHtml(options: PageOptions, n: 1 | 2, content: string): string {
  const query = new URLSearchParams({
    s: options.session,
    kind: options.kind,
    scroller: options.scroller,
    list: String(n),
  });
  if (options.twin) query.set("twin", "1");
  if (options.footer) query.set("footer", String(options.footer));
  if (options.announce) query.set("announce", "1");
  if (options.recover) query.set("recover", "1");
  if (options.inline !== null) query.set("inline", String(options.inline));
  if (options.lookup !== null) query.set("lookup", options.lookup);
  addShape(query, options);
  const refresh = options.mode === "frame" ? ` refresh="morph"` : "";
  // Absolute, as Turbo rewrites `src` after a load: a relative one would look changed to a page
  // morph. Turbo also fetches it on page load, inline content or not; `openList` waits for that.
  return `<turbo-frame id="${frameId(n)}" src="${escapeHtml(`http://localhost:${PORT}/frame?${query}`)}"${refresh}>${content}</turbo-frame>`;
}

function sectionHtml(options: PageOptions, n: 1 | 2): string {
  const host = hostHtml(options, n);
  const framed = options.mode === "page" ? host : frameHtml(options, n, host);
  const suffix = n === 1 ? "" : `-${n}`;
  const { banner: height } = listFor(options.session, options.kind);
  const banner =
    n === 1 && height ? `<div id="banner" style="height:${height}px">banner</div>` : "";
  if (options.scroller === "self") return banner + framed;

  const footer = footerHtml(options.footer, suffix);
  // Outside the frame, so a frame reload leaves the scroller alone.
  return options.scroller === "outer"
    ? `<div id="scroller${suffix}" class="scroller">${banner}${framed}${footer}</div>`
    : `${banner}${framed}${footer}`;
}

function documentHtml(title: string, head: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<link rel="icon" href="data:,">
${head}
</head>
<body>
${body}
</body>
</html>`;
}

const MODULE = `<script type="module" src="/turbo-virtual.js"></script>`;
const CLASSIC = `<script src="/turbo-virtual-classic.js"></script>`;

const TURBO = `<script type="module" src="/turbo.js"></script>`;

const headHtml = (
  script = MODULE,
  turbo = TURBO,
): string => `<meta name="turbo-refresh-method" content="morph">
<meta name="turbo-refresh-scroll" content="preserve">
<style>
  body { font: 14px system-ui; margin: 1rem; }
  turbo-frame, turbo-virtual-list { display: block; }
  turbo-virtual-list:not([scroller]), .scroller { height: 600px; overflow-y: auto; }
  turbo-virtual-list > ul { list-style: none; margin: 0; padding: 0; }
  li, article { box-sizing: border-box; padding: 12px; border-bottom: 1px solid #ddd; }
  .placeholder { background: #f3f3f3; }
  .summary { margin: 0; padding: 8px 12px; background: #eef; }
  .footer { background: #fee; }
</style>
${turbo}
${script}`;

function fixturePage(params: URLSearchParams): string {
  const options = pageOptions(params);
  const lists = sectionHtml(options, 1) + (options.twin ? sectionHtml(options, 2) : "");
  const sections =
    options.scroller === "shared" ? `<div id="scroller" class="scroller">${lists}</div>` : lists;
  // First, as it counts for the URLs after it.
  const base = params.has("base") ? `<base href="/">\n` : "";
  const head = headHtml(
    params.has("blocking") ? CLASSIC : MODULE,
    params.get("turbo") === "0" ? "" : TURBO,
  );
  return documentHtml("turbo-virtual fixture", base + head, sections);
}

/** A frame reload's response. No `src`: Turbo rejects a frame that references itself. */
function fixtureFrame(params: URLSearchParams): string {
  const options = pageOptions(params);
  const n = params.get("list") === "2" ? 2 : 1;
  return `<turbo-frame id="${frameId(n)}">${hostHtml(options, n)}</turbo-frame>`;
}

function otherPage(params: URLSearchParams): string {
  const back = escapeHtml(`/?${params}`);
  return documentHtml("Another page", headHtml(), `<p><a href="${back}">Back to the list</a></p>`);
}

/** What `/admin` answers: the state of a list after the operation. */
export interface AdminReply {
  count: number;
  version: string;
  /** Row ids in server order. */
  keys: string[];
  /** `/rows` responses built and waiting. */
  held: number;
  /** Lookups asked for since the list was made, and those built and waiting. */
  lookups: number;
  heldLookups: number;
  /** Pages asked for with a validator, and of those the ones that had not changed. */
  conditional: number;
  unchanged: number;
  /** For each offset asked for while pages may be kept: how often, and with a validator. */
  kept: Record<string, { asked: number; conditional: number }>;
  html?: string;
}

class BadRequest extends Error {}

function release(list: List): void {
  list.holding = false;
  for (const send of list.held.splice(0)) send();
}

function indexOf(list: List, id: string | null): number {
  const index = list.items.findIndex((item) => keyOf(list, item) === id);
  if (index < 0) throw new BadRequest(`no row ${id}`);
  return index;
}

function add(list: List, at: number): string {
  const item = { n: ++list.seq, rev: 0 };
  list.items.splice(at, 0, item);
  return rowHtml(list, item);
}

/** Applies one operation and answers the list's state afterwards. */
function admin(params: URLSearchParams): AdminReply {
  const session = params.get("s") ?? "default";
  const kind = kindOf(params);
  let list = listFor(session, kind);
  const number = (name: string): number => Number(params.get(name));
  let html: string | undefined;

  const op = params.get("op");
  switch (op) {
    case "state":
      break;
    case "reset": {
      release(list);
      const count = params.has("n") ? number("n") : undefined;
      list = createList(kind, count, list.prefix);
      lists.set(`${session}/${kind}`, list);
      break;
    }
    case "move":
      list.items.splice(number("to"), 0, ...list.items.splice(number("from"), 1));
      break;
    case "remove":
      list.items.splice(indexOf(list, params.get("id")), 1);
      break;
    case "empty":
      list.items = [];
      break;
    case "bump": {
      const item = list.items[indexOf(list, params.get("id"))]!;
      item.rev++;
      html = rowHtml(list, item);
      break;
    }
    case "append":
      html = add(list, list.items.length);
      break;
    case "prepend":
      html = add(list, 0);
      break;
    case "insert":
      html = add(
        list,
        params.has("before")
          ? indexOf(list, params.get("before"))
          : indexOf(list, params.get("after")) + 1,
      );
      break;
    case "delay":
      list.delay = number("ms");
      break;
    case "holdlookups":
      list.holdingLookups = true;
      break;
    case "releaselookups":
      list.holdingLookups = false;
      for (const send of list.heldLookups.splice(0)) send();
      break;
    case "faillookups":
      list.lookupFailures = number("count");
      break;
    case "cacheable":
      list.cacheable = true;
      break;
    case "hold":
      list.holding = true;
      break;
    case "release":
      release(list);
      break;
    case "fail":
      list.failures = number("count");
      break;
    case "banner":
      list.banner = number("height");
      break;
    case "filter":
      list.q = params.get("q") ?? "";
      break;
    default:
      throw new BadRequest(`unknown op ${op}`);
  }

  const keys = keysOf(list);
  return {
    count: keys.length,
    version: versionOf(keys),
    keys,
    held: list.held.length,
    lookups: list.lookups,
    heldLookups: list.heldLookups.length,
    conditional: list.conditional,
    unchanged: list.unchanged,
    kept: structuredClone(list.kept),
    html,
  };
}

/**
 * Answers where rows are: an entry for each id in `locate`, which has one space between
 * them. Built now, even when sending is held.
 */
function locate(params: URLSearchParams, response: ServerResponse): void {
  const list = listFor(params.get("s") ?? "default", kindOf(params));
  const asked = params.getAll("locate");
  if (asked.length !== 1 || asked[0] === "") {
    throw new BadRequest("a lookup needs one locate parameter with the ids of rows");
  }
  for (const name of ["offset", "limit"]) {
    if (params.has(name)) throw new BadRequest(`a lookup has no ${name}`);
  }
  list.lookups++;
  let status = 200;
  let body = "";
  if (list.lookupFailures > 0) {
    list.lookupFailures--;
    status = 500;
  } else {
    const keys = keysOf(list, params.get("q") ?? "");
    const entries = asked[0]!.split(" ").map((key) => {
      const index = keys.indexOf(key);
      const where = index < 0 ? "data-missing" : `data-index="${index}"`;
      return `<data value="${escapeHtml(key)}" ${where}></data>`;
    });
    body = `<turbo-virtual-list count="${keys.length}" version="${versionOf(keys)}"><template data-turbo-virtual-locate>
${entries.join("\n")}
</template></turbo-virtual-list>`;
  }
  const respond = () => {
    // The client may have aborted while the response waited.
    if (!response.destroyed) send(response, status, body, "text/html");
  };
  if (list.holdingLookups) list.heldLookups.push(respond);
  else respond();
}

/** Answers a page of rows, built now even when sending is delayed or held. */
function rows(params: URLSearchParams, request: IncomingMessage, response: ServerResponse): void {
  if (params.has("locate")) return locate(params, response);
  const list = listFor(params.get("s") ?? "default", kindOf(params));
  const q = params.get("q") ?? "";
  let status = 200;
  let body = "";

  if (list.failures > 0) {
    list.failures--;
    status = 500;
  } else {
    const offset = Number(params.get("offset") ?? Number.NaN);
    const limit = Number(params.get("limit") ?? Number.NaN);
    // A server that shortened a page on its own would have the list take it for stale.
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000
    ) {
      throw new BadRequest(
        `offset ${params.get("offset")} or limit ${params.get("limit")} cannot be answered`,
      );
    }
    const keys = keysOf(list, q);
    // The rows in a template, so that those of a table stay whole.
    body = `<turbo-virtual-list count="${keys.length}" offset="${offset}" version="${versionOf(keys)}"><template data-turbo-virtual-list>
${rowsHtml(list, offset, limit, shapeOf(params), q)}
</template></turbo-virtual-list>`;
  }

  const headers: Record<string, string> = {};
  if (list.cacheable && status === 200) {
    // Fresh for an hour: only a client that asks each time hears of a row that has changed.
    const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
    headers["Cache-Control"] = "private, max-age=3600";
    headers["ETag"] = etag;
    const known = request.headers["if-none-match"];
    const at = (list.kept[params.get("offset") ?? "lookup"] ??= { asked: 0, conditional: 0 });
    at.asked++;
    if (known !== undefined) {
      list.conditional++;
      at.conditional++;
    }
    if (known === etag) {
      list.unchanged++;
      status = 304;
      body = "";
    }
  }
  const respond = () => {
    // The client may have aborted while the response waited.
    if (!response.destroyed) send(response, status, body, "text/html", headers);
  };
  if (list.holding) list.held.push(respond);
  else if (list.delay) setTimeout(respond, list.delay);
  else respond();
}

/** Answers a form: with a redirect to `to`, or else with a stream that changes nothing. */
function submit(params: URLSearchParams, response: ServerResponse): void {
  const to = params.get("to");
  if (to) send(response, 303, "", "text/html", { Location: to });
  else {
    const stream = `<turbo-stream action="remove" target="nothing"></turbo-stream>`;
    send(response, 200, stream, "text/vnd.turbo-stream.html");
  }
}

function send(
  response: ServerResponse,
  status: number,
  body: string,
  type: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

const scripts: Record<string, URL> = {
  "/turbo.js": new URL(
    "../../node_modules/@hotwired/turbo/dist/turbo.es2017-esm.js",
    import.meta.url,
  ),
  "/turbo-virtual.js": new URL("../../dist/turbo-virtual.bundle.js", import.meta.url),
};

/** Modules of the package that are not exported, built in memory for a test of one alone. */
const internals: Record<string, URL> = {
  "/internal/renderer.js": new URL("../../src/renderer.ts", import.meta.url),
};

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const params = url.searchParams;
  const script = scripts[url.pathname];
  // Read per request: the build may run after the server has started.
  if (script) return send(response, 200, await readFile(script, "utf8"), "text/javascript");

  const internal = internals[url.pathname];
  if (internal) {
    const { output } = await build({
      input: fileURLToPath(internal),
      output: { format: "esm" },
      write: false,
    });
    return send(response, 200, output[0].code, "text/javascript");
  }

  switch (url.pathname) {
    case "/turbo-virtual-classic.js": {
      const { output } = await build({
        input: fileURLToPath(scripts["/turbo-virtual.js"]!),
        output: { format: "iife", name: "TurboVirtual" },
        write: false,
      });
      return send(response, 200, output[0].code, "text/javascript");
    }
    case "/":
    case "/nested/list":
      return send(response, 200, fixturePage(params), "text/html");
    case "/frame":
      return send(response, 200, fixtureFrame(params), "text/html");
    case "/other":
      return send(response, 200, otherPage(params), "text/html");
    case "/export":
      return send(response, 200, "a,b", "text/csv", {
        "Content-Disposition": "attachment; filename=rows.csv",
      });
    case "/submit":
      return submit(params, response);
    case "/rows":
      return rows(params, request, response);
    case "/locate":
      return locate(params, response);
    case "/admin":
      return send(response, 200, JSON.stringify(admin(params)), "application/json");
    default:
      return send(response, 404, "not found", "text/plain");
  }
}

createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    const status = error instanceof BadRequest ? 400 : 500;
    if (status === 500) console.error(error);
    send(response, status, String(error), "text/plain");
  });
}).listen(PORT);

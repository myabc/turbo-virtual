import { readLocations, readPage } from "./list-markup.ts";
import {
  InconsistentLookupError,
  type LocateRequest,
  type Locations,
  sharesIndex,
} from "./locations.ts";
import type { Page, PageRequest, PageSource } from "./page-loader.ts";

/** The query parameters that the source sets, and takes out of any URL it is given. */
const RESERVED = ["offset", "limit", "locate"];

/**
 * The longest URL of a lookup, in bytes, before its keys are split over several requests.
 * A choice of how to batch, and no promise about what a server takes.
 */
const LOCATE_URL_LIMIT = 4096;

/** A copy of `url` without the parameters that the source sets itself. */
function endpoint(url: URL): URL {
  const copy = new URL(url);
  for (const name of RESERVED) copy.searchParams.delete(name);
  return copy;
}

/** Options of {@link HttpPageSource}. */
export interface HttpPageSourceOptions {
  /**
   * Where rows are looked up by their ids, as the `locate` attribute of a list gives it:
   * an empty string for the URL of the pages with its filters, or a URL of its own, which
   * then has to carry the filters itself. A relative one resolves against the document.
   * Without it, or with null, the source does not look rows up.
   */
  locate?: string | URL | null;
}

/**
 * Fetches pages of rows as HTML from a URL. Every answer has to be a `turbo-virtual-list`
 * element with `count`, `offset` and `version`, and the rows in its
 * `[data-turbo-virtual-list]`: the list's own component rendered again, or the rows in a
 * `template` with that attribute.
 *
 * With the `locate` option it also looks rows up by their ids. Such an answer is a
 * `turbo-virtual-list` with `count` and `version` and a
 * `template[data-turbo-virtual-locate]`, in which each row asked for has a
 * `<data value="…">` with either `data-index` or `data-missing`.
 */
export class HttpPageSource implements PageSource {
  readonly #src: URL;

  /**
   * Asks where rows are, in as few requests as their ids fit into. There only when the
   * `locate` option says where to ask.
   *
   * @throws Error when a response status is not a success.
   * @throws TypeError when a response is not an answer for the rows it was asked for.
   */
  readonly locate?: (request: LocateRequest) => Promise<Locations>;

  /**
   * @param src - URL that answers pages; a relative one resolves against the document. Its
   * `offset`, `limit` and `locate` parameters are not sent: the source sets its own.
   * @param options - Whether and where rows are looked up.
   */
  constructor(src: string | URL, options: HttpPageSourceOptions = {}) {
    this.#src = new URL(src, document.baseURI);
    const { locate } = options;
    if (locate === undefined || locate === null) return;
    // Before a URL is made of it: an empty one would be that of the document.
    const where = locate === "" ? this.#src : new URL(locate, document.baseURI);
    this.locate = (request) => locateAt(where, request);
  }

  /**
   * Requests `limit` rows from `offset`. The browser's HTTP cache is asked to check with
   * the server, so the validators of the endpoint have to cover the content of rows.
   *
   * @throws Error when the response status is not a success.
   * @throws TypeError when the response is not a page, or not the page asked for.
   */
  async load(request: PageRequest): Promise<Page> {
    const url = endpoint(this.#src);
    url.searchParams.set("offset", String(request.offset));
    url.searchParams.set("limit", String(request.limit));
    return readPage(await fetchHtml(url, request.signal), request);
  }
}

/** The HTML that `url` answers with, checked anew with the server. */
async function fetchHtml(url: URL, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, {
    headers: { Accept: "text/html" },
    cache: "no-cache",
    signal,
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  if (response.status === 204) throw new TypeError(`${url} answered without content`);
  return response.text();
}

/** The URL that asks `where` for `keys`: one parameter, with a space between them. */
function locateUrl(where: URL, keys: readonly string[]): URL {
  const url = endpoint(where);
  url.searchParams.set("locate", keys.join(" "));
  return url;
}

/** The length of a key as a query writes it. */
const size = (key: string): number => new URLSearchParams({ k: key }).toString().length - 2;

/**
 * Splits `keys` into runs whose URLs stay within {@link LOCATE_URL_LIMIT}, in their
 * order. A key that is too long for any URL is a run of its own.
 */
function batches(where: URL, keys: readonly string[]): string[][] {
  const empty = locateUrl(where, [""]).href.length;
  const runs: string[][] = [];
  let run: string[] = [];
  let length = empty;
  for (const key of keys) {
    // With the space that parts it from the key before.
    if (run.length > 0 && length + 1 + size(key) > LOCATE_URL_LIMIT) {
      runs.push(run);
      run = [];
      length = empty;
    }
    length += size(key) + (run.length > 0 ? 1 : 0);
    run.push(key);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/**
 * Looks `request.keys` up at `where`, which stays the same for every part. Each part is
 * checked against the keys it was asked for before the parts are held against each other.
 *
 * @throws InconsistentLookupError when parts that are each well formed cannot be of one
 * order: nothing of any of them is then to be believed.
 */
async function locateAt(where: URL, request: LocateRequest): Promise<Locations> {
  // One part that fails ends the others: the lookup has failed whole.
  const parts = new AbortController();
  const signal = AbortSignal.any([request.signal, parts.signal]);
  const { hostId } = request;
  let answers: Locations[];
  try {
    answers = await Promise.all(
      batches(where, request.keys).map(async (keys) =>
        readLocations(await fetchHtml(locateUrl(where, keys), signal), { keys, hostId }),
      ),
    );
  } catch (error) {
    parts.abort();
    throw error;
  }

  const [first, ...rest] = answers;
  if (!first) throw new TypeError("A lookup needs the id of a row");
  if (rest.some((part) => part.version !== first.version)) {
    throw new InconsistentLookupError("version");
  }
  if (rest.some((part) => part.count !== first.count)) throw new InconsistentLookupError("rows");
  const { count, version } = first;
  const positions = answers.flatMap((part) => part.positions);
  const locations: Locations = { count, version, positions };
  // Parts of one order cannot have two rows at one index. An answer in one part is left
  // for whoever knows the version that was asked of: under another one, that is what the
  // answer is to be refused for.
  if (rest.length > 0 && sharesIndex(locations)) throw new InconsistentLookupError("rows");
  return locations;
}

import { readPage } from "./list-markup.ts";
import type { Page, PageRequest, PageSource } from "./page-loader.ts";

/** The query parameters that the source sets, and takes out of any URL it is given. */
const RESERVED = ["offset", "limit", "locate"];

/** A copy of `url` without the parameters that the source sets itself. */
function endpoint(url: URL): URL {
  const copy = new URL(url);
  for (const name of RESERVED) copy.searchParams.delete(name);
  return copy;
}

/**
 * Fetches pages of rows as HTML from a URL. Every answer has to be a `turbo-virtual-list`
 * element with `count`, `offset` and `version`, and the rows in its
 * `[data-turbo-virtual-list]`: the list's own component rendered again, or the rows in a
 * `template` with that attribute.
 */
export class HttpPageSource implements PageSource {
  readonly #src: URL;

  /**
   * @param src - URL that answers pages; a relative one resolves against the document. Its
   * `offset`, `limit` and `locate` parameters are not sent: the source sets its own.
   */
  constructor(src: string | URL) {
    this.#src = new URL(src, document.baseURI);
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
    const response = await fetch(url, {
      headers: { Accept: "text/html" },
      cache: "no-cache",
      signal: request.signal,
    });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    if (response.status === 204) throw new TypeError(`${url} answered without a page`);
    return readPage(await response.text(), request);
  }
}

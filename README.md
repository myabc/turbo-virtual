# turbo-virtual

**A list of 10,000 rows doesn't need 10,000 rows in the DOM.** `<turbo-virtual-list>` keeps only the rows near the viewport mounted, and fetches the others as pages of server-rendered HTML as the reader scrolls. When Turbo morphs the page or a frame, the reader keeps their place and their focus.

This is list virtualization, also called windowing, brought to server-rendered applications. In a single-page application, data is the source of truth, and the list redraws itself when the data changes. With Hotwire, HTML and the DOM are the source of truth. This project bridges the two: you keep rendering rows on the server with the same partial, and [TanStack Virtual](https://tanstack.com/virtual), the best-in-class library for the job, works out which rows belong in the DOM.

HTML still goes over the wire, and HTML attributes still say what the list should do: how many rows there are (`count`), a `version` of their order, and the URL that serves pages of rows (`src`). The page is never sent the ids of all rows: the list learns which row is where from the pages it loads. Between Turbo's visits and morphs, the element takes over fetching rows and updating the list.

Despite the name, the package does not depend on Turbo. Its only runtime dependency is `@tanstack/virtual-core`, and the list works on a page without Turbo too. But it is built to make virtualization play well with Turbo, and with morphing above all.

Work in progress. Tested with Turbo 8.0.23 in Chromium, Firefox and WebKit.

On a page with Turbo, it requires Turbo 8.0.23 or a later 8.x. Older versions are not supported.

## Playground

To try the element, clone this repository and start the playground, a mailbox of 10,000 messages. It takes Node 24.2 or later and [pnpm](https://pnpm.io/installation).

```sh
pnpm install
pnpm run playground
```

Then open <http://127.0.0.1:4610>. Each page shows one thing the element does: changes to the list while you read, a Turbo Frame, a list that is out of date, a page without Turbo, a log that opens at its end. See [what to try on each page](playground/README.md).

## Install

```sh
npm install turbo-virtual
```

To use a version that is not released yet, install it from git or from a checkout. npm builds `dist/` during a git install, and `npm install` does in a checkout; both take Node 24.2 or later. pnpm refuses a git install until the package may run its build: add the key that its error names to `allowBuilds` in your `pnpm-workspace.yaml`.

```sh
npm install github:myabc/turbo-virtual
```

```sh
npm install --prefix ../turbo-virtual
npm install ../turbo-virtual
```

Importing the package defines the element:

```js
import "turbo-virtual";
```

There are two builds, both ES modules:

| Import                 | File                           | For                                                                                        |
| ---------------------- | ------------------------------ | ------------------------------------------------------------------------------------------ |
| `turbo-virtual`        | `dist/index.js`                | Bundlers. Imports `@tanstack/virtual-core` 3.22.2, which npm installs along with it.       |
| `turbo-virtual/bundle` | `dist/turbo-virtual.bundle.js` | Browsers without a bundler, for example with an import map. One file that imports nothing. |

The package does not import Turbo. It uses `window.Turbo`, which Turbo sets itself.

## Markup

```html
<turbo-virtual-list
  src="/inbox/rows"
  count="3"
  version="9f2c"
  locate
  page-size="32"
  estimated-height="88"
>
  <p>3 items</p>
  <ul id="inbox_rows" role="list" data-turbo-virtual-list>
    <li id="card_12">First card</li>
    <li id="card_7">Second card</li>
  </ul>
  <template data-turbo-virtual-placeholder>
    <li class="skeleton"></li>
  </template>
</turbo-virtual-list>
```

```css
turbo-virtual-list {
  display: block;
  height: 600px;
  overflow-y: auto;
}

turbo-virtual-list > ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
```

- The child with `data-turbo-virtual-list` is the list, and its children are the rows. Any tags except tables work where rows are direct children of the list: `ul > li`, `ol > li`, `div > article`.
- Give the list an `id` that stays the same when Turbo morphs the page or the frame; see [Refreshes](#refreshes).
- A row's key is its `id`, without whitespace, as an HTML `id` has to be.
- Render the first page of rows inline, or the last page with `anchor="end"`, so that the reader sees rows at once. Say with `offset` where the inline rows begin when that is not at the start. Rows that are not inline are fetched from `src`.
- The template is optional. Its first element stands in for a row that is still loading; the element sets its height. Without a template, an empty element with the rows' tag is used.
- Other children of the element are yours, and Turbo morphs them as usual.

When something required is missing or malformed, the element says so on the console and leaves the markup as it is.

## Attributes

| Attribute           | Default                                   | Meaning                                                                                                                                                                                                                    |
| ------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src`               | required                                  | URL that answers pages of rows. Another `src` is another list: it opens afresh, and the reader's place is not kept.                                                                                                        |
| `count`             | required                                  | Number of all rows in the list: a whole number, 0 or more, and at most 1,000,000.                                                                                                                                          |
| `version`           | required                                  | Opaque token, not empty, that changes when the order or the membership of the list changes.                                                                                                                                |
| `offset`            | `0`                                       | Zero-based index of the first row in the markup. Needed where the inline rows do not begin the list, as with `anchor="end"`.                                                                                               |
| `locate`            | off                                       | Has rows looked up by their ids: empty for the URL in `src`, or a URL of its own. See [Looking rows up](#looking-rows-up).                                                                                                 |
| `page-size`         | `32`                                      | Rows per page, sent as `limit`. Your server has to answer that many.                                                                                                                                                       |
| `estimated-height`  | `88`                                      | Height in px assumed for a row that has not been measured.                                                                                                                                                                 |
| `anchor`            | `start`                                   | `start` or `end`: the edge where the list opens. A reader at that edge stays there when a refresh adds rows.                                                                                                               |
| `scroller`          | the element                               | CSS selector of the ancestor that scrolls, or `window` for the page.                                                                                                                                                       |
| `pin`               | `:focus-within, [data-turbo-virtual-pin]` | CSS selector of rows that stay in the DOM wherever the reader scrolls. It replaces the default, so repeat `:focus-within` to keep the focused row in the DOM, and `[data-turbo-virtual-pin]` for rows with that attribute. |
| `announce-position` | off                                       | Boolean. Writes the position of rows as ARIA attributes; see [Accessibility, unverified](#accessibility-unverified).                                                                                                       |
| `recover`           | off                                       | `auto` has the list refresh itself when it is out of date. Off, it only fires `turbo-virtual:stale`. See [When the list is out of date](#when-the-list-is-out-of-date).                                                    |

Changes to `src`, `count`, `version`, `locate`, `pin` and `announce-position` take effect at once. `recover` is read when the list goes stale, and again when a refresh that had to wait is made. A new `count` or `version` counts as a refresh, as a morph brings them. Set `page-size`, `estimated-height`, `anchor` and `scroller` in the server's markup; the element does not watch them.

The element writes `count` and `version` itself when [`refresh()`](#refreshing-without-turbo) has brought another order, so that the attributes say what the list has.

### Migrating from `keys`

Earlier versions took the ids of all rows in a `keys` attribute. That is gone, and so are the `keys` property and the `X-Turbo-Virtual-Version` header:

- Replace `keys="…"` with `count="…"`, and add `offset` where the inline rows do not begin the list. An element that still has `keys` says so on the console and does not start.
- Wrap what `src` answers as the [server contract](#server-contract) says, and read `limit` as well as `offset`. A response of bare rows counts as a failure.
- Add `locate`, and answer it, where the application calls `reveal()` for rows that may not be loaded, or keeps editors open through refreshes.
- A script that set `keys` and `version` to follow the server calls [`refresh()`](#refreshing-without-turbo) instead.
- A script that read `list.keys.length` reads `list.count`. The ids of all rows are no longer anywhere in the page: code that went through them has to ask the server.
- A custom `source` answers `{ rows, count, offset, version }`, and can take a `locate` function: see [A page source of your own](#a-page-source-of-your-own).
- Deploy the markup, the endpoint and the script together. The new element does not start on markup with `keys`, and takes an answer of bare rows for a failure, so a page that was loaded before the deploy has to be reloaded.

## Server contract

The element requests `src` with `offset` and `limit` added, and expects those rows in an element that says which list they are of:

```http
GET /inbox/rows?offset=32&limit=32
Accept: text/html
```

```http
HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8

<turbo-virtual-list count="10000" offset="32" version="9f2c">
  <template data-turbo-virtual-list>
    <li id="card_40">…</li>
    <li id="card_41">…</li>
    <!-- and the other 30 rows that were asked for -->
  </template>
</turbo-virtual-list>
```

- `offset` is the zero-based index of the first row, and `limit` the number of rows. Answer exactly `limit` rows, or fewer only where the list ends. Validate both: a server that shortens a page on its own has the list take it for out of date.
- Past the end, answer no rows, with the `offset` that was asked for and the `count` and `version` as they are.
- `count`, `offset` and `version` are required on the answer. `count` and `version` are what the element's attributes would be for the same server state: all three come from one read of the data, so that they are of one order.
- The rows are in a `template` with `data-turbo-virtual-list`, or in the list element itself: the answer can be the same component that renders the list in the page. Only rows, whitespace and comments may be in it. Render rows as in the page, each with its `id`.
- The answer can be a whole document. The element takes the one outermost `turbo-virtual-list` in it when that has no `id`. When it has one, or when there are several, the element takes the one with the `id` of the list in the page, and the answer fails when there is none, or more than one. So a component that is answered with an `id` gets the same `id` as in the page. A list inside the rows of another is never taken.
- `version` must change when rows are added, removed or reordered. For one `src`, two answers with the same version have the same count and the same row at every index. It need not change when only the content of a row does: every refresh fetches the visible rows again. It must not change on every response.
- The order needs a tie-breaker. Rows that sort equal, such as two with the same timestamp, must come in the same order every time, or a row turns up on two pages and another on none. Sort by a unique column last.
- `offset`, `limit` and `locate` are the element's own query parameters. It takes them out of `src` before it adds its own, so a `src` cannot use these names for something else.
- Pages are requested with `cache: "no-cache"`: the browser may keep an answer, but asks the server each time whether it still holds. An `ETag` or `Last-Modified` on the endpoint therefore has to cover the content of the rows, and not only their order.
- A status other than 2xx, or an answer that is not of this form, counts as a failure. The placeholders stay, and `turbo-virtual:error` is fired.

### Looking rows up

With the `locate` attribute, the element can ask where rows are without loading them. It does so for two things: `reveal()` of a row that it has not seen, and a refresh that changes the order while a row is pinned or has focus, whose new place it has to know to keep it. Without `locate`, such a `reveal()` answers `null`, and such a refresh [waits](#a-refresh-that-waits).

```http
GET /inbox/rows?locate=card_31%20card_9000
Accept: text/html
```

```http
HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8

<turbo-virtual-list count="10000" version="9f2c">
  <template data-turbo-virtual-locate>
    <data value="card_31" data-index="2"></data>
    <data value="card_9000" data-missing></data>
  </template>
</turbo-virtual-list>
```

- `locate` has the ids, with a space between them. A lookup has neither `offset` nor `limit`.
- Answer one `<data>` for each id that was asked for, and no other: with `data-index`, its zero-based index, or with `data-missing` when the list has no such row.
- `count` and `version` are of the same read of the data as the indexes.
- With an empty `locate` attribute the lookup goes to the URL in `src`, with its other parameters, so the same filters apply. A `locate` with a URL of its own has to carry the filters itself. The attribute is read for each lookup, so a change holds from the next one on.
- Many ids are split over several requests, so that no URL gets too long. The answers have to be of one version.
- A lookup that fails fires `turbo-virtual:locate-error`. A lookup that answers with another version than the list has means that the list is out of date, as a page with another version does.

### When the list is out of date

A page or a lookup with another version, or with the same version and another count, or with other rows than the list has seen at those indexes, means that the list is stale. The element then fires `turbo-virtual:stale`, once, and leaves the rest to you. It goes on showing the rows it has, but takes in no page of another order, and `reveal()` answers `null`, as any row may have moved or gone.

Refresh the list when it suits your application, for example when no form is being submitted. For a list in a `turbo-frame` with a `src` and `refresh="morph"`:

```js
document.addEventListener("turbo-virtual:stale", (event) => {
  event.target.closest("turbo-frame[src]")?.reload();
});
```

For a list in a page that [refreshes by morphing](#refreshes):

```js
document.addEventListener("turbo-virtual:stale", () => {
  Turbo.visit(location.href, { action: "replace" });
});
```

Once a refresh has brought the new `count` and `version`, the list is up to date again, with the reader still in place. One that brings the same `count` and `version` may be right, or may be from before the change. The element then requests the rows in view again, and asks once more for what showed the list to be stale. Only that answer tells whether the list is up to date: a page in view that fits does not.

The event is not fired again for a refresh that fails, or that brings the same `count` and `version` while the pages still differ. Read `list.stale` to tell whether your refresh has helped: it is `true` for as long as the list is known to be out of date. After a refresh that brings the same `count` and `version`, the element asks once more for what showed the list to be stale, the page or the whole lookup, and `list.stale` turns `false` only when that answer fits. No other page counts for it, wherever the reader is by then, and the answer also has to agree with the rows that the list knew when it went stale. If the answer contradicts the list again, or another page or lookup does while it is on its way, the list stays stale until another refresh. A call of `refresh()` meanwhile comes first: the element asks once it has ended. If asking fails, is cut short as the element is taken out of the document, or the list can no longer look rows up, `retry()` asks again.

When it was the list element itself that stated what cannot be, such as another `count` with the same `version`, nothing is asked: the list is up to date once the element states a `count` and `version` that fit, or once a refresh brings another `version`. A `refresh()` that brings the same `version` does not help, nor does another `source`.

A `reveal()` that is called meanwhile waits for that answer, without moving the reader, and answers `null` when the list stays stale.

If the contract does not hold, each refresh can bring another stale list, and the list can refresh repeatedly.

#### `recover="auto"`

With this attribute the element fires the same event and then refreshes by itself, unless a listener cancels the event. It reloads the closest `turbo-frame` that has a `src`, or else has Turbo visit the current URL again with the action `replace`. It needs Turbo: on a page without it, the element only fires the event.

A page refresh waits while Turbo has a visit or a form submission under way, and a frame's while that frame is loading or a form is being submitted. Turbo does not say directly what it is doing, so the element infers it from Turbo's events, and gets it wrong in these cases:

- **Confirmation dialogs with a form.** While your own dialog for `data-turbo-confirm` is open (`Turbo.config.forms.confirm`), a page refresh waits. Submitting any other form ends that wait, also a `<form method="dialog">` inside that dialog. The refresh can then cancel the submission that the reader has just confirmed.
- **Declined confirmations.** After the reader has declined in a dialog of your own, a page refresh waits until the next visit or submission.
- **A visit that starts before the page has finished loading.** The first `turbo:load` of the page is taken for the end of that visit, and a refresh can cancel it.
- **Several frames.** A page refresh reloads frames with `refresh="morph"`. It does not wait for one that is loading, and cancels that request.
- **Paused renders.** If you pause `turbo:before-render` or `turbo:before-frame-render` for more than 10 seconds, the element takes the render for abandoned, and a refresh can come in between. A response whose body never ends can hold a refresh up without limit.
- **Downloads.** After a visit that turns out to be a download, a page refresh waits for up to a minute, as the element cannot tell it from a page that is still loading.
- **What started earlier.** The element follows Turbo from when the first list with `recover="auto"` starts. It does not know of a visit or a submission that was under way by then.

Where forms, confirmation dialogs, paused renders or several frames are in play, leave the attribute out and handle `turbo-virtual:stale` in your application, which knows what it is doing.

### Refreshes

The reader's place is kept when Turbo morphs. For page refreshes, add this to the `head`:

```html
<meta name="turbo-refresh-method" content="morph" />
<meta name="turbo-refresh-scroll" content="preserve" />
```

For a list in a frame, add `refresh="morph"` to the `turbo-frame`.

Focus is kept too. When a refresh removes the row that has focus, focus goes to the next row that is still in the list, or else to the one before: to that row, or to the first focusable element in it when the row is not focusable itself.

A row that has focus is updated like any other. The field that has focus, an `input` that is not a button, a `textarea`, a `select` or a `contenteditable` element, keeps its value, its selection and its content, so a refresh does not write over what the reader is typing. When an update removes or disables the element that has focus, focus goes to what is in its place, or else to the row or the first focusable element in it. See [Known limits](#known-limits) for what this does not cover.

A refresh brings an order that the list has not seen. The reader's place is kept by the row at the top of the view where the new pages or a [lookup](#looking-rows-up) say where it now is, and otherwise by its neighbors or its index. When the element has taken a refresh over, it fires `turbo-virtual:refreshed`.

#### A refresh that waits

A row that is pinned or has focus must not be lost to a refresh: the reader may be typing in it. When the order changes, the element has to know where such a row now is, from the pages it reads or from a lookup. Where it cannot find that out, because the list has no `locate` or the lookup has failed twice, the refresh waits and the list stays as it was:

- Without `locate`, the refresh is taken over once nothing is pinned or focused that it cannot place: when the reader leaves the field, or the application takes `data-turbo-virtual-pin` away. That can be never. While it waits, rows that are not loaded stay placeholders, as pages of the old order are no longer to be had.
- After a lookup has failed twice, `turbo-virtual:locate-error` is fired, the `count` and `version` attributes say again what the list has, and `retry()` asks again. A later refresh does so too.

Keep Save and Cancel working while a refresh waits: they are what ends the wait. For editors that stay open for long, give the list `locate`.

A list that Turbo morphs needs a stable `id` on the list element, the child with `data-turbo-virtual-list`. Turbo pairs elements by their ids. Without one it can replace the list element instead of morphing it, for example when a row has moved to another list on the page. The element then starts over with the new list, the reader's place is lost, and the element says so once on the console.

The list element, the child with `data-turbo-virtual-list`, takes over the attributes that the server sends, such as `class`. Attributes that only a script has added to it are removed, as in any morph, but without a `turbo:before-morph-attribute` event to prevent that.

## Methods and properties

| Member                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reveal(key, options?)` | Scrolls to a row and waits until its content is in the DOM. Options: `align` is `"start"` (default), `"center"` or `"end"`; `focus: true` focuses the row, or the first focusable element in it when the row is not focusable itself. A row that the list has not seen is looked up first, which takes [`locate`](#looking-rows-up). Answers a promise of the row, or of `null` when the row is not in the list, could not be found or loaded, or something else came first, such as the reader scrolling or pressing a key. An event that began before the call does not count, so `reveal()` can be called from a `keydown` or `pointerdown` listener. While a refresh has the rows fetched again, the answer can be a row that still has its content from before the refresh. It then takes its new content as any other row in view does. While the list is known to be out of date, no row is answered, not even one in view, and the reader is not moved: the answer is `null` at once, so call again after your refresh. Only while a refresh is under way, or the element is [asking again](#when-the-list-is-out-of-date) for what showed the list to be stale, does the promise wait for that. So it is in a list without rows, and for a row that cannot be shown while a refresh waits for a pinned row to be found or let go of. Without `locate`, a row that the list has not seen is answered only when a refresh that is under way brings it. With `recover="auto"` the promise waits for the element's refresh and answers by the new order, or `null` when `turbo-virtual:stale` is canceled, or the refresh does not help or takes more than 10 seconds. |
| `retry()`               | Requests failed pages again, once their rows are near the viewport. Also asks again for rows that a [refresh that waits](#a-refresh-that-waits) could not look up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `invalidate(key?)`      | Has a row fetched again when it is next needed, or every row without a key. A row in view stays as it is until its new content arrives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `source`                | Where pages come from. Set it to fetch rows in another way; see [A page source of your own](#a-page-source-of-your-own).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `refresh()`             | Reads the rows in view anew and takes over the order they are of, without Turbo. Answers a promise of `{ status }`; see [Refreshing without Turbo](#refreshing-without-turbo).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `count`                 | Read-only. The number of all rows in the list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `version`               | Read-only. The version of the order that the list has, or `null` before it has started.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `place`                 | Read-only. The top visible row as `{ key, offset }`, with `offset` the px it is scrolled past, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `stale`                 | Read-only. Whether the list is known to be [out of date](#when-the-list-is-out-of-date).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

```js
const list = document.querySelector("turbo-virtual-list");
const row = await list.reveal("card_31", { align: "center", focus: true });
```

### Refreshing without Turbo

`refresh()` has the list follow the server without a morph: on a page without Turbo, or when a script knows that the list has changed.

```js
const { status } = await list.refresh();
```

It reads the page of rows at the reader's place, takes over the `count` and the `version` that come with it, writes both to the element's attributes, and fetches the rows in view again. The reader's place, focus and pinned rows are kept as in a morph. The promise answers with one of four statuses:

| `status`         | Meaning                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `"committed"`    | The list is as the source has it now. Also when nothing had changed.                                                    |
| `"superseded"`   | A later refresh, another `source`, another `src` or another list came first. That one answers for the list.             |
| `"disconnected"` | The element was not in the document, or left it before the refresh was done.                                            |
| `"failed"`       | The page could not be read or did not fit, or rows that must not be lost could not be looked up. The list is as it was. |

Of two calls the later one counts, in whatever order their answers come. A call can stay pending for as long as a [refresh waits](#a-refresh-that-waits) for a row to be let go of, so do not make Save or Cancel wait for it.

### A page source of your own

`source` takes an object with `load({ offset, limit, signal })`, which answers a promise of `{ rows: [{ key, html }], count, offset, version }`:

- `offset` is the zero-based index of the first row wanted, and `limit` is the list's `page-size`. `signal` is aborted when the page is no longer wanted. A rejected promise counts as a failure.
- `key` is the row's `id`, without whitespace.
- `html` is the whole row element, with its own tag and that `id`. A page with a row that has no element, or another `id`, counts as a failure.
- `count` is the number of all rows, and `offset` the one that was asked for, also where no row is left there.
- `version` is what the list's `version` attribute is for the same server state: a string that is not empty. A page with another version counts as stale. A page without one counts as a failure.
- `rows` are in list order. A page with fewer rows than `limit` counts as stale, unless the list ends there.

A source can also have `locate({ keys, signal })`, which answers a promise of `{ count, version, positions }`, with one of `{ key, index }` or `{ key, missing: true }` for each key that was asked for. It is optional: a source with `load` alone serves a list that is scrolled, and whose refreshes [wait](#a-refresh-that-waits) for rows they cannot place.

A source of your own stays in place when `src` changes: the list opens afresh, and asks the same source for its rows. Have the source read `src` if that says which rows to load, as below. Setting `source` to another object is a new source for the same list: what was loaded is asked for again.

`src` is still required. The default source is an `HttpPageSource`, which the package exports so that yours can wrap it. `new HttpPageSource(src)` loads pages; `new HttpPageSource(src, { locate })` also looks rows up, with `locate` as the attribute has it: `""` for the URL in `src`, or a URL of its own.

```js
import { HttpPageSource } from "turbo-virtual";

const http = () =>
  // Read each time, as a refresh can change them.
  new HttpPageSource(list.getAttribute("src"), { locate: list.getAttribute("locate") });

list.source = {
  async load(request) {
    const page = await http().load(request);
    console.log(`${page.rows.length} rows from ${request.offset} of ${page.count}`);
    return page;
  },
  // Read each time, and there only while the list has `locate`: a source without it is
  // not asked. Leave it out altogether for a source that cannot look rows up.
  get locate() {
    return list.hasAttribute("locate") ? (request) => http().locate(request) : undefined;
  },
};
```

### Exports

The package exports the classes `TurboVirtualListElement` and `HttpPageSource`, and the types `RevealOptions`, `RevealAlign`, `Place`, `PageSource`, `PageRequest`, `Page`, `PageRow`, `HttpPageSourceOptions`, `LocateRequest`, `Locations`, `RowLocation`, `RefreshResult`, `RefreshDetail`, `StaleDetail`, `LoadErrorDetail` and `LocateErrorDetail`. Importing it also tells TypeScript what `querySelector("turbo-virtual-list")` finds, and what `event.detail` is for the events below.

## Events

The events are fired on the element and bubble.

| Event                        | Cancelable | `detail`                                                                                                                                 |
| ---------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `turbo-virtual:stale`        | yes        | `{ reason }`: `"version"` for an answer with another version, `"rows"` for one with another count or other rows.                         |
| `turbo-virtual:error`        | no         | `{ offset, error }`: the offset of the page that failed, and what was thrown.                                                            |
| `turbo-virtual:locate-error` | no         | `{ keys, error }`: the ids that could not be looked up, and what was thrown. Once for a lookup, however many requests it was split into. |
| `turbo-virtual:refreshed`    | no         | `{ count, version }`: what the list has, once it has taken over a refresh, by a morph or by `refresh()`.                                 |

See [When the list is out of date](#when-the-list-is-out-of-date) for what to do on `turbo-virtual:stale`. Canceling it matters only with `recover="auto"`, where it prevents the refresh.

Instead of refreshing through Turbo, you can also call [`refresh()`](#refreshing-without-turbo).

## What your application must provide

- **Stable, unique row ids.** The same row keeps its `id` across refreshes. The reader's place cannot be kept without that.
- **Rows that are not a `form` themselves.** Put the form inside the row. The controls of a form stand by their names in the place of its own properties and methods, so one named `id`, `contains` or `matches` breaks the list. When a row is a form, the element warns once on the console.
- **Rows without vertical margins.** Use padding or borders for the space between rows. The element uses the top margin of rows, and the vertical padding and `min-height` of the list, for the space of rows that are not in the DOM.
- **A scroller with a limited height**, such as the CSS above. The element is `display: inline` until your CSS says otherwise. As its own scroller it then has no height and counts as hidden: only the rows in the markup show, no others are loaded, and a warning on the console says so. Give it `display: block` with an outer scroller too.
- **List semantics.** The element adds no roles. Keep `role="list"` on a list styled with `list-style: none`.

## Known limits

- Without Turbo, the list still windows, fetches and reveals rows, and follows the server when a script calls `refresh()`. But an update of a row in the DOM then replaces the row's contents: its child elements are built anew, so listeners on them are lost, and changes to the attributes of the row element itself are ignored until the row is next put in the DOM. A row is left alone while one of its controls has focus. If the list renders while a field has focus, updates wait until focus leaves the row, even if Shift+Tab moves focus to the row itself. Without that render, the next update can replace the field and discard the draft while the row itself has focus. To keep the draft in either case, put `data-turbo-virtual-pin` on the row while it is being edited. And `recover="auto"` cannot refresh the list.
- Turbo Streams that target the list or its rows are not supported yet. At the next render, a row that a stream appended is removed, one that it removed is back, and one that it replaced is morphed back to the HTML the element holds, unless the row has `data-turbo-virtual-pin`. A change to a row that stays, as by `update` or by `replace` with `method="morph"`, lasts at most until the row leaves the DOM.
- CSS `gap` on the list, and `margin-top` or `margin-bottom` on rows, are not supported, as the element does not count them in the height of the list. Use padding inside the rows. For such a margin, also a negative one that makes the borders of rows overlap, the element warns once on the console.
- `anchor="end"` works only when the element is its own scroller. With `scroller` set, it logs an error and behaves as `anchor="start"`.
- A row with `data-turbo-virtual-pin` is not updated while it is in the DOM. After the attribute is removed, the row is updated at the next render, as when the reader scrolls or a refresh comes, if the server's HTML for it has changed since it was last updated. If not, the row is left as it is, with what was changed in it. Other selectors in `pin` only keep rows in the DOM. The attribute does not keep a row in the DOM by itself: with a `pin` of your own, repeat `[data-turbo-virtual-pin]` in it.
- If a script moves a list into a same-origin iframe, the parent page's Turbo cannot see which field has focus inside the frame. The edited row waits for focus to leave it before updating, just as it does without Turbo. Other rows still update as usual.
- Rows are updated by a Turbo morph, with what that means for forms: see [Form Fields](https://github.com/bigskysoftware/idiomorph#form-fields) in Idiomorph's README. Only the field that has focus keeps its value. Other fields of the same row, and a group of radio buttons, take the server's state, so put `data-turbo-virtual-pin` on a row with more than one field while it is being edited. A field needs a stable `id` and a stable place in its row, or what the reader typed can end up in another control or be lost.
- A field that had focus during an update keeps what it shows, also after focus has left it, until the server sends its row changed again.
- What a script adds to a row, such as the `tabindex="0"` of a roving tabindex, is morphed away at the next update of that row, whether the row has focus or not. Render it on the server, pin the row, or cancel `turbo:before-morph-attribute` for it.
- When an update leaves nothing in the row that can take focus, focus is where the browser puts it, usually on `body`.
- Focus that a listener moves to another row while rows are being updated, as from `turbo:before-morph-element`, is not followed: if that row's update then takes the focus, it goes back to the row that had it before, or is left to the browser.
- A row that is not pinned loses what is not in its server HTML when it leaves the DOM, such as text typed into it or changes made by a script.
- `src` is required, also when every row is inline, and it has to answer for every row, also for those in the initial markup. Rows that leave the DOM are kept only up to a limit, and are fetched again when the reader comes back to them; if `src` does not answer, placeholders stay in their place.
- The server contract must hold, or the list goes stale again and again, and with `recover="auto"` refreshes repeatedly: the `version` of a page must equal the `version` attribute of the same server state, a page must have the `limit` rows that were asked for, and `version` must not change on every response.
- `recover="auto"` cannot always tell what Turbo is doing, and its refresh can then cancel a visit, a form submission or the load of a frame; see [`recover="auto"`](#recoverauto).
- For the page as scroller, use `scroller="window"`. A selector that matches `html` or `body` means the window too. A page whose `body` element is itself the scroll container is not supported.
- CSS `zoom` is supported when it is on the element that scrolls or on an ancestor of it, in browsers that have [`currentCSSZoom`](https://developer.mozilla.org/en-US/docs/Web/API/Element/currentCSSZoom). With `scroller="window"`, and with a `zoom` between an outer scroller and the list, reveals and the reader's place are off. The zoom of the browser itself is not CSS `zoom`.
- When content above the element, inside an outer scroller, changes height outside a refresh, the element notices only at its next render.
- A list that is hidden with `display: none` inside an outer scroller that stays visible is not detected as hidden.
- While `announce-position` is on, it overwrites `aria-setsize` and `aria-posinset` from the server.
- With two lists in one scroller, a newer `reveal()` or restore of the reader's place in one list ends a pending one in the other.
- The reader's place is not kept when a frame is replaced without morphing, or on back and forward navigation. A page that Turbo restores from its cache opens with the rows that were in the DOM and fetches them anew by where the reader is. A pinned row among them is kept as the element it is, out of sight, until the list knows where it goes: from a page that has it, or with [`locate`](#looking-rows-up) from a lookup at the start. What was typed in it is there as far as the browser's copy of the page has it. A pinned row that a lookup says is gone is taken out. An element that a script takes out of the document and puts back keeps its rows, and takes a `count` or `version` that was changed meanwhile as a refresh.
- The list does not know which rows it has not loaded. When a refresh removes the row at the top of the view and neither a page nor a lookup says so, the reader's place is kept by index, which can be a few rows off. With `locate` the element is told that the row is gone, and goes to its neighbor.
- A list has at most 1,000,000 rows, which guards memory only. Browsers limit how high an element can be much earlier: 33,554,428 px in Chromium and WebKit, and 17,895,697 px in Firefox, as measured with Playwright 1.66. That is about 380,000 rows of 88 px in Chromium and WebKit, and about 200,000 in Firefox. A list whose rows add up to more cannot be scrolled to its end, and in Firefox it can lose its height altogether. The element does not detect that.
- Tables (`tbody > tr`) and grids are not supported.
- Drag and drop, selection and grouped lists are left to the application.

## Accessibility, unverified

`<turbo-virtual-list>` can tell assistive technology where each row stands in the whole list. With the `announce-position` attribute, rows get `aria-setsize` and `aria-posinset`, and placeholders `aria-hidden="true"`. No screen reader has been tried with it, so it is off by default.

To check, start the [playground](#playground), and open both pages in Safari with VoiceOver on (Command-F5):

- Without the attributes: <http://127.0.0.1:4610/live>
- With them: <http://127.0.0.1:4610/live?announce=1>

Move through the rows with VoiceOver (Control-Option-Right Arrow, or Tab), far enough that new rows are loaded, and compare the two pages:

- Is each row announced as "N of 10,000", with N its place in the whole list and not among the rows in the DOM?
- Are placeholders skipped? They show while rows load. To hold that state, set "Rows answer" to "when released", press "Apply", and scroll a long way; "Release held rows" lets the rows arrive.

The default stays off until the result is recorded here.

Result: not yet checked.

## Development

```sh
pnpm install
pnpm --dir playground install
pnpm exec playwright install
pnpm run check
```

`pnpm run check` lints, checks formatting and types, builds, and runs the unit and browser tests. The linter reads types, those of the playground too, which is why its packages are installed. For one browser test file, run `pnpm run test:browser refresh.spec --project=chromium`.

To try a change in a browser, use the [playground](playground/README.md): it runs the element from `src`, without a build. `pnpm run test:playground` checks its pages, in Chromium; stop a playground that is running before.

### Updating `@tanstack/virtual-core`

The version is pinned exactly, and Dependabot leaves it alone, because the element relies on parts of virtual-core that are not documented: `_didMount()`, `_willUpdate()`, `shouldAdjustScrollPositionOnItemSizeChange`, `scrollRect` and `scrollOffset`; that it rebuilds its layout when `getItemKey` or `rangeExtractor` is another function; and when it scrolls by itself, which is after `scrollToIndex` and when a measured row has another height. To raise the version by hand:

1. Read what changed in virtual-core between the two versions, for those parts above all. Also check the private `observer.unobserve` and `elementsCache`. `RowWindow` uses both to release rows that move to another list while still connected.
2. Set the exact version, without a caret, in `package.json`, and in the table under [Install](#install). Run `pnpm install`.
3. Run `pnpm run check`, with the browser tests in all three browsers. `test/browser/place.spec.ts` guards what depends on virtual-core most: reveals, scrolling next to rows that change height, and rows that load above the reader. The unit test in `src/build.test.ts` fails when virtual-core's license no longer matches `THIRD-PARTY-NOTICES.txt`.
4. Add a changeset, as the update changes the published package.

## Releasing

Releases go through [changesets](https://github.com/changesets/changesets):

1. In a pull request that changes what the package does, run `pnpm run changeset` and commit the file that it writes. A check on every pull request fails without one; for a change that needs no release, such as one to the tests or the workflows, the label `skip changeset` waives it.
2. When that is merged to `main`, the Release workflow opens a pull request, "Release Tracking", with the new version and the changelog.
3. When the release pull request is merged, the workflow publishes to npm and tags the release.

Without changesets waiting, the workflow publishes the version in `package.json` if npm does not have it yet.

The Release workflow runs the checks first, all browser tests included, and does nothing when they fail.

Publishing takes two settings:

- On npm, a trusted publisher for the package: GitHub Actions, repository `myabc/turbo-virtual`, workflow `release.yml`, with `npm publish` allowed. There is no npm token. npm takes a trusted publisher only for a package that exists, so the first version is published by hand.
- On GitHub, under Settings > Actions > General, "Allow GitHub Actions to create and approve pull requests".

## License

[MIT](LICENSE). `dist/turbo-virtual.bundle.js` includes `@tanstack/virtual-core`, also under the MIT license; see [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

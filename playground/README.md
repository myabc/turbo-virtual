# Playground

Pages to try `<turbo-virtual-list>` on, with a small server that keeps a mailbox of 10,000 messages and a log of 3,000 lines in memory.

## Start it

From the root of the repository, with Node 24.2 or later and [pnpm](https://pnpm.io/installation):

```sh
pnpm install
pnpm run playground
```

Then open <http://127.0.0.1:4610>. The port is fixed, and only one development server of the playground can run at a time; `pnpm run test:playground` starts its own, so stop yours first.

The data is shared by every tab, and is gone when the server stops. "Reset", on every page with a list, brings back the messages and the settings of the start.

## The pages

- **Basic** (`/basic`). Only the rows near the view are in the DOM. Scroll far and watch "Rows in the DOM" stay small, or go straight to a message by its id, which calls `reveal()`.
- **Live changes** (`/live`). Each button is a plain form, and Turbo morphs the page that comes back. Scroll to the middle, then add, move or shuffle: the message at the top of the view stays there. Type a note, and scroll away or change the list while you type.
- **In a Turbo Frame** (`/frame`). The list is in a frame with a `src` and `refresh="morph"`. Scroll, press "Shuffle", and the frame reloads with your place kept.
- **Out of date** (`/stale`). Change the list behind the page, then scroll to rows that have not loaded: the list finds out that it is out of date. Choose first who refreshes: you, by a button that the page shows, or the element, with `recover="auto"`.
- **Without Turbo** (`/without-turbo`). The same list on a page that never loads Turbo. Shuffle on the server, then have a script call `list.refresh()`, which reads the rows in view anew and takes over the order they are of.
- **Opens at the end** (`/log`). A log with `anchor="end"`. Append lines at the end and you stay at the end; scroll up and append, and you keep your place.

## Controls

- **Rows answer** says how the server answers requests for rows, in every tab: at once, after 800 ms, only when released, or with an error (`503`). Press "Apply" to set it. That also refreshes the page.
- **Release held rows** answers the requests that wait. So do "Reset" and a change of the setting. This button does not refresh the page, and later requests are held again. Hold rows and scroll far to look at the placeholders at leisure. Do it in one tab only: browsers open about six connections to a server, and once waiting rows take them all, no button gets through until a tab is closed.
- **Retry** appears when rows have failed to load, and calls `retry()`. To see it succeed, set the rows to fail and scroll far, set them to answer at once **in another tab**, and press "Retry" in the first. In the same tab, "Apply" refreshes the list, which then asks again by itself.
- **Announce position** turns the `announce-position` attribute on or off, through `announce=1` in the URL. No screen reader has been tried with it; see [how to check](../README.md#accessibility-unverified).

On the page without Turbo, "Apply" and "Reset" load the page anew, and the list opens at its start. To watch the list there, press them in another tab.

## Status

The panel beside the list reads only what the package documents:

- **Rows in the DOM** and **Rows in the list**: the rows with content that are in the document now, and `list.count`.
- **Place**: `list.place`, the row at the top of the view and how far it is scrolled past. The offset is negative while something above the rows is in view.
- **Version** and **Out of date**: the `version` attribute, and `list.stale`.
- **Observed requests**: the last ten requests for rows that have ended, by offset. One that is held shows only once it is answered. The same offset can come twice, as a refresh asks for the rows in view again.
- **Events**: the last ten of `turbo-virtual:stale`, `turbo-virtual:error` and Turbo's renders.

## Writing your own server

Three places hold what a server owes the element, which the [server contract](../README.md#server-contract) describes:

- `server/mailbox.ts`: the order of ids, which stays on the server, and a `version` that changes with the order and is never used for another one. The page is told how many rows there are, and never which.
- `server/handler.ts`, the function `rows` behind the route `/rows`: `limit` rows from `offset` on, in a `<turbo-virtual-list>` that says the `count`, the `offset` and the `version`; past the end there are no rows in it. With `locate`, the same route says where the rows with those ids are, or that the list has none such: that is what lets `reveal()` go to a row that has not been loaded, and a refresh keep a row that is being typed in. Its slow, held and failing answers are for the playground only. The same file refuses a change that a page of another origin asks for, in the function `isFromOwnPage`; an application uses the CSRF protection of its framework instead.
- `server/views.ts`, the function `listHtml`: the element with its `count`, `version` and `locate`, and the first page of rows inline, or the last one with `anchor="end"` and the `offset` it begins at. The same function, `rowHtml`, renders a row there and in `/rows`.

The client code says `import "turbo-virtual"`, as an application does. Here that name points to `../src/index.ts`, so that a change to the element shows without a build. An application installs the package instead.

## What an application must handle itself

- **Unsent text in a row.** When a refresh changes a row, the morph empties a field in it, such as a note that has not been sent. A row that has focus is left alone until focus leaves it. To keep the text through the morph, give the field an `id` and `data-turbo-permanent`; the playground does not. Text in a row that leaves the DOM is lost either way.
- **Where the reader types.** A refresh keeps the row at the top of the view in place, not the row with focus. When the order changes, the row that the reader types in can end up out of view.
- **A list that is up to date again.** An event says when the list goes out of date, but none says when it is current again. Read `list.stale`, for example after a render, to take a notice away. Where a refresh can bring the same `count` and `version`, the list may turn current only later, when a page of rows arrives.

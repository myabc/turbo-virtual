# turbo-virtual

## 0.3.0

### Minor Changes

- [#95](https://github.com/myabc/turbo-virtual/pull/95) [`fc2708d`](https://github.com/myabc/turbo-virtual/commit/fc2708d674a89acf51ed4f992d4b627301c4b0ca) Thanks [@myabc](https://github.com/myabc)! - **Breaking:** the list no longer takes the ids of all rows. Replace the `keys` attribute with `count`, the number of rows, and add `offset` where the rows in the markup do not begin the list. The `keys` property is gone; `count` and `version` are read-only properties now. An element that still has `keys` says so on the console and does not start.

  **Breaking:** `src` is requested with `offset` and `limit`, and has to answer a `<turbo-virtual-list count="…" offset="…" version="…">` with the rows in a `<template data-turbo-virtual-list>`, or in the list element itself. A response of bare rows counts as a failure, and the `X-Turbo-Virtual-Version` header is no longer read. A custom `source` answers `{ rows, count, offset, version }`, with a `version` that is a string and not empty.

  New: with the `locate` attribute, or a `locate` function on a custom `source`, the list looks rows up by their ids. `reveal()` then reaches rows that have not been loaded, and a refresh that changes the order keeps a row that is pinned or has focus. Without it such a refresh waits until the row is let go of.

  New: `refresh()` has the list take over the order that the server has now, without Turbo, and answers `{ status }`: `"committed"`, `"superseded"`, `"disconnected"` or `"failed"`. `turbo-virtual:refreshed` is fired when a refresh has been taken over, and `turbo-virtual:locate-error` when a lookup has failed. `HttpPageSource` takes a second argument, `{ locate }`.

  See "Migrating from `keys`" in the README.

- [#92](https://github.com/myabc/turbo-virtual/pull/92) [`4d528fe`](https://github.com/myabc/turbo-virtual/commit/4d528fe34fedd96589f2159a893eb1164491ad07) Thanks [@myabc](https://github.com/myabc)! - The `estimate` attribute is now `estimated-height`. The old name is no longer read: a list that still sets it falls back to 88 px for a row that has not been measured. Rename the attribute in the server's markup.

- [#85](https://github.com/myabc/turbo-virtual/pull/85) [`555fab4`](https://github.com/myabc/turbo-virtual/commit/555fab4abc41cba1f988d7cff2b94a1e4db8c346) Thanks [@myabc](https://github.com/myabc)! - On a page with Turbo, the list now requires Turbo 8.0.23 or a later 8.x. The package says so with an optional peer dependency on `@hotwired/turbo`. Older versions are no longer supported. A page without Turbo works as before.

### Patch Changes

- [#84](https://github.com/myabc/turbo-virtual/pull/84) [`68e936f`](https://github.com/myabc/turbo-virtual/commit/68e936f524caf2fa49c861aecbeecb7e11b1e6e4) Thanks [@myabc](https://github.com/myabc)! - A page from a custom `source` whose `version` is missing, or is neither a string nor `null`, now counts as a failure, and `turbo-virtual:error` says so. Before, it marked the list stale for good, and `reveal()` always answered `null`.

- [#79](https://github.com/myabc/turbo-virtual/pull/79) [`a9c2988`](https://github.com/myabc/turbo-virtual/commit/a9c2988c9069ed90c18812736f4625c51a6bba41) Thanks [@myabc](https://github.com/myabc)! - A list that a custom `source` moves or removes while a refresh is applied, from `load` or from the `abort` listener of a request, no longer ends a `reveal()` in another list of the same scroller, or one begun in the moved list itself.

- [#81](https://github.com/myabc/turbo-virtual/pull/81) [`3e91091`](https://github.com/myabc/turbo-virtual/commit/3e910915ce87fcc794cfb8317cb2f7864610510c) Thanks [@myabc](https://github.com/myabc)! - A list that the application moves or removes during a render, for example as one of its rows connects or is focused, no longer shows rows of where it was, throws, or leaves listeners on an outer scroller. Once removed it no longer requests rows for that render.

- [#81](https://github.com/myabc/turbo-virtual/pull/81) [`fced46a`](https://github.com/myabc/turbo-virtual/commit/fced46a82003e3a01fc0ae38969b9327842ad2b1) Thanks [@myabc](https://github.com/myabc)! - `reveal()` now resolves with `null` when the list is moved or removed as it catches up with scrolling. Before, its promise never settled.

- [#81](https://github.com/myabc/turbo-virtual/pull/81) [`7713168`](https://github.com/myabc/turbo-virtual/commit/77131682fdcf3bb89fe43102aad9cc2f4dc5a185) Thanks [@myabc](https://github.com/myabc)! - A list that is taken out during its first render no longer leaves observers behind.

- [#76](https://github.com/myabc/turbo-virtual/pull/76) [`917b07a`](https://github.com/myabc/turbo-virtual/commit/917b07a8d8a17f83c8ce160644d64d727d2beef1) Thanks [@myabc](https://github.com/myabc)! - A pinned editor now keeps its draft when a list is hidden while the page lacks focus and then shown and refreshed. This fix was verified in Chromium only.

- [#78](https://github.com/myabc/turbo-virtual/pull/78) [`e11e8e7`](https://github.com/myabc/turbo-virtual/commit/e11e8e7fe6107388f79e7e99713127bf0fc4a762) Thanks [@myabc](https://github.com/myabc)! - A list moved into a same-origin iframe now keeps drafts in focused inputs and editable rows with or without Turbo. The edited row waits for focus to leave before updating. Other rows still update immediately.

- [#91](https://github.com/myabc/turbo-virtual/pull/91) [`97eac97`](https://github.com/myabc/turbo-virtual/commit/97eac976d0aee2e6a65c218409eabaa23565e6ed) Thanks [@myabc](https://github.com/myabc)! - When a list resets its page requests, a custom `source` can start new requests from an `abort` listener without the same reset canceling them.

- [#82](https://github.com/myabc/turbo-virtual/pull/82) [`664194b`](https://github.com/myabc/turbo-virtual/commit/664194b110625d725cb30265a7d12683dc6d1455) Thanks [@myabc](https://github.com/myabc)! - Keep the reader's place when rows above the viewport finish loading during a scroll event.

- [#81](https://github.com/myabc/turbo-virtual/pull/81) [`e8e543f`](https://github.com/myabc/turbo-virtual/commit/e8e543fd79e58b013d4d333ea6e637cd6f7f5b2c) Thanks [@myabc](https://github.com/myabc)! - `reveal()` on a stale list no longer resolves with `null` when the source, as it is asked for the row, sets another `source` or invalidates the row. It waits for the rows that are then requested.

## 0.2.1

### Patch Changes

- [#71](https://github.com/myabc/turbo-virtual/pull/71) [`5e8b63c`](https://github.com/myabc/turbo-virtual/commit/5e8b63c1b2896d7c6e4136056d94e4b765f9bfb7) Thanks [@myabc](https://github.com/myabc)! - Without `Turbo.morphElements`, an update that waited for a focused control now keeps waiting until focus leaves the row, even after Shift+Tab to the row itself.

- [#65](https://github.com/myabc/turbo-virtual/pull/65) [`a89a14c`](https://github.com/myabc/turbo-virtual/commit/a89a14c40b8a2aed5becabebb2f5a73869a32722) Thanks [@Pybsama](https://github.com/Pybsama)! - A list stops measuring a row that Turbo or a script moves to another list. Resizing that row no longer causes a warning about a missing `data-index`.

- [#72](https://github.com/myabc/turbo-virtual/pull/72) [`f094fc6`](https://github.com/myabc/turbo-virtual/commit/f094fc64f3fcbbc490daea4140937716f985a0b7) Thanks [@myabc](https://github.com/myabc)! - After a list moves into a newer document, such as an iframe, a key press or wheel event there can interrupt a pending `reveal()` again.

- [#73](https://github.com/myabc/turbo-virtual/pull/73) [`a6e1413`](https://github.com/myabc/turbo-virtual/commit/a6e141391e1cd9a58cc2b4bcafb141e601ad4b9f) Thanks [@myabc](https://github.com/myabc)! - When a refresh moves a focused row up the list, Chromium now keeps the reader’s place and leaves focus in the moved row.

- [#70](https://github.com/myabc/turbo-virtual/pull/70) [`40dc0e9`](https://github.com/myabc/turbo-virtual/commit/40dc0e9c476734a75b4a1fb913b54715d9055e82) Thanks [@myabc](https://github.com/myabc)! - Removing a list in a `turbo-virtual:stale` listener now stops its automatic refresh. A list removed from a frame no longer refreshes the whole page.

- [#36](https://github.com/myabc/turbo-virtual/pull/36) [`4db7f30`](https://github.com/myabc/turbo-virtual/commit/4db7f30e3ece6759a723606334959bcff91fadc6) Thanks [@imanhaikal](https://github.com/imanhaikal)! - The element warns on the console when a row is itself a `form`, and the README says to put the form inside the row: a control named `id`, `contains` or `matches` stands in the place of the row's own property, which breaks the list.

## 0.2.0

### Minor Changes

- [#45](https://github.com/myabc/turbo-virtual/pull/45) [`80fff3b`](https://github.com/myabc/turbo-virtual/commit/80fff3b22c288f498b432b58a23368e89219f823) Thanks [@myabc](https://github.com/myabc)! - A row that has focus is now updated by a refresh like any other row, and the field that has focus keeps its value, selection and content. Before, the whole row was left as it was, which also kept a row stale when the element itself had put focus there: on the neighbor of a removed row, or with `reveal(key, { focus: true })`.

  What changes for an application:

  - `pin` only says which rows stay in the DOM. A row is left as it is only when it has the attribute `data-turbo-virtual-pin`.
  - In a row with focus, only the field with focus is protected. Put `data-turbo-virtual-pin` on a row with more than one field while it is being edited, and give fields a stable `id`.
  - When an update removes or disables the element that has focus, focus goes to another element in its row that can take it, or to the row. When there is none, focus is where the browser puts it.
  - Without Turbo, a row with focus on something inside it is still left as it is. A row that has focus itself can be updated unless the row is itself a field. For example, a focused `contenteditable` row stays unchanged.

### Patch Changes

- [#30](https://github.com/myabc/turbo-virtual/pull/30) [`49fae90`](https://github.com/myabc/turbo-virtual/commit/49fae908c5baab0232c85a5be07b1bb6e5b97c6d) Thanks [@myabc](https://github.com/myabc)! - `place` answers a copy; before, it was the object that the element kept, and writing to it could move the reader at the next refresh.

- [#55](https://github.com/myabc/turbo-virtual/pull/55) [`8cd3136`](https://github.com/myabc/turbo-virtual/commit/8cd3136343b0ce76dfe5b64bcb082330b100f7a8) Thanks [@myabc](https://github.com/myabc)! - A row that the server sends with another tag, as an `article` that becomes a `section`, is now followed to its new element. Before, the list went on working with the old element, which was no longer in the page.

- [#30](https://github.com/myabc/turbo-virtual/pull/30) [`0bf695b`](https://github.com/myabc/turbo-virtual/commit/0bf695bd4416cc1106f5f1704317b4c45cf3f9df) Thanks [@myabc](https://github.com/myabc)! - A list that is morphed to another `src` leaves out a child of the new list whose HTML holds no element, as a `body` element that a script put there; before, the text "null" stood in its place and moved the rows.

- [#56](https://github.com/myabc/turbo-virtual/pull/56) [`5726545`](https://github.com/myabc/turbo-virtual/commit/57265456f801854b3806d449088a2e1ae17aed9e) Thanks [@myabc](https://github.com/myabc)! - A row that a refresh put in the DOM to take the focus is let go of when the list is hidden and refreshed again before the row has loaded. Before, it stayed in the DOM, and was not updated, until focus next entered the list.

- [#38](https://github.com/myabc/turbo-virtual/pull/38) [`3ea4731`](https://github.com/myabc/turbo-virtual/commit/3ea47311e23d65c4e1046184e713deb17e576cfa) Thanks [@myabc](https://github.com/myabc)! - Rows asked for again with `invalidate()`, `retry()` or a new `source` while the list is hidden for a moment are fetched once it is shown; before, only `reveal()` saw to that.

- [#34](https://github.com/myabc/turbo-virtual/pull/34) [`4944a89`](https://github.com/myabc/turbo-virtual/commit/4944a89f98aafdda5085c500b1b48c611bc33064) Thanks [@Pybsama](https://github.com/Pybsama)! - Keep a scroll made by a row's connectedCallback when a row above the reader changes height in the same render.

- [#59](https://github.com/myabc/turbo-virtual/pull/59) [`74b5ccb`](https://github.com/myabc/turbo-virtual/commit/74b5ccb3fee5f3111e8f2fc1bcb8ba5801748357) Thanks [@myabc](https://github.com/myabc)! - Support CSS `zoom` on the element that scrolls or an ancestor of it. Before, `reveal()` went to another row there, and the reader was moved when a row above changed height. A page with `zoom` that scrolls by the window is still not supported.

- [#35](https://github.com/myabc/turbo-virtual/pull/35) [`ea988bd`](https://github.com/myabc/turbo-virtual/commit/ea988bdf8315100a5f7104f22a3492417cc021fa) Thanks [@imanhaikal](https://github.com/imanhaikal)! - The warning about rows with a margin also comes when only rows after the first have one, as with `li + li`, and a row is put before a list that had one row; before, nothing was logged.

## 0.1.1

### Patch Changes

- [#19](https://github.com/myabc/turbo-virtual/pull/19) [`1f9d34a`](https://github.com/myabc/turbo-virtual/commit/1f9d34a5017909f7aa0c41e387a3fd22b0b2a85d) Thanks [@myabc](https://github.com/myabc)! - Focus stays in the list when rows are not focusable themselves: after a refresh removes the focused row, it goes to the first focusable element in the neighboring row, and `reveal(key, { focus: true })` focuses the first focusable element in the row; before, focus fell to `body` after the refresh, and `reveal` focused nothing.

- [#11](https://github.com/myabc/turbo-virtual/pull/11) [`658e2a4`](https://github.com/myabc/turbo-virtual/commit/658e2a4c699a22d6688ea1df891a5845588d2b55) Thanks [@myabc](https://github.com/myabc)! - The rows in view stay in place when rows around them load or change with heights that differ a lot from what the list expected; before, the list could jump.

- [#19](https://github.com/myabc/turbo-virtual/pull/19) [`df5e28b`](https://github.com/myabc/turbo-virtual/commit/df5e28bf0b35e753ad2685aa16b0eb6526d94939) Thanks [@myabc](https://github.com/myabc)! - A list that Turbo morphs needs a stable `id` on the element with `data-turbo-virtual-list`: the README now says so, and the element warns on the console when a morph has replaced a list element without one, which loses the reader's place.

- [#19](https://github.com/myabc/turbo-virtual/pull/19) [`2aaeaf4`](https://github.com/myabc/turbo-virtual/commit/2aaeaf4008005f96ccab865b912fa4a195cf1164) Thanks [@myabc](https://github.com/myabc)! - `reveal()` now works when it is called from a `keydown` or `pointerdown` listener; before, the event that called it counted as the reader taking over, and the promise resolved with `null`.

- [#19](https://github.com/myabc/turbo-virtual/pull/19) [`0a15826`](https://github.com/myabc/turbo-virtual/commit/0a15826552174d1583794011bb1849fb3c67ebb5) Thanks [@myabc](https://github.com/myabc)! - The element warns on the console when rows have a `margin-top` or `margin-bottom`, which it does not count in the height of the list.

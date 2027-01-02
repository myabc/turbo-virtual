---
"turbo-virtual": minor
---

**Breaking:** the list no longer takes the ids of all rows. Replace the `keys` attribute with `count`, the number of rows, and add `offset` where the rows in the markup do not begin the list. The `keys` property is gone; `count` and `version` are read-only properties now. An element that still has `keys` says so on the console and does not start.

**Breaking:** `src` is requested with `offset` and `limit`, and has to answer a `<turbo-virtual-list count="…" offset="…" version="…">` with the rows in a `<template data-turbo-virtual-list>`, or in the list element itself. A response of bare rows counts as a failure, and the `X-Turbo-Virtual-Version` header is no longer read. A custom `source` answers `{ rows, count, offset, version }`, with a `version` that is a string and not empty.

New: with the `locate` attribute, or a `locate` function on a custom `source`, the list looks rows up by their ids. `reveal()` then reaches rows that have not been loaded, and a refresh that changes the order keeps a row that is pinned or has focus. Without it such a refresh waits until the row is let go of.

New: `refresh()` has the list take over the order that the server has now, without Turbo, and answers `{ status }`: `"committed"`, `"superseded"`, `"disconnected"` or `"failed"`. `turbo-virtual:refreshed` is fired when a refresh has been taken over, and `turbo-virtual:locate-error` when a lookup has failed. `HttpPageSource` takes a second argument, `{ locate }`.

See "Migrating from `keys`" in the README.

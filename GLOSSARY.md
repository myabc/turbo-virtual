# turbo-virtual

A custom element (`<turbo-virtual-list>`) that windows the rows of a server-rendered list in normal flow and preserves the reader's place across Turbo morph refreshes.

## Language

**List**:
The child element (`[data-turbo-virtual-list]`) whose direct children are rows, identified across refreshes by a stable `id`.
_Avoid_: Container, viewport

**Row**:
A direct child element of a list, identified by its HTML `id` (its key).
_Avoid_: Item, node

**Placeholder**:
A temporary element mounted in place of a row whose server HTML has not loaded yet.
_Avoid_: Skeleton, stub

**RowWindow**:
The virtualized window of rows near the viewport, including overscan, measured row heights, layout observation, and scroll-offset adjustment as heights change.
_Avoid_: Virtualizer, window (shadows global `Window`)

**Scroller**:
The scroll container holding the list: the host element itself, a matching ancestor element, or the browser window.
_Avoid_: Scroll element, scroll parent

**Reader**:
The user scrolling or interacting with the list, as distinct from programmatic scrolling performed by the list itself.
_Avoid_: User

**Place**:
The reader's position in the list, represented by the top visible row's key and its pixel offset from the scroller's top edge.
_Avoid_: Scroll position, anchor position

**Pin**:
A row kept mounted regardless of scroll position, such as the focused row or one marked `data-turbo-virtual-pin`. Only a row with that attribute is also left as it is by updates.
_Avoid_: Sticky row, locked row

**Page**:
A run of consecutive rows that a source answers for an offset and a limit, with the count of all rows and the version of their order.
_Avoid_: Chunk, batch

**Offset**:
The zero-based index of a row in the order, and of the first row of a page.
_Avoid_: Cursor, page number

**Version**:
An opaque name of one order of the list: answers with equal versions have the same count and the same row at every index.
_Avoid_: Revision, ETag

**Lookup**:
A question to the source about where rows are, by their keys, without loading them; the `locate` attribute and the `locate` function of a source.
_Avoid_: Search, find

**Refresh**:
The taking over of another order, brought by a Turbo morph of the host or by a call of `refresh()`, with the reader's Place and the Pins kept.
_Avoid_: Reload, sync

**Deferral**:
The wait of a refresh for a Pin or a focused row that it cannot place in the new order, until the row is let go of or a lookup places it.
_Avoid_: Block, lock

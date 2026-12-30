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

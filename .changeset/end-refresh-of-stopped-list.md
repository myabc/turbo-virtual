---
"turbo-virtual": patch
---

A list that a custom `source` moves or removes while a refresh is applied, from `load` or from the `abort` listener of a request, no longer ends a `reveal()` in another list of the same scroller, or one begun in the moved list itself.

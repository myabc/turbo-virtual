---
"turbo-virtual": patch
---

`reveal()` on a stale list no longer resolves with `null` when the source, as it is asked for the row, sets another `source` or invalidates the row. It waits for the rows that are then requested.

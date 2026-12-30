---
"turbo-virtual": patch
---

`reveal()` now resolves with `null` when the list is moved or removed as it catches up with scrolling. Before, its promise never settled.

---
"turbo-virtual": patch
---

A page from a custom `source` whose `version` is missing, or is neither a string nor `null`, now counts as a failure, and `turbo-virtual:error` says so. Before, it marked the list stale for good, and `reveal()` always answered `null`.

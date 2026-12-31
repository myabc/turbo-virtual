---
"turbo-virtual": patch
---

When a list resets its page requests, a custom `source` can start new requests from an `abort` listener without the same reset canceling them.

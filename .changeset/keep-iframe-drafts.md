---
"turbo-virtual": patch
---

A list moved into a same-origin iframe now keeps drafts in focused inputs and editable rows with or without Turbo. The edited row waits for focus to leave before updating. Other rows still update immediately.

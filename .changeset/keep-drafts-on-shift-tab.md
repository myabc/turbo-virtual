---
"turbo-virtual": patch
---

Without `Turbo.morphElements`, an update that waited for a focused control now keeps waiting until focus leaves the row, even after Shift+Tab to the row itself.

---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.storage.get()` and `context.storage.set()` reporting caller timeouts as cancellations. Device cleanup now waits for cancelled commands and commands that exceed the output limit to close.

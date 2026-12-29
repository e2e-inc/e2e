---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `setInputFiles()` attaching files to a disabled or inert file input. It now waits until the input is enabled and not inert, as other actions do.

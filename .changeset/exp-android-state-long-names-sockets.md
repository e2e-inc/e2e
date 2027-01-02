---
'@e2e-dev/mobile-experimental': patch
---

Fix Android `context.storage.get()` and `context.storage.set()` failing on filenames longer than 100 bytes (such as Firebase Installations files), and skip FIFOs and Unix domain sockets during capture.

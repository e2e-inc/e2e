---
'@e2e-dev/bidi': patch
---

The bidi engine's `session.save()` keeps IndexedDB, and the `localStorage` of every origin the attempt loaded, not only of the open tabs. It writes the web engine's format; a session the bidi engine saved in its earlier format still restores.

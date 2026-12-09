---
'@e2e-dev/bidi': patch
---

A `bidi()` target opens a `file:` `app.url`, as a `web()` target does: one file from disk with no server, on Chromium and Firefox, with every navigation a test or the agent asks for held to the file's directory.

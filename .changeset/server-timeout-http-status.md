---
'e2e': patch
---

Fix `server()` reporting that the server was unreachable when it kept returning HTTP errors. The startup timeout now shows the last HTTP status.

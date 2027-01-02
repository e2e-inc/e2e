---
'e2e': patch
---

Fix `e2e init` reading a glob such as `'**/dist/**'` in a Vite config as the start of a comment, which could hide `server.port` and write the wrong app URL.

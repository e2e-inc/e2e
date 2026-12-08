---
'@e2e-dev/bidi': patch
---

After the connection to a hosted or `connect`ed Chromium drops and the engine reattaches, a request a route or the configured credentials hold is still decided. The new connection gave the intercepts new ids, and the engine did not recognize its own intercepts in the browser's events, so such a request stayed blocked.

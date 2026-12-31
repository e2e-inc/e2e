---
'@e2e-dev/web': patch
---

Fix `web({ userAgent })` on a Chromium that e2e launches: shared and service workers now report it as `navigator.userAgent` instead of the browser's own.

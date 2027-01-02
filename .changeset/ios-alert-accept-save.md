---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.alert('accept')` on iOS choosing destructive `Discard` over `Save` (or another non-discard button) on three-button alerts.

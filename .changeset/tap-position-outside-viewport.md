---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `tap({ position })` and `click({ position })` reporting success without hitting anything when the point is outside the viewport after the node scrolls into view. They now fail with `ACTION_FAILED`.

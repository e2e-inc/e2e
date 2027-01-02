---
'@e2e-dev/mobile-experimental': patch
---

Return `INVALID_ARGUMENT` instead of `ENGINE_FAILURE` when `undefined`, a function, or a symbol is passed to mobile device methods (such as `setAppearance()`, `setOrientation()`, `fold()`, or `alert()`).

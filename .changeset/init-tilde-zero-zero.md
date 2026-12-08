---
'e2e': patch
---

`e2e init` writes a tilde range, such as `~0.0.1`, for a sibling package released at a `0.0.x` version, such as `@e2e-dev/bidi`. A caret range on `0.0.x` allows that one version only, so the project never picked up the engine's later fixes.

---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the agent's `press_at`, `type_at`, and `select_at` acting on a listed control that an overlay or the clip of a scroll container hides at the point. They now act on the listed control drawn at the point. When there is none, `type_at` and `press_at` tap the point and use the keyboard, and `select_at` fails.

Engines report what is drawn at a point with the new optional `isHitAt` handle member. See [Point hit test](https://e2e.com/docs/reference/engine#point-hit-test).

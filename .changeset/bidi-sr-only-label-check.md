---
'@e2e-dev/bidi': patch
---

Fix `check()` and `uncheck()` on `bidi()` targets to aim at the associated `<label>` for visually hidden `.sr-only` checkboxes and radios (such as `1x1` `clip: rect(0, 0, 0, 0)`, `clip-path: inset(50%)`, or `pointer-events: none`).

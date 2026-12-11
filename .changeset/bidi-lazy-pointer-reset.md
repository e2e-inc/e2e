---
'@e2e-dev/bidi': patch
---

Skip the per-tab pointer reset on Chromium and run it on Firefox only when a previous tab moved the pointer away from `(0, 0)`.

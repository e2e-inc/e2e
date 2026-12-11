---
'@e2e-dev/desktop': patch
---

Fix macOS 27 window reads including system Window-sharing chrome and reporting collapsed toolbar search buttons as unreachable `textbox` nodes.

Collapsed toolbar search controls now read as `button`, and the system sharing overlay is omitted from `screen` and `desktop.windows()`.

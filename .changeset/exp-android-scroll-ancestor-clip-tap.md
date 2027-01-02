---
'@e2e-dev/mobile-experimental': patch
---

Fix Android taps on partially clipped controls inside nested scrollable containers (such as Chrome `overflow: auto` boxes) aiming outside the container and clicking sibling controls below it.

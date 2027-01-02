---
'@e2e-dev/mobile-experimental': patch
---

Fix `scrollUntilVisible()` and `scrollIntoView()` stopping with the target still hidden behind a bar pinned over its list. They now keep scrolling until the target is clear of the bar or the list cannot move it further.

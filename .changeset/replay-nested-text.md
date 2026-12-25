---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `exact`, `contains`, and `pattern` replay checks skipping text nested under an element that has text of its own. A check on a list row such as `Cabin Q1 7 Pine Way, Bend Delete` now reads the whole row, so agents can record it. Recordings that hold the shorter text keep replaying.

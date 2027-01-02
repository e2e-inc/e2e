---
'@e2e-dev/mobile-experimental': patch
---

Fix a `device` name that two devices share, such as two `iPhone 17` simulators, failing with `UNSUPPORTED_CAPABILITY` once the run already drives one of them. The free one is used now.

Fix `scrollTo()` to an edge stopping early on a list that still creeps a point at a time after a drag, and a cancelled step waiting out a pause it had not started yet.

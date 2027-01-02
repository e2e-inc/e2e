---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.waitFor` never judging again when only a clock-like value such as `0:01` changes on the screen. A ticking time now counts as a screen change and is judged at most once per `interval`.

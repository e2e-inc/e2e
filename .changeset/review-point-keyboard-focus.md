---
'@e2e-dev/core': patch
---

Fix `agent.act` sending keystrokes to the wrong field after tapping a point. The built-in agent now gets an updated screen to check focus before typing or pressing a key into an unlisted field.

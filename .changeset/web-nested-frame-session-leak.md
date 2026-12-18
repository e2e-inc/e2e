---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` failing with `POLICY_DENIED` on every later page in a tab that showed a cross-site frame nested inside another cross-site frame.

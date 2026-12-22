---
'@e2e-dev/web': patch
---

Fix `hover()` on Chromium for elements that change when the pointer arrives, as in Playwright. A target that hides itself on `mousemove` no longer fails with `ACTION_FAILED`, and a target that replaces itself on `mouseenter` now has the move retried on the replacement, so it gets `pointermove` and `mousemove`.

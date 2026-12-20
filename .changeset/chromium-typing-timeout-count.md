---
'@e2e-dev/web': patch
---

Fix `locator.pressSequentially()` without a `delay` in Chromium leaving the character count out of the `ACTION_FAILED` error when the typing ran out of time partway. The error now says how many characters it started to type, such as `after starting 635 of 1680 characters`.

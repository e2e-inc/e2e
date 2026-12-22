---
'@e2e-dev/electron': minor
---

**Breaking:** Fail locators with `POLICY_DENIED` when a window navigates to a local `file:` page outside the app's directory, matching `screen.tree()` and screenshots.

#### Migration

`expect(screen).toHaveURL(...)` still works on that window, so a test can check which file opened. To check the contents of a generated file, read it in the test with Node's `fs`.

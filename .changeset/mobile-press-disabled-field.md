---
'@e2e-dev/mobile': patch
---

`locator.press` on a disabled text field that has no focus fails with `ACTION_FAILED` before anything is tapped. A tap does not focus such a field, so a character, `Space`, or `Enter` went to the field that kept focus. The agent's `press` action and `e2e mcp`'s press on a node take the same path, and now get the failure back instead of sending the key.

---
'@e2e-dev/mobile': patch
---

Fix `locator.press` (and agent/MCP node press) sending characters, `Space`, or `Enter` to a previously focused field when called on an unfocused disabled text field.

The call now fails with `ACTION_FAILED` before tapping (`Backspace` remains `UNSUPPORTED_CAPABILITY`).

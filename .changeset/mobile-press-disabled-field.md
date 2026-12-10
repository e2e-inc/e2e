---
'@e2e-dev/mobile': patch
---

`locator.press` refuses every key on a disabled or read-only field that has no focus, with `UNSUPPORTED_CAPABILITY` and before anything is tapped. A tap does not focus such a field, so a character, `Space`, or `Enter` went to the field that kept focus. `Backspace` was already refused there.

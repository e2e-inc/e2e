---
'@e2e-dev/web': patch
---

Fix `locator.fill()` on Chromium appending to the old value of a field whose focus handler moves the caret, such as a formatted phone field that puts it at the end. The new text now replaces the field's content.

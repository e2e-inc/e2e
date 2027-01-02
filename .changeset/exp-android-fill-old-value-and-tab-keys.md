---
'@e2e-dev/mobile-experimental': patch
---

Reject `fill()` when an app reverts to old text that happens to contain the requested text as a substring, and paste literal `\t` characters during `type()` / `pressSequentially()` instead of sending `KEYCODE_TAB` and moving focus to the next field.

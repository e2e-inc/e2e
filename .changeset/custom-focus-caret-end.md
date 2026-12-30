---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `focus()` and `pressSequentially()` leaving the caret at the start of a prefilled text field whose page defines its own `focus()`. The caret now goes to the end, as it does for any other field.
